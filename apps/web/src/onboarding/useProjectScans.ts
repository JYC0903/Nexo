import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, AgentSessionHistoryRange } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useContext } from "react";

import { agentSessionScan } from "../state/agentSessions";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { formatEnvironmentQueryError } from "../state/query";

function scansForRange(historyRange: AgentSessionHistoryRange) {
  const scanAtom = (environmentId: EnvironmentId) =>
    agentSessionScan({ environmentId, input: { historyRange } });
  return {
    scanAtom,
    projectScansAtom: environmentAtomList("web-project-scans:" + historyRange, scanAtom),
  };
}
const ranges = {
  "30d": scansForRange("30d"),
  "90d": scansForRange("90d"),
  all: scansForRange("all"),
};

export function useProjectScans(
  environmentIds: readonly EnvironmentId[],
  range: AgentSessionHistoryRange = "30d",
) {
  const { scanAtom, projectScansAtom } = ranges[range];
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const results = useAtomValue(projectScansAtom(environmentIdsKey(environmentIds)));
  return environmentIds.map((environmentId, index) => {
    const result = results[index]!;
    return {
      environmentId,
      data: AsyncResult.getOrElse(result, () => null),
      error: result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, resolve) : null,
      isPending: result.waiting || result._tag === "Initial",
      refresh: () => registry.refresh(scanAtom(environmentId)),
    };
  });
}
