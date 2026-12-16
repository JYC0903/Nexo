import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type ThreadId, WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useAtomCommand } from "./use-atom-command";

export const codexWriterPreflight = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:codex-writer:preflight",
  tag: WS_METHODS.codexWriterPreflight,
});

/** Advisory only: an older, slow or unreachable server cannot establish a writer conflict. */
export function useCodexWriterPreflight() {
  const run = useAtomCommand(codexWriterPreflight, { reportFailure: false });
  return async (environmentId: EnvironmentId, threadId: ThreadId) => {
    const result = await run(
      { environmentId, input: { threadId } },
      { signal: AbortSignal.timeout(3_000) },
    );
    return result._tag === "Success" ? result.value.status : "unknown";
  };
}
