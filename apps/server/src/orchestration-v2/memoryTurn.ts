import {
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
} from "@t3tools/contracts";
import { historyCost, handoffBudget } from "@t3tools/provider-core/server/handoffBudget";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  isAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";

import { isSensitiveMemory } from "../memory/memoryText.ts";
import { withInlineContext } from "./ContextHandoffDelivery.ts";

// Some forwarded, scheduled and generated prompts also have the user role. Automatic
// capture, MCP suggestions and recall must agree on what counts as a private human turn.
export function isMemoryTurn({
  thread,
  run,
  attempt,
  message,
}: {
  readonly thread: OrchestrationV2AppThread;
  readonly run: OrchestrationV2Run;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly message: OrchestrationV2ConversationMessage;
}): boolean {
  return (
    (thread.createdBy === "user" || thread.historyOrigin === "v1_import") &&
    thread.linkOrigin == null &&
    thread.guestShare == null &&
    thread.workflowRun == null &&
    isListedThreadLineage(thread.lineage) &&
    !isDelegatedAppThread(thread) &&
    attempt.reason === "initial" &&
    run.manualContinuationOfRunId === undefined &&
    run.restartContinuationOfRunId === undefined &&
    run.usageLimitContinuationOfRunId === undefined &&
    run.freshContext !== true &&
    run.delegatedTaskId === undefined &&
    run.sourcePlanRef === undefined &&
    run.outputSchema === undefined &&
    message.id === run.userMessageId &&
    message.role === "user" &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    message.context?.guest === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.notification === undefined &&
    message.workflowScript !== true &&
    message.delegatedCompletion === undefined &&
    !message.context?.records.length &&
    message.text.trim() !== "" &&
    !/^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u.test(message.text) &&
    !isAttachmentOnlyBootstrapPrompt(message.text) &&
    !isSensitiveMemory(message.text) &&
    collectAssistantCitations(message.text).length === 0 &&
    collectComposerContextReferences(message.text).length === 0
  );
}

// Let mandatory handoffs (including native injections) go first. Do not load a whole
// conversation for an estimate when the provider does not report session usage.
export function withTurnMemory(
  input: Omit<Parameters<typeof handoffBudget>[0], "nativeContextEstimate"> & {
    readonly context: string;
    readonly memory: string;
    readonly injectedBytes: number;
  },
) {
  const context = input.context === "" ? input.memory : `${input.memory}\n\n${input.context}`;
  if (withInlineContext(context, input.userText).length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS)
    return input.context;
  const budget = handoffBudget({ ...input, nativeContextEstimate: 0 });
  return historyCost([], context) + input.injectedBytes <= budget ? context : input.context;
}
