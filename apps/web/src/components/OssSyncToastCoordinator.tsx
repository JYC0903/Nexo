import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, OssSyncTaskResult } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useOssSyncLive, useOssSyncOverview } from "~/state/ossSync";
import {
  syncFailure,
  syncMessage,
  syncPhaseLabel,
  syncProgressSummary,
} from "./settings/OssSync.logic";
import { OssSkippedThreads } from "./settings/OssSkippedThreads";
import { stackedThreadToast, toastManager } from "./ui/toast";

function progressDescription(
  progress: NonNullable<ReturnType<typeof useOssSyncLive>["progress"]>,
  gt: ReturnType<typeof useGT>,
): string {
  const parts = [syncPhaseLabel(progress.phase, gt)];
  const summary = syncProgressSummary(progress);
  if (summary) parts.push(summary);
  if (progress.item) parts.push(progress.item);
  return parts.join(" · ");
}

function resultToast(result: OssSyncTaskResult, gt: ReturnType<typeof useGT>) {
  const failed = result.result === "failed";
  const verb =
    result.direction === "upload"
      ? failed
        ? gt`Upload failed`
        : gt`Upload finished`
      : failed
        ? gt`Fetch failed`
        : gt`Fetch finished`;
  const title = `${result.title || result.projectId} · ${verb}`;
  const description = failed ? (
    syncFailure(result.reason, gt)
  ) : result.skipped ? (
    <>
      {gt`Skipped conversations`} ({result.skipped})
      <OssSkippedThreads threads={result.skippedThreads} />
    </>
  ) : (
    (syncMessage(result.result, gt) ?? gt`Done`)
  );
  return stackedThreadToast({
    type: failed ? "error" : result.skipped ? "warning" : "success",
    title,
    description,
    timeout: failed ? 0 : 8_000,
    data: { hideCopyButton: true },
  });
}

/** Keeps sync progress and its outcome visible after the user leaves the sync settings page. */
export function OssSyncToastCoordinator() {
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  const pathname = useLocation({ select: (location) => location.pathname });
  return environmentId ? (
    <EnvironmentSyncToasts
      environmentId={environmentId}
      onSyncSettings={pathname === "/settings/sync"}
    />
  ) : null;
}

function EnvironmentSyncToasts({
  environmentId,
  onSyncSettings,
}: {
  environmentId: EnvironmentId;
  onSyncSettings: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  useOssSyncOverview(environmentId);
  const live = useOssSyncLive(environmentId);
  const progressToast = useRef<ReturnType<typeof toastManager.add> | null>(null);
  const lastResultKey = useRef<string | null>(null);
  // A result that predates this mount was already reported where the user saw it.
  const mountedAt = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records mount time to ignore results from before this view existed
  useEffect(() => {
    mountedAt.current = Date.now();
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- imperative toastManager toasts mirror the server's live sync progress
  useEffect(() => {
    const progress = live.progress;
    const closeProgress = () => {
      if (progressToast.current !== null) {
        toastManager.close(progressToast.current);
        progressToast.current = null;
      }
    };
    if (progress && progress.action !== "preview" && !onSyncSettings) {
      const title = progress.title
        ? `${progress.title} · ${progress.direction === "download" ? gt`Fetching` : gt`Uploading`}`
        : progress.direction === "download"
          ? gt`Fetching`
          : gt`Uploading`;
      const options = stackedThreadToast({
        type: "loading",
        title,
        description: progressDescription(progress, gt),
        timeout: 0,
        data: { hideCopyButton: true },
      });
      if (progressToast.current === null) {
        const toastId = toastManager.add({
          ...options,
          onClose: () => {
            if (progressToast.current === toastId) progressToast.current = null;
          },
        });
        progressToast.current = toastId;
      } else {
        toastManager.update(progressToast.current, options);
      }
    } else {
      closeProgress();
    }

    const result = live.lastResult;
    if (!result) return;
    const key = `${result.projectId}:${result.finishedAt}`;
    if (lastResultKey.current === key) return;
    lastResultKey.current = key;
    if (onSyncSettings || Date.parse(result.finishedAt) < mountedAt.current) return;
    closeProgress();
    const threadId = result.continueThreadId;
    toastManager.add({
      ...resultToast(result, gt),
      ...(threadId
        ? {
            actionProps: {
              children: gt`Continue conversation`,
              onClick: () =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: { environmentId, threadId },
                }),
            },
          }
        : {}),
    });
  }, [environmentId, gt, live.lastResult, live.progress, navigate, onSyncSettings]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the tracked progress toast when the coordinator unmounts
  useEffect(
    () => () => {
      if (progressToast.current !== null) {
        toastManager.close(progressToast.current);
        progressToast.current = null;
      }
    },
    [],
  );

  return null;
}
