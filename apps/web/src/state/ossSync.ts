import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type OssSyncLive,
  type OssSyncSnapshot,
  type ProjectId,
  WS_METHODS,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { localEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentThreadShells } from "./threads";

const rootsVersion = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));
const overviewVersion = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));

export const ossSync = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:oss-sync",
  tag: WS_METHODS.ossSync,
  onSuccess: ({ environmentId, input }, registry) =>
    Effect.sync(() => {
      if (
        input.type === "projectSync" ||
        input.type === "projectUnlink" ||
        input.type === "save" ||
        input.type === "clear"
      ) {
        registry.update(overviewVersion(environmentId), (version) => version + 1);
      }
      if (
        input.type === "projectSync" ||
        input.type === "projectUnlink" ||
        input.type === "clear"
      ) {
        registry.update(rootsVersion(environmentId), (version) => version + 1);
      }
    }),
});

const ossSyncLive = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:oss-sync-live",
  tag: WS_METHODS.subscribeOssSync,
});

const EMPTY_LIVE: OssSyncLive = { progress: null, lastResult: null };
const EMPTY_LIVE_ATOM = Atom.make(AsyncResult.initial<OssSyncLive, never>(false)).pipe(
  Atom.withLabel("oss-sync:live-empty"),
);

/** Background transfer progress and the last finished task for this machine. */
export function useOssSyncLive(environmentId: EnvironmentId | null): OssSyncLive {
  const allowed = useAtomValue(ossSync.permissionAtom(environmentId, { type: "projectProgress" }));
  const result = useAtomValue(
    environmentId && allowed ? ossSyncLive({ environmentId, input: {} }) : EMPTY_LIVE_ATOM,
  );
  return AsyncResult.isSuccess(result) ? result.value : EMPTY_LIVE;
}

/** Never send storage credentials to a remote machine selected in another settings section. */
export function useOssSyncEnvironment() {
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  return useAtomValue(ossSync.permissionAtom(environmentId)) ? environmentId : null;
}

type SyncOverview = {
  status: OssSyncSnapshot;
  cloud: OssSyncSnapshot["cloudProjects"];
  checkedAt: string | null;
  onlineError: unknown;
};

const overview = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (!environmentId || !get(ossSync.permissionAtom(environmentId))) return Effect.succeed(null);
    get(overviewVersion(environmentId));
    const canList = get(ossSync.permissionAtom(environmentId, { type: "projectList" }));
    return Effect.gen(function* () {
      const status = yield* ossSync.run(get.registry, { environmentId, input: { type: "status" } });
      const empty: SyncOverview = { status, cloud: undefined, checkedAt: null, onlineError: null };
      if (!status.config || !canList) return empty;
      return yield* ossSync
        .run(get.registry, { environmentId, input: { type: "projectList" } })
        .pipe(
          Effect.map((snapshot): SyncOverview => ({
            status: snapshot,
            cloud: snapshot.cloudProjects ?? [],
            checkedAt: new Date().toISOString(),
            onlineError: null,
          })),
          Effect.catch((onlineError) => Effect.succeed({ ...empty, onlineError })),
        );
    });
  }).pipe(Atom.withLabel("oss-sync:overview")),
);

/** The app shell keeps this shared, read-only check mounted. Refresh is explicit or follows a write. */
export function useOssSyncOverview(environmentId: EnvironmentId | null) {
  const atom = overview(environmentId);
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const value = AsyncResult.value(result);
  return {
    data: value._tag === "Some" ? value.value : null,
    checking: result.waiting,
    failed: AsyncResult.isFailure(result),
    refresh,
  };
}

const changedProjects = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    const value = AsyncResult.value(get(overview(environmentId)));
    const bindings = value._tag === "Some" ? value.value?.status.projectBindings : undefined;
    const changed = new Set<ProjectId>();
    if (!bindings?.length) return changed;
    const lastSync = new Map(
      bindings.map((binding) => [binding.projectId, Date.parse(binding.lastSync)]),
    );
    for (const thread of get(environmentThreadShells.quietThreadShellsAtom)) {
      if (
        thread.environmentId !== environmentId ||
        thread.archivedAt ||
        thread.deletedAt ||
        thread.linkOrigin ||
        thread.delegatedFrom ||
        thread.workflowRun
      )
        continue;
      const last = lastSync.get(thread.projectId);
      if (
        last !== undefined &&
        [thread.latestUserMessageAt, thread.latestRun?.completedAt].some(
          (at) => at && Date.parse(at) > last,
        )
      )
        changed.add(thread.projectId);
    }
    return changed;
  }),
);

export function useOssSyncChangedProjects(environmentId: EnvironmentId | null) {
  return useAtomValue(changedProjects(environmentId));
}

const projectRoots = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    const input = { type: "projectRoots" } as const;
    if (!environmentId || !get(ossSync.permissionAtom(environmentId, input))) {
      return Effect.succeed([]);
    }
    get(rootsVersion(environmentId));
    return ossSync
      .run(get.registry, { environmentId, input })
      .pipe(Effect.map((snapshot) => snapshot.projectRoots ?? []));
  }).pipe(Atom.withLabel("oss-sync:project-roots")),
);

export function useSyncedProjectRoots(
  environmentId: EnvironmentId,
  projectId: ProjectId | undefined,
  cwd: string | undefined,
) {
  const result = useAtomValue(projectRoots(projectId && cwd ? environmentId : null));
  if (!cwd || !AsyncResult.isSuccess(result)) return undefined;
  const binding = result.value.find((entry) => entry.projectId === projectId);
  return binding &&
    normalizeProjectPathForComparison(binding.root) === normalizeProjectPathForComparison(cwd)
    ? binding.sourceRoots
    : undefined;
}
