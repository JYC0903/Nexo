import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { localEnvironmentIdAtom } from "./primaryEnvironment";

export const ossSync = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:oss-sync",
  tag: WS_METHODS.ossSync,
});

/** Never send storage credentials to a remote machine selected in another settings section. */
export function useOssSyncEnvironment() {
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  return useAtomValue(ossSync.permissionAtom(environmentId)) ? environmentId : null;
}
