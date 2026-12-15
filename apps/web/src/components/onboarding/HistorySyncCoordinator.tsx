import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import {
  checkedThisLaunch,
  planHistorySync,
  readHistorySync,
  useHistorySync,
} from "../../onboarding/historySync";
import { useProjectScans } from "../../onboarding/useProjectScans";
import { agentSessionImport } from "../../state/agentSessions";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

export function HistorySyncCoordinator() {
  const id = usePrimaryEnvironmentId();
  const allowed = useEnvironmentScope(id, AuthOrchestrationOperateScope);
  return id !== null && allowed ? <StartupScan key={id} environmentId={id} /> : null;
}

function StartupScan({ environmentId }: { environmentId: EnvironmentId }) {
  const [sync] = useHistorySync(environmentId);
  const [done, setDone] = useState(() => checkedThisLaunch.has(environmentId));
  const [scan] = useProjectScans(sync && !done ? [environmentId] : [], sync?.range);
  const importThreads = useAtomCommand(agentSessionImport, { reportFailure: false });
  const navigate = useNavigate();
  const gt = useGT();
  const ready = scan !== undefined && !scan.isPending;

  const start = useEffectEvent(async () => {
    if (!sync || !scan || checkedThisLaunch.has(environmentId)) return;
    checkedThisLaunch.add(environmentId);
    const review = () => void navigate({ to: "/welcome", hash: `projects:${environmentId}` });
    const { targets, discovered } = planHistorySync(sync, scan.data?.candidates ?? []);
    let missed = !!scan.error || !!scan.data?.truncated;
    let added = 0;
    for (const input of targets) {
      // A different tab can revoke permission while the preceding project is being imported.
      const current = readHistorySync(environmentId);
      if (
        !current ||
        current.reviewedAt !== sync.reviewedAt ||
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      )
        return;
      const result = await importThreads({ environmentId, input });
      if (result._tag !== "Success") {
        missed = true;
        continue;
      }
      added += result.value.importedCount;
      if (result.value.skippedCount > 0) missed = true;
    }
    if (missed || discovered) {
      toastManager.add({
        type: missed ? "warning" : "info",
        title: missed ? gt`Some history was not imported` : gt`New projects found in agent history`,
        actionProps: { children: gt`Review projects`, onClick: review },
      });
    } else if (added > 0) {
      toastManager.add({ type: "success", title: gt`Project history updated` });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- once per browser launch, after the opted-in scan settles
  useEffect(() => {
    if (ready) void start().finally(() => setDone(true));
  }, [ready]);
  return null;
}
