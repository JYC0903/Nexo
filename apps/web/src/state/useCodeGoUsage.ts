import { useAtomValue } from "@effect/atom-react";
import type { CodeGoUsageInput, CodeGoUsageResult, EnvironmentId } from "@t3tools/contracts";

import { usePrimaryEnvironmentId } from "./environments";
import { primaryServerConfigAtom, serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

export function useCodeGoUsage(selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null) {
  const environmentId = usePrimaryEnvironmentId();
  const supported = useAtomValue(
    primaryServerConfigAtom,
    (config) => config?.environment.capabilities.codeGoUsage === true,
  );
  const allowed = useAtomValue(serverEnvironment.getCodeGoUsage.permissionAtom(environmentId));
  const query = useAtomCommand(serverEnvironment.getCodeGoUsage);
  if (
    !supported ||
    !allowed ||
    environmentId === null ||
    (selectedEnvironmentIds && !selectedEnvironmentIds.has(environmentId))
  ) {
    return null;
  }

  return async (input: CodeGoUsageInput): Promise<CodeGoUsageResult> => {
    const result = await query({ environmentId, input });
    return result._tag === "Success" ? result.value : { status: "unavailable" };
  };
}
