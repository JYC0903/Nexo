import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { type ImportedHistoryMessage, importedMessageEvents } from "./importedHistory.ts";

type Fork = Extract<OrchestrationV2Command, { type: "thread.fork" }>;
type Source = Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "providerThreads">;

export function canCopyCodexHistory(source: Source, command: Fork) {
  const { thread } = source;
  const provider = source.providerThreads.find((p) => p.id === thread.activeProviderThreadId);
  return (
    command.copyCodexHistory === true &&
    command.sourcePoint.type === "latest_stable" &&
    !command.sideChat &&
    command.createdBy === "user" &&
    command.creationSource === "web" &&
    thread.guestShare == null &&
    thread.linkOrigin == null &&
    thread.workflowRun == null &&
    thread.deletedAt === null &&
    thread.archivedAt === null &&
    isListedThreadLineage(thread.lineage) &&
    !isDelegatedAppThread(thread) &&
    provider?.driver === "codex" &&
    provider.nativeThreadRef?.driver === "codex" &&
    provider.providerInstanceId === thread.providerInstanceId
  );
}

export const COPY_MESSAGE_LIMIT = 200;

// Imports have no native run/checkpoint to fork. Reuse the import handoff so the first
// explicit send gets recent dialogue, never a native reference to the locked session.
export function codexCopyEvents(
  source: Source,
  command: Fork,
  messages: OrchestrationV2ThreadProjection["messages"],
  now: DateTime.Utc,
) {
  const { thread, runs } = source;
  const boundary = runs.reduce(
    (last, r) => (r.freshContext && r.status !== "queued" ? Math.max(last, r.ordinal) : last),
    0,
  );
  const roots = new Map(
    runs
      .filter(
        (r) => r.status === "completed" && r.ordinal >= boundary && r.delegatedTaskId === undefined,
      )
      .map((r) => [r.id, r.rootNodeId]),
  );
  const copied: ImportedHistoryMessage[] = [];
  let remaining = 160_000;
  for (let i = messages.length - 1; i >= 0 && copied.length < COPY_MESSAGE_LIMIT; i--) {
    const m = messages[i];
    if (
      !m ||
      m.streaming ||
      m.role === "system" ||
      m.notification ||
      m.workflowScript ||
      m.scheduledTaskId ||
      m.context?.guest ||
      m.linkedSender ||
      m.senderThreadId ||
      m.delegatedCompletion ||
      m.idleCompaction ||
      !m.text.trim() ||
      (m.role === "user" && m.createdBy !== "user")
    )
      continue;
    if (m.runId === null) {
      if (boundary !== 0 || thread.historyOrigin !== "v1_import" || m.nodeId !== null) continue;
    } else if (!roots.has(m.runId) || (m.nodeId !== null && roots.get(m.runId) !== m.nodeId))
      continue;
    if (m.text.length > remaining) break;
    remaining -= m.text.length;
    copied.push({ role: m.role, text: m.text, createdAt: DateTime.formatIso(m.createdAt) });
  }

  const id = command.targetThreadId;
  const target: OrchestrationV2AppThread = {
    id,
    createdBy: "user",
    creationSource: "web",
    projectId: thread.projectId,
    title: command.title ?? thread.title,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    activeProviderThreadId: null,
    historyOrigin: "v1_import",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...(thread.toolOverrides ? { toolOverrides: thread.toolOverrides } : {}),
  };
  return {
    target,
    history: copied.reverse().flatMap((message, index) =>
      importedMessageEvents({
        prefix: "nexo-codex-copy",
        threadId: id,
        index,
        message,
      }),
    ),
  };
}
