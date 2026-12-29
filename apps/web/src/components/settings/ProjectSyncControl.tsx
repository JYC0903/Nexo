import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  OssProjectBinding,
  OssProjectTarget,
  OssSyncSnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { OssSkippedThreads } from "./OssSkippedThreads";
import {
  CloudAlertIcon,
  CloudCheckIcon,
  CloudDownloadIcon,
  CloudIcon,
  CloudUploadIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import {
  ossSync,
  useOssSyncChangedProjects,
  useOssSyncEnvironment,
  useOssSyncLive,
  useOssSyncOverview,
} from "~/state/ossSync";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  confirmProjectSync,
  syncFailure,
  syncMessage,
  syncPhaseLabel,
  syncProgressSummary,
  type RunOssSync,
} from "./OssSync.logic";

export function projectSyncState(input: {
  binding: OssProjectBinding | undefined;
  localChanges: boolean;
  cloudProjects: OssSyncSnapshot["cloudProjects"];
  busy?: boolean;
  failed?: boolean;
}) {
  if (input.busy) return "busy";
  if (input.failed || input.binding?.lastError) return "failed";
  if (!input.binding) return "unlinked";
  const remote = input.cloudProjects?.find((item) => item.cloudId === input.binding?.cloudId);
  if (remote?.hasUpdates) return input.localChanges ? "both" : "download";
  if (input.cloudProjects && !remote) return "missing";
  if (input.binding.skipped) return "skipped";
  if (input.localChanges) return "upload";
  return remote ? "quiet" : "unknown";
}

export function ProjectSyncControl(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  title: string;
  className?: string;
  sidebarRow?: string;
}) {
  const local = useOssSyncEnvironment();
  return local === props.environmentId ? (
    <LocalProjectSyncControl key={props.projectId} {...props} />
  ) : null;
}

