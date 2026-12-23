import {
  type OssProjectProgress,
  type OssProjectTarget,
  type OssSyncConfig,
  type OssSyncError,
  type OssSyncInput,
  type OssSyncSnapshot,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { isSensitiveMemory } from "../memory/memoryText.ts";
import type { ProjectOperationError } from "../project/ProjectService.ts";
import { fail, failure, io } from "./SyncIO.ts";
import { syncProject, type ProjectDeps } from "./ProjectSync.ts";
import { projectArchive } from "./ProjectArchive.ts";
import {
  clearState,
  loadState,
  readProjectRoots,
  saveState,
  type ProjectLink,
  type SyncState,
} from "./SyncStore.ts";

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

export const makeEngine = Effect.fn("OssSync.make")(function* (
  deps: ProjectDeps & {
    secrets: Pick<ServerSecretStore["Service"], "get" | "set" | "remove">;
    projectRoot: (projectId: ProjectId) => Effect.Effect<string | undefined, ProjectOperationError>;
  },
) {
  const lock = yield* Semaphore.make(1);
  const load = Effect.fn("OssSync.load")(function* () {
    return yield* loadState(deps.sql, deps.secrets);
  });
  const persist = (state: SyncState) => saveState(deps.sql, deps.secrets, state);
  let active: { status: OssSyncSnapshot; progress: OssProjectProgress } | undefined;
  const project = Effect.fn("OssSync.runProject")(function* (
    state: SyncState,
    target: OssProjectTarget,
    action: "projectPreview" | "projectSync",
  ) {
    const { projectId } = target;
    const bound = state.projects.find((p) => p.projectId === projectId);
    const task: NonNullable<typeof active> = {
      status: snapshot(state),
      progress: { projectId, phase: "scan", current: 0, total: 0, item: "" },
    };
    active = task;
    const credentials = [
      state.config.accessKeyId,
      state.config.accessKeySecret,
      state.config.recoveryKey,
    ];
    const report = (value: OssProjectProgress) => {
      const sensitive =
        credentials.some((secret) => value.item.includes(secret)) || isSensitiveMemory(value.item);
      const item = sensitive ? "" : value.item.slice(0, 512);
      const { phase, item: previous, recent = [] } = task.progress;
      const completed =
        previous &&
        previous !== item &&
        (phase === "threads" || phase === "upload" || phase === "download");
      task.progress = {
        ...value,
        item,
        recent: completed
          ? [previous, ...recent.filter((name) => name !== previous)].slice(0, 12)
          : recent,
      };
    };
    return yield* Effect.gen(function* () {
      const data = yield* syncProject(deps, state, target, action === "projectPreview", report);
      const next = data.link ? withProject(state, data.link) : state;
      if (data.link) yield* persist(next);
      return { ...snapshot(next), projectPreview: data.projectPreview, result: data.result };
    }).pipe(
      Effect.tapError((error) => {
        if (!bound || action === "projectPreview") return Effect.void;
        return persist(withProject(state, { ...bound, lastError: failure(error).reason })).pipe(
          Effect.ignore,
        );
      }),
      Effect.ensuring(
        Effect.sync(() => {
          active = undefined;
        }),
      ),
    );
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
      if (!active) return snapshot(yield* load());
      return input.type === "projectProgress"
        ? { ...active.status, progress: active.progress }
        : active.status;
    }
    if (input.type === "clear") {
      yield* clearState(deps.sql, deps.secrets);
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
    return input.type === "projectRoots" ||
      input.type === "projectProgress" ||
      input.type === "status"
      ? action
      : lock.withPermits(1)(action);
  };
  return { run };
});
