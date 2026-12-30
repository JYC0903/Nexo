import {
  type OssProjectProgress,
  type OssProjectTarget,
  type OssSyncConfig,
  type OssSyncError,
  type OssSyncInput,
  type OssSyncLive,
  type OssSyncSnapshot,
  type OssSyncTaskResult,
  type ProjectId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import type { ProjectOperationError } from "../project/ProjectService.ts";
import { fail, failure, io, syncLabel } from "./SyncIO.ts";
import {
  executePreparedProject,
  syncProject,
  type PreparedProject,
  type ProjectDeps,
} from "./ProjectSync.ts";
import { projectArchive } from "./ProjectArchive.ts";
import {
  clearState,
  loadState,
  readProjectRoots,
  saveState,
  type ProjectLink,
  type SyncState,
} from "./SyncStore.ts";

const SPEED_WINDOW_MS = 8000;

function withProject(state: SyncState, link: ProjectLink): SyncState {
  const existing = state.projects.find((p) => p.projectId === link.projectId);
  return {
    ...state,
    projects: existing
      ? state.projects.map((p) => (p === existing ? link : p))
      : [...state.projects, link],
  };
}
const location = ({ region, bucket, prefix, endpoint }: OssSyncConfig) => ({
  region,
  bucket,
  prefix,
  endpoint,
});
const snapshot = (state?: SyncState): OssSyncSnapshot => ({
  config: state ? location(state.config) : null,
  projectBindings:
    state?.projects.map((project) => ({
      projectId: project.projectId,
      cloudId: project.cloudId,
      title: project.title,
      mode: project.mode,
      lastSync: project.lastSync,
      lastError: project.lastError ?? null,
      ...(project.sourceDevice !== undefined && { sourceDevice: project.sourceDevice }),
      ...(project.git !== undefined && { git: project.git }),
      ...(project.threads !== undefined && { threads: project.threads }),
      ...(project.files !== undefined && { files: project.files }),
      ...(project.skipped !== undefined && { skipped: project.skipped }),
      ...(project.skippedThreads && { skippedThreads: project.skippedThreads }),
      ...(project.conflicts !== undefined && { conflicts: project.conflicts }),
    })) ?? [],
  result: "ok",
});

function connect(config: OssSyncConfig, state: SyncState | undefined) {
  const saved = state?.config;
  const same = saved && JSON.stringify(location(saved)) === JSON.stringify(location(config));
  if (
    Boolean(config.accessKeyId) !== Boolean(config.accessKeySecret) ||
    (!same && !config.accessKeyId)
  )
    throw fail("config");
  return {
    ...config,
    accessKeyId: config.accessKeyId || saved?.accessKeyId || "",
    accessKeySecret: config.accessKeySecret || saved?.accessKeySecret || "",
    recoveryKey:
      config.recoveryKey ||
      (saved &&
      config.bucket === saved.bucket &&
      config.region === saved.region &&
      config.prefix === saved.prefix
        ? saved.recoveryKey
        : ""),
  };
}

type ActiveTask = {
  progress: OssProjectProgress;
  title: string;
  direction: "upload" | "download";
  action: "preview" | "sync";
  samples: Array<{ at: number; bytes: number }>;
  lastTransferred: number | undefined;
};

export const makeEngine = Effect.fn("OssSync.make")(function* (
  deps: ProjectDeps & {
    secrets: Pick<ServerSecretStore["Service"], "get" | "set" | "remove">;
    projectRoot: (projectId: ProjectId) => Effect.Effect<string | undefined, ProjectOperationError>;
  },
) {
  const lock = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<OssSyncLive>();
  const load = Effect.fn("OssSync.load")(function* () {
    return yield* loadState(deps.sql, deps.secrets);
  });
  const persist = (state: SyncState) => saveState(deps.sql, deps.secrets, state);
  const prepared = new Map<string, PreparedProject>();
  let active: ActiveTask | undefined;
  let lastResult: OssSyncTaskResult | null = null;
  let recentResults: readonly OssSyncTaskResult[] = [];
  const live = (): OssSyncLive => ({
    progress: active?.progress ?? null,
    lastResult,
    ...(!active ? { recentResults } : {}),
  });
  const publish = () => {
    PubSub.publishUnsafe(changes, live());
  };

  const project = Effect.fn("OssSync.runProject")(function* (
    state: SyncState,
    target: OssProjectTarget,
    action: "projectPreview" | "projectSync",
  ) {
    const { projectId } = target;
    if (active) return yield* fail("busy");
    const bound = state.projects.find((p) => p.projectId === projectId);
    const projects = yield* deps.projects;
    const title = projects.find((p) => p.id === projectId)?.title ?? "";
    const task: ActiveTask = {
      progress: {
        projectId,
        phase: "scan",
        current: 0,
        total: 0,
        item: "",
        title,
        direction: target.direction,
        action: action === "projectPreview" ? "preview" : "sync",
      },
      title,
      direction: target.direction,
      action: action === "projectPreview" ? "preview" : "sync",
      samples: [],
      lastTransferred: undefined,
    };
    active = task;
    publish();
    const report = (value: OssProjectProgress) => {
      const item = syncLabel(value.item, state.config);
      const { phase, item: previous, recent = [] } = task.progress;
      const completed =
        previous &&
        previous !== item &&
        (phase === "threads" || phase === "upload" || phase === "download");
      const nextRecent = completed
        ? [previous, ...recent.filter((name) => name !== previous)].slice(0, 12)
        : recent;
      let bytesPerSecond: number | undefined;
      if ((value.phase === "upload" || value.phase === "download") && value.bytes !== undefined) {
        const now = performance.now();
        const transferred = value.transferredBytes ?? value.bytes;
        // A new file resets the counter; restart the speed window so the rate does not go negative.
        if (transferred < (task.lastTransferred ?? 0)) task.samples.length = 0;
        task.lastTransferred = transferred;
        task.samples.push({ at: now, bytes: transferred });
        while (task.samples.length && now - task.samples[0]!.at > SPEED_WINDOW_MS) {
          task.samples.shift();
        }
        const first = task.samples[0]!;
        const elapsed = (now - first.at) / 1000;
        if (task.samples.length >= 2 && elapsed > 0.05) {
          bytesPerSecond = Math.max(0, Math.round((transferred - first.bytes) / elapsed));
        }
      } else {
        task.samples.length = 0;
        task.lastTransferred = undefined;
      }
      task.progress = {
        ...value,
        item,
        title: task.title,
        direction: task.direction,
        action: task.action,
        recent: nextRecent,
        ...(bytesPerSecond !== undefined ? { bytesPerSecond } : {}),
      };
      publish();
    };
    const work = Effect.gen(function* () {
      const data = yield* action === "projectSync" && target.direction === "upload"
        ? (() => {
            const pending = target.previewId ? prepared.get(target.previewId) : undefined;
            if (pending?.projectId === target.projectId) {
              const invalid =
                (pending.scan.files.overLimit && !target.confirmLargeProject) ||
                (pending.plan.filePlan.cloudDeletes.files > 0 && !target.confirmCloudDelete) ||
                (pending.inspected?.impact && !target.confirmOverwrite);
              if (!invalid) prepared.delete(target.previewId!);
              return executePreparedProject(deps, pending, target, report);
            }
            return syncProject(deps, state, target, false, report);
          })()
        : syncProject(deps, state, target, action === "projectPreview", report);
      if (action === "projectPreview" && "prepared" in data && data.prepared) {
        for (const [id, pending] of prepared)
          if (pending.projectId === target.projectId) prepared.delete(id);
        if (prepared.size >= 8) {
          const oldest = prepared.keys().next().value;
          if (oldest) prepared.delete(oldest);
        }
        prepared.set(data.prepared.previewId, data.prepared);
      }
      const next = data.link ? withProject(state, data.link) : state;
      if (data.link) yield* persist(next);
      if (action === "projectSync") {
        lastResult = {
          projectId,
          title: data.link?.title ?? title,
          direction: target.direction,
          result: data.result === "ok" ? "unchanged" : data.result,
          finishedAt: DateTime.formatIso(yield* DateTime.now),
          skipped: data.projectPreview.skipped,
          ...(data.projectPreview.skippedThreads && {
            skippedThreads: data.projectPreview.skippedThreads,
          }),
          ...(data.continueThreadId ? { continueThreadId: data.continueThreadId } : {}),
        };
        recentResults = [lastResult, ...recentResults].slice(0, 20);
        publish();
      }
      const result: OssSyncSnapshot = {
        ...snapshot(next),
        projectPreview: data.projectPreview,
        result: data.result,
        lastResult,
        ...(data.continueThreadId ? { continueThreadId: data.continueThreadId } : {}),
      };
      return action === "projectSync" ? { ...result, lastResult } : result;
    }).pipe(
      Effect.tapError((error) => {
        if (!bound || action === "projectPreview" || failure(error).reason === "overwrite")
          return Effect.void;
        return persist(withProject(state, { ...bound, lastError: failure(error).reason })).pipe(
          Effect.ignore,
        );
      }),
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (action !== "projectSync" || failure(error).reason === "overwrite") return;
          lastResult = {
            projectId,
            title,
            direction: target.direction,
            result: "failed",
            reason: failure(error).reason,
            finishedAt: DateTime.formatIso(DateTime.nowUnsafe()),
          };
          recentResults = [lastResult, ...recentResults].slice(0, 20);
          publish();
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          active = undefined;
          publish();
        }),
      ),
    );
    return yield* work.pipe(Effect.mapError(failure));
  });

  const execute = Effect.fn("OssSync.execute")(function* (input: OssSyncInput) {
    if (input.type === "projectRoots") {
      return {
        config: null,
        result: "ok" as const,
        projectRoots: yield* readProjectRoots(deps.sql),
      };
    }
    if (input.type === "projectProgress" || input.type === "status") {
      const state = yield* load();
      const base: OssSyncSnapshot = { ...snapshot(state), lastResult };
      return input.type === "projectProgress"
        ? { ...base, ...(active ? { progress: active.progress } : {}) }
        : base;
    }
    if (input.type === "clear") {
      yield* clearState(deps.sql, deps.secrets);
      prepared.clear();
      lastResult = null;
      recentResults = [];
      publish();
      return snapshot();
    }
    const state = yield* load();
    if ("config" in input) {
      const config = yield* Effect.try({ try: () => connect(input.config, state), catch: failure });
      const store = yield* Effect.try({ try: () => deps.store(config), catch: failure });
      if (input.type === "test") {
        yield* io(() => store.list("nexo-v1/index/"));
        return snapshot(state);
      }
      if (!/^[0-9a-f]{64}$/.test(config.recoveryKey)) return yield* fail("key");
      if (
        state &&
        state.projects.length &&
        (state.config.recoveryKey !== config.recoveryKey ||
          state.config.region !== config.region ||
          state.config.bucket !== config.bucket ||
          state.config.prefix !== config.prefix)
      )
        return yield* fail("conflict");
      const next: SyncState = state ? { ...state, config } : { config, projects: [], bindings: [] };
      yield* persist(next);
      prepared.clear();
      return snapshot(next);
    }
    if (!state) return yield* fail("config");
    if (input.type === "projectList") {
      const heads = yield* io(() =>
        projectArchive(deps.store(state.config), state.config.recoveryKey).list(),
      );
      const revisions = new Map(state.projects.map((p) => [p.cloudId, p.revision]));
      const cloudProjects = heads
        .map(({ data, revision }) => ({
          hasUpdates: revisions.has(data.id) && revisions.get(data.id) !== revision,
          cloudId: data.id,
          title: data.title,
          mode: data.mode,
          updatedAt: data.updatedAt,
          ...(data.device ? { sourceDevice: data.device } : {}),
          ...(data.git ? { git: data.git } : {}),
          threads: data.threads.length,
          files: data.files.length,
        }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { ...snapshot(state), cloudProjects };
    }
    if (input.type === "projectUnlink") {
      prepared.clear();
      const next: SyncState = {
        ...state,
        projects: state.projects.filter((p) => p.projectId !== input.projectId),
      };
      yield* persist(next);
      return snapshot(next);
    }
    if (input.type === "projectPreview" || input.type === "projectSync") {
      return yield* project(state, input.target, input.type);
    }
    return snapshot(state);
  });

  const run = (input: OssSyncInput): Effect.Effect<OssSyncSnapshot, OssSyncError> => {
    const action = execute(input).pipe(Effect.mapError(failure));
    if (
      input.type === "projectRoots" ||
      input.type === "projectProgress" ||
      input.type === "status"
    )
      return action;
    if (input.type === "projectSync") {
      // The transfer outlives the request so leaving Settings or losing the socket does not
      // cancel an upload. Progress and the final outcome arrive through the live stream.
      return Effect.gen(function* () {
        const deferred = yield* Deferred.make<OssSyncSnapshot, OssSyncError>();
        const effect = lock
          .withPermits(1)(execute(input))
          .pipe(
            Effect.mapError(failure),
            Effect.exit,
            Effect.flatMap((exit) => Deferred.done(deferred, exit)),
          );
        yield* effect.pipe(Effect.forkDetach({ startImmediately: true }));
        return yield* Deferred.await(deferred);
      });
    }
    return lock.withPermits(1)(action);
  };

  const stream: Stream.Stream<OssSyncLive> = Stream.callback<OssSyncLive>(
    (mailbox) =>
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        Queue.offerUnsafe(mailbox, live());
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runForEach((value) => Effect.sync(() => Queue.offerUnsafe(mailbox, value))),
          Effect.forkScoped,
        );
      }),
    { bufferSize: 1, strategy: "sliding" },
  );

  return { run, stream };
});