function LocalProjectSyncControl({
  environmentId,
  projectId,
  title,
  className,
  sidebarRow,
}: Parameters<typeof ProjectSyncControl>[0]) {
  const gt = useGT();
  const overview = useOssSyncOverview(environmentId);
  const live = useOssSyncLive(environmentId);
  const localChanges = useOssSyncChangedProjects(environmentId).has(projectId);
  const base = { projectId, mode: "auto" } as const;
  const canSync = useAtomValue(
    ossSync.permissionAtom(environmentId, {
      type: "projectSync",
      target: { ...base, direction: "upload" },
    }),
  );
  const command = useAtomCommand(ossSync, { reportFailure: false, reportDefect: false });
  const locked = useRef(false);
  const generation = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- never start a write from a preview after its project was unmounted
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<{
    message: string;
    skippedThreads?: OssProjectBinding["skippedThreads"];
    error?: boolean;
    threadId?: ThreadId;
  } | null>(null);
  const binding = overview.data?.status.projectBindings?.find(
    (entry) => entry.projectId === projectId,
  );
  const progress = live.progress?.projectId === projectId ? live.progress : null;
  const latest = (live.recentResults ?? (live.lastResult ? [live.lastResult] : [])).find(
    (entry) => entry.projectId === projectId,
  );
  const configured = Boolean(overview.data?.status.config);
  const state = projectSyncState({
    binding,
    localChanges,
    cloudProjects: overview.data?.cloud,
    busy: !!progress || pending,
    failed: feedback?.error || latest?.result === "failed",
  });

  if (!canSync || (!overview.data && !overview.failed)) return null;

  const appearance = {
    busy: [RefreshCwIcon, gt`Sync in progress`, "motion-safe:animate-spin text-info"],
    failed: [CloudAlertIcon, gt`Sync needs attention`, "text-error"],
    missing: [CloudAlertIcon, gt`Cloud copy not found`, "text-warning"],
    unlinked: [CloudIcon, gt`Not synced`, "text-muted-foreground"],
    both: [CloudAlertIcon, gt`Changes on both sides`, "text-warning"],
    download: [CloudDownloadIcon, gt`Cloud changes to fetch`, "text-info"],
    skipped: [CloudAlertIcon, gt`Some conversations were skipped`, "text-warning"],
    upload: [CloudUploadIcon, gt`Local conversations to upload`, "text-info"],
    quiet: [CloudCheckIcon, gt`No known conversation updates`, "text-success"],
    unknown: [CloudIcon, gt`Cloud status not checked`, "text-muted-foreground"],
  } as const;
  const [Icon, label, color] = appearance[state];
  const name = gt`Sync ${{ title }}: ${{ status: label }}`;
  const disabled = !!live.progress || pending;

  function transfer(direction: OssProjectTarget["direction"]) {
    if (locked.current || live.progress) return;
    locked.current = true;
    const ticket = generation.current;
    setPending(true);
    setFeedback(null);
    const run: RunOssSync = async (input) => {
      const result = await command({ input, environmentId });
      if (ticket !== generation.current) return null;
      if (result._tag === "Success") return result.value;
      const error = squashAtomCommandFailure(result);
      const reason = error && typeof error === "object" && "reason" in error ? error.reason : null;
      setFeedback({ error: true, message: syncFailure(reason, gt) });
      if (reason === "remoteChanges" || reason === "conflict") overview.refresh();
      return null;
    };
    async function previewAndTransfer() {
      const target = { ...base, direction };
      const preview = (await run({ type: "projectPreview", target }))?.projectPreview;
      if (!preview) return;
      const confirmed = await confirmProjectSync(target, title, preview, gt, run, (message) => {
        if (ticket === generation.current) setFeedback({ error: true, message });
      });
      if (!confirmed || ticket !== generation.current) return;
      const result = await run({ type: "projectSync", target: confirmed });
      if (!result) return;
      const skipped = result.projectPreview?.skipped;
      const messages = [
        skipped
          ? gt`Skipped conversations` + " (" + skipped + ")"
          : (syncMessage(result.result, gt) ?? gt`Done`),
      ];
      if (result.projectPreview?.gitMismatch)
        messages.push(gt`Git differs on this device. Fetching sync data does not change Git.`);
      setFeedback({
        message: messages.join(" "),
        skippedThreads: result.projectPreview?.skippedThreads,
        ...(result.continueThreadId ? { threadId: result.continueThreadId } : {}),
      });
    }
    return previewAndTransfer().finally(() => {
      locked.current = false;
      setPending(false);
    });
  }

  const recentThread = feedback?.threadId ?? latest?.continueThreadId;
  const lastSync = binding?.lastSync ? new Date(binding.lastSync).toLocaleString() : null;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) setFeedback(null);
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            data-project-sync-action=""
            data-sidebar-action-for={sidebarRow}
            size="icon-xs"
            variant="ghost-muted"
            className={cn("shrink-0", className)}
            aria-label={name}
            title={name}
          />
        }
      >
        <Icon className={cn("size-3.5", color)} aria-hidden />
      </PopoverTrigger>
      <PopoverPopup width="md" align="end" aria-label={name}>
        <div className="space-y-3 text-sm">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="font-semibold wrap-anywhere" dir="auto">
                {title}
              </p>
              <p className="text-muted-foreground">{label}</p>
            </div>
            {(configured || overview.failed) && (
              <Button
                size="icon-sm"
                title={gt`Refresh`}
                aria-label={gt`Refresh`}
                variant="ghost"
                disabled={disabled || overview.checking}
                onClick={() => {
                  setFeedback(null);
                  overview.refresh();
                }}
              >
                <RefreshCwIcon aria-hidden />
              </Button>
            )}
          </div>
          {progress ? (
            <div role="status" className="space-y-1">
              <p>
                {syncPhaseLabel(progress.phase, gt)} {syncProgressSummary(progress)}
              </p>
              {progress.item && (
                <p className="wrap-anywhere text-xs text-muted-foreground">{progress.item}</p>
              )}
            </div>
          ) : (
            <div className="space-y-1 text-xs text-muted-foreground">
              {lastSync && <p>{gt`Last synced ${{ time: lastSync }}`}</p>}
              {overview.checking ? (
                <p>{gt`Checking cloud status…`}</p>
              ) : overview.data?.checkedAt ? (
                <p>{gt`Cloud checked ${{ time: new Date(overview.data.checkedAt).toLocaleString() }}`}</p>
              ) : null}
              {(overview.failed || overview.data?.onlineError != null) && (
                <p>{gt`Could not check cloud status. Refresh to try again.`}</p>
              )}
              {binding && <p>{gt`Files and memories are checked before a transfer.`}</p>}
              {!binding && configured && (
                <>
                  <p>{gt`Git repositories sync conversations, memories and attachments only. Other projects also sync eligible files.`}</p>
                  <p>{gt`OSS can see project, folder and file names. Other contents are encrypted; chat attachments are uploaded without encryption.`}</p>
                </>
              )}
            </div>
          )}
          {feedback ? (
            <p
              role={feedback.error ? "alert" : "status"}
              className={feedback.error ? "text-error" : "text-muted-foreground"}
            >
              {feedback.message}
              <OssSkippedThreads threads={feedback.skippedThreads} />
            </p>
          ) : !progress && (latest?.reason || binding?.lastError) ? (
            <p role="alert" className="text-error">
              {syncFailure(latest?.reason ?? binding?.lastError, gt)}
            </p>
          ) : null}
          {!progress && !feedback && state === "skipped" && (
            <OssSkippedThreads threads={binding?.skippedThreads} />
          )}
          <div className="flex flex-wrap gap-1.5">
            {configured ? (
              <>
                <Button
                  size="sm"
                  disabled={disabled || state === "missing"}
                  onClick={() => void transfer("upload")}
                >
                  <CloudUploadIcon aria-hidden />
                  {binding ? gt`Upload to cloud` : gt`Enable and upload`}
                </Button>
                {binding && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled || state === "missing"}
                    onClick={() => void transfer("download")}
                  >
                    <CloudDownloadIcon aria-hidden />
                    {gt`Fetch from cloud`}
                  </Button>
                )}
              </>
            ) : (
              overview.data && (
                <Link
                  to="/settings/sync"
                  onClick={() => setOpen(false)}
                  className="text-primary underline-offset-4 hover:underline"
                >{gt`Configure OSS`}</Link>
              )
            )}
          </div>
          {recentThread && !progress && (
            <Link
              className="block text-primary underline-offset-4 hover:underline"
              to="/$environmentId/$threadId"
              onClick={() => setOpen(false)}
              params={{ environmentId, threadId: recentThread }}
            >{gt`Continue conversation`}</Link>
          )}
          {configured && (
            <Link
              className="block text-xs text-muted-foreground underline-offset-4 hover:underline"
              to="/sync"
              onClick={() => setOpen(false)}
            >{gt`Manage sync`}</Link>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
