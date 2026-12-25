import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type OssSyncLive,
  type ProjectId,
  WS_METHODS,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { localEnvironmentIdAtom } from "./primaryEnvironment";

const rootsVersion = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));

export const ossSync = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:oss-sync",
  tag: WS_METHODS.ossSync,
  onSuccess: ({ environmentId, input }, registry) =>
    Effect.sync(() => {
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
