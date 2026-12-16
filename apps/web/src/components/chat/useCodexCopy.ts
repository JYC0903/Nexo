import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { useRef } from "react";

import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { newThreadId } from "../../lib/utils";
import { waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { toastManager } from "../ui/toast";
import { isCodexWriterConflict } from "./codexWriter";

interface CopyInput {
  environmentId: EnvironmentId;
  threadId: ThreadId | undefined;
  title: string | undefined;
  serverProjection: ThreadStructure | null;
  serverError: string | null;
  serverErrorCode: string | null;
}

function failedInput(input: CopyInput) {
  const view = input.serverProjection;
  if (
    !view ||
    view.thread.id !== input.threadId ||
    !isCodexWriterConflict(input.serverError, input.serverErrorCode)
  )
    return;
  const last = view.runs.at(-1);
  if (last?.status !== "failed" || last.startedAt !== null) return;
  return view.messages.find(
    (m) =>
      m.id === last.userMessageId &&
      m.role === "user" &&
      m.createdBy === "user" &&
      !m.scheduledTaskId,
  );
}

export function useCodexCopy(input: CopyInput) {
  const m = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const pending = useRef(false);
  const copy = useOrchestrationCommand(threadEnvironment.copyCodexConversation, {
    reportFailure: false,
  });
  return async () => {
    const { threadId, environmentId, title } = input;
    if (!threadId || pending.current) return;
    pending.current = true;
    const createCopy = async () => {
      const pathname = router.latestLocation.pathname;
      const source = scopeThreadRef(environmentId, threadId);
      const target = scopeThreadRef(environmentId, newThreadId());
      const result = await copy({
        environmentId,
        input: {
          sourceThreadId: threadId,
          targetThreadId: target.threadId,
          title: m(msg`${{ title: title ?? "Codex" }} · Copy`),
        },
      });
      if (result._tag === "Failure" || !(await waitForThreadShell(target))) {
        toastManager.add({
          type: "error",
          title: m(msg("Could not open the copy. Check the sidebar before trying again.")),
        });
        return;
      }
      const store = useComposerDraftStore.getState();
      const draft = store.getComposerDraft(source);
      const prior = composerDraftHasUserContent(draft) ? undefined : failedInput(input);
      const text = prior?.text ?? draft?.prompt;
      if (text && !composerDraftHasUserContent(store.getComposerDraft(target)))
        store.setPrompt(target, text);
      if (
        (draft && composerDraftHasUserContent({ ...draft, prompt: "" })) ||
        prior?.attachments.length ||
        prior?.context?.records.length
      ) {
        toastManager.add({
          type: "warning",
          title: m(msg("Only text was copied. Reattach files and references before sending.")),
        });
      }
      if (router.latestLocation.pathname === pathname) {
        await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(target) });
      }
    };
    await createCopy()
      .catch(() => {
        toastManager.add({
          type: "error",
          title: m(msg("Could not open the copy. Check the sidebar before trying again.")),
        });
      })
      .finally(() => {
        pending.current = false;
      });
  };
}
