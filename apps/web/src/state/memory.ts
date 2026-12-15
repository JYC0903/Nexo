import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";

export const manageMemory = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:memory:manage",
  tag: WS_METHODS.memoryManage,
});
