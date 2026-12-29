import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { ProjectId } from "@t3tools/contracts";
import type {
  EnvironmentId,
  OssProjectBinding,
  OssProjectTarget,
  OssSyncInput,
  OssSyncSnapshot,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { OssSkippedThreads } from "./OssSkippedThreads";
import { useEffect, useRef, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useClientSettings } from "~/hooks/useSettings";
import { useQuietThreadShells } from "~/state/entities";
import {
  ossSync,
  useOssSyncChangedProjects,
  useOssSyncLive,
  useOssSyncOverview,
} from "~/state/ossSync";
import { ProjectSyncControl, projectSyncState } from "./ProjectSyncControl";
import { formatDateTimeTimestamp } from "~/timestampFormat";

import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { LocalProjectPicker, type ProjectOption } from "./OssSyncProjectPicker";
import { OssSyncCloud } from "./OssSyncCloud";
import { confirmProjectSync, syncMessage, syncFailure, type RunOssSync } from "./OssSync.logic";
import { SettingsSection } from "./settingsLayout";

type ProjectProps = {
  environmentId: EnvironmentId;
  pending: OssSyncInput["type"] | null;
  run: RunOssSync;
  onReset: () => void;
};

function PendingSync({
  environmentId,
  projects,
  onCloud,
}: {
  environmentId: EnvironmentId;
  projects: readonly EnvironmentProject[];
  onCloud: () => void;
}) {
  const gt = useGT();
  const overview = useOssSyncOverview(environmentId);
  const changed = useOssSyncChangedProjects(environmentId);
  const { progress, recentResults } = useOssSyncLive(environmentId);
  const bindings = overview.data?.status.projectBindings ?? [];
  const cloud = overview.data?.cloud;
  const linked = new Set(bindings.map((binding) => binding.cloudId));
  const unlinked = cloud?.filter((project) => !linked.has(project.cloudId)).length ?? 0;
  const rows = projects.flatMap((project) => {
    const binding = bindings.find((item) => item.projectId === project.id);
    const result = recentResults?.find((item) => item.projectId === project.id);
    const state = projectSyncState({
      binding,
      localChanges: changed.has(project.id),
      cloudProjects: cloud,
      busy: progress?.projectId === project.id,
      failed: result?.result === "failed",
    });
    if (state === "quiet" || state === "unlinked" || state === "unknown") return [];
    return [{ project, state, binding } as const];
  });
  const labels = {
    busy: gt`Sync in progress`,
    failed: gt`Sync needs attention`,
    missing: gt`Cloud copy not found`,
    skipped: gt`Some conversations were skipped`,
    upload: gt`Local conversations to upload`,
    download: gt`Cloud changes to fetch`,
    both: gt`Changes on both sides`,
  };
  const checked = overview.data?.checkedAt;
  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
        <span role="status">
          {overview.checking
            ? gt`Checking cloud status…`
            : checked
              ? gt`Cloud checked ${{ time: new Date(checked).toLocaleString() }}`
              : gt`Could not check cloud status. Refresh to try again.`}
        </span>
        <Button
          size="sm"
          variant="ghost"
          disabled={overview.checking || !!progress}
          onClick={overview.refresh}
        >
          <RefreshIcon refreshing={overview.checking} /> {gt`Refresh`}
        </Button>
      </div>
      {rows.map(({ project, state, binding }) => (
        <div key={project.id} className="flex items-center justify-between gap-3 border-b pb-3">
          <div className="min-w-0">
            <p className="truncate font-medium">{project.title}</p>
            <p className="text-xs text-muted-foreground">{labels[state]}</p>
            {state === "skipped" && <OssSkippedThreads threads={binding?.skippedThreads} />}
          </div>
          <ProjectSyncControl
            environmentId={environmentId}
            projectId={project.id}
            title={project.title}
          />
        </div>
      ))}
      {!rows.length && checked && <p>{gt`No known conversation updates`}</p>}
      {unlinked > 0 && (
        <Button variant="outline" size="sm" disabled={!!progress} onClick={onCloud}>
          {gt`Unlinked cloud projects (${{ count: unlinked }})`}
        </Button>
      )}
      <p className="text-xs text-muted-foreground">{gt`Files and memories are checked before a transfer.`}</p>
    </div>
  );
}

type BatchRow = {
  id: ProjectId;
  title: string;
  status: "pending" | "running" | "done" | "error";
  message?: string | undefined;
  reason?: string | null | undefined;
  summary?: OssSyncSnapshot["projectPreview"];
};

type Batch = {
  rows: BatchRow[];
  running: boolean;
};

function BatchPanel({
  batch,
  onDone,
  onGoCloud,
}: {
  batch: Batch;
  onDone: () => void;
  onGoCloud?: (() => void) | undefined;
}) {
  const gt = useGT();
  const completed = batch.rows.filter(
    (row) => row.status === "done" || row.status === "error",
  ).length;
  return (
    <div className="space-y-3 text-sm">
      <div className="max-h-64 divide-y divide-border/50 overflow-y-auto overscroll-contain rounded-lg border border-border/60 bg-background/60">
        {batch.rows.map((row) => (
          <div key={row.id} className="space-y-1 px-3 py-2 wrap-anywhere">
            <p className="font-medium" dir="auto">
              {row.title}
            </p>
            {row.summary && (
              <>
                <p className="text-xs text-muted-foreground">
                  {gt`Threads ${{ threads: row.summary.threads }} · Files ${{ files: row.summary.files }}`}
                  {" · "}
                  {gt`Threads skipped ${{ skipped: row.summary.skipped }} · Conflicts ${{ conflicts: row.summary.conflicts }}`}
                </p>
                <OssSkippedThreads threads={row.summary.skippedThreads} />
                {row.summary.pendingFiles > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {gt`Pending files ${{ pending: row.summary.pendingFiles }}`}
                  </p>
                )}
                {row.summary.gitMismatch && (
                  <p role="alert" className="text-xs text-destructive">
                    {gt`Git branch, commit or local changes differ from the cloud copy. Review them with Git.`}
                  </p>
                )}
                {!!row.summary.conflictFiles?.length && (
                  <p className="text-xs text-muted-foreground wrap-anywhere">
                    {gt`Conflict copies: ${{ files: row.summary.conflictFiles.join(", ") }}`}
                  </p>
                )}
              </>
            )}
            {row.status === "error" ? (
              <div className="space-y-1">
                <p role="alert" className="text-xs text-destructive">
                  {row.message}
                </p>
                {row.reason === "remoteChanges" && onGoCloud && (
                  <Button size="xs" variant="outline" onClick={onGoCloud}>
                    {gt`Fetch cloud changes`}
                  </Button>
                )}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {row.message ??
                  (row.status === "running"
                    ? gt`Syncing…`
                    : row.status === "done"
                      ? gt`Done`
                      : gt`Pending`)}
              </p>
            )}
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {batch.running ? (
          <p role="status" className="me-auto text-xs text-muted-foreground">
            {gt`Syncing…`} {completed + 1} / {batch.rows.length}
          </p>
        ) : (
          <Button size="sm" variant="outline" onClick={onDone}>{gt`Done`}</Button>
        )}
      </div>
    </div>
  );
}

export function OssSyncProjects({
  projects,
  bindings,
  initialTab,
  ...props
}: ProjectProps & {
  projects: readonly EnvironmentProject[];
  bindings: readonly OssProjectBinding[];
  initialTab: "pending" | "local";
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { environmentId, run, onReset, pending } = props;
  const [cloudVersion, setCloudVersion] = useState(0);
  const [tab, setTab] = useState<"pending" | "local" | "cloud" | "history">(initialTab);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [checked, setChecked] = useState<ReadonlySet<ProjectId>>(
    () => new Set(bindings.map((binding) => binding.projectId)),
  );
  const [batch, setBatch] = useState<Batch | null>(null);
  const uploadBatch = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The shared confirmation dialog can outlive this settings page.
  useEffect(
    () => () => {
      uploadBatch.current++;
    },
    [],
  );
  const [cloud, setCloud] = useState<OssSyncSnapshot["cloudProjects"] | null>(null);
  const live = useOssSyncLive(environmentId);
  const backgroundSync = live.progress?.action === "sync";
  const fromCloud = cloud !== null;
  const busy = pending !== null || batch?.running === true || cloudBusy || backgroundSync;
  const byId = new Map(bindings.map((link) => [link.projectId, link]));
  const changed = new Set<ProjectId>();
  for (const thread of useQuietThreadShells()) {
    if (
      thread.environmentId !== environmentId ||
      thread.archivedAt ||
      thread.deletedAt ||
      thread.linkOrigin ||
      thread.delegatedFrom ||
      thread.workflowRun
    )
      continue;
    const link = byId.get(thread.projectId);
    if (
      link &&
      [thread.latestUserMessageAt, thread.latestRun?.completedAt].some(
        (at) => at && Date.parse(at) > Date.parse(link.lastSync),
      )
    )
      changed.add(thread.projectId);
  }
  const permissionTarget: OssProjectTarget = {
    projectId: projects[0]?.id ?? bindings[0]?.projectId ?? ProjectId.make("project-sync"),
    mode: "auto",
    direction: "upload",
  };
  const permitted = useAtomValue(
    ossSync.permissionAtom(environmentId, { type: "projectSync", target: permissionTarget }),
  );
  const optionFor = (item: EnvironmentProject): ProjectOption => {
    const binding = byId.get(item.id);
    const time = binding ? formatDateTimeTimestamp(binding.lastSync, timestampFormat) : undefined;
    return {
      id: item.id,
      title: item.title,
      detail: item.workspaceRoot,
      badge: !binding
        ? gt`Not synced`
        : changed.has(item.id)
          ? gt`New messages`
          : gt`Already linked`,
      meta: binding && time ? gt`Last synced ${{ time }}` : undefined,
      binding,
    };
  };
  const localOptions: ProjectOption[] = projects.map(optionFor);
  if (!fromCloud) {
    for (const binding of bindings) {
      if (!projects.some((item) => item.id === binding.projectId)) {
        const time = formatDateTimeTimestamp(binding.lastSync, timestampFormat);
        localOptions.push({
          id: binding.projectId,
          title: binding.title,
          detail: gt`Local project unavailable`,
          badge: gt`Already linked`,
          meta: time ? gt`Last synced ${{ time }}` : undefined,
          unavailable: true,
          binding,
        });
      }
    }
  }
  const selectedProjects = localOptions.filter(
    (option) => !option.unavailable && checked.has(option.id),
  );
  const actionLabel = gt`Upload selected projects (${{ count: selectedProjects.length }})`;

  async function changeSource(fetchCloud: boolean) {
    setTab(fetchCloud ? "cloud" : "local");
    onReset();
    setBatch(null);
    setCloudVersion((version) => version + 1);
    setCloud(fetchCloud ? undefined : null);
    if (fetchCloud) {
      setCloud((await run({ type: "projectList" }))?.cloudProjects);
    } else {
      setChecked(new Set(bindings.map((binding) => binding.projectId)));
    }
  }

  async function unlink(binding: OssProjectBinding) {
    if (
      await requestConfirmDialog(
        gt`Unlink this project on this device? Local files, cloud copies and individual thread links will remain.`,
        { variant: "destructive" },
      )
    ) {
      if (await run({ type: "projectUnlink", projectId: binding.projectId })) {
        setChecked((current) => {
          const next = new Set(current);
          next.delete(binding.projectId);
          return next;
        });
      }
    }
  }

  function updateBatchRow(id: ProjectId, patch: Partial<BatchRow>) {
    setBatch((current) =>
      current
        ? {
            ...current,
            rows: current.rows.map((row) => (row.id === id ? { ...row, ...patch } : row)),
          }
        : current,
    );
  }

  async function syncSelected() {
    if (!selectedProjects.length) return;
    const ticket = ++uploadBatch.current;
    onReset();
    setBatch({
      running: true,
      rows: selectedProjects.map((option) => ({
        id: option.id,
        title: option.title,
        status: "pending",
      })),
    });
    const remaining = new Set<ProjectId>();
    for (const option of selectedProjects) {
      updateBatchRow(option.id, { status: "running" });
      const binding = byId.get(option.id);
      const target: OssProjectTarget = {
        projectId: option.id,
        ...(binding ? { cloudId: binding.cloudId } : {}),
        mode: "auto",
        direction: "upload",
      };
      let error: string | undefined;
      let reason: string | null = null;
      const previewed = await run({ type: "projectPreview", target }, (message, itemReason) => {
        error = message;
        reason = itemReason ?? null;
      });
      if (ticket !== uploadBatch.current) return;
      const preview = previewed?.projectPreview;
      if (!preview) {
        if (!error) {
          setBatch(null);
          return;
        }
        remaining.add(option.id);
        updateBatchRow(option.id, { status: "error", message: error, reason });
        continue;
      }
      const confirmed = await confirmProjectSync(
        { ...target, mode: binding ? "auto" : preview.mode },
        option.title,
        preview,
        gt,
        run,
        (message) => {
          error = message;
        },
      );
      if (ticket !== uploadBatch.current) return;
      if (!confirmed) {
        remaining.add(option.id);
        updateBatchRow(
          option.id,
          error
            ? { status: "error", message: error }
            : { status: "done", message: gt`Skipped this project.` },
        );
        continue;
      }
      error = undefined;
      reason = null;
      const result = await run(
        {
          type: "projectSync",
          target: confirmed,
        },
        (message, itemReason) => {
          error = message;
          reason = itemReason ?? null;
        },
      );
      if (ticket !== uploadBatch.current) return;
      if (!result) {
        if (!error) {
          setBatch(null);
          return;
        }
        remaining.add(option.id);
        updateBatchRow(option.id, { status: "error", message: error, reason });
        continue;
      }
      updateBatchRow(option.id, {
        status: "done",
        message: syncMessage(result.result, gt) ?? gt`Done`,
        summary: result.projectPreview,
      });
    }
    setChecked(remaining);
    setBatch((current) => (current ? { ...current, running: false } : current));
  }

  return (
    <SettingsSection
      title={gt`Sync projects`}
      description={gt`Upload conversations, attachments, confirmed memories, and non-Git project files to the cloud. Fetch them from Cloud projects on the other computer.`}
    >
      <div className="space-y-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToggleGroup
            className="max-w-full flex-wrap"
            aria-label={gt`Sync projects`}
            value={[tab]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "cloud") void changeSource(true);
              else if (next === "local") void changeSource(false);
              else if (next === "pending" || next === "history") {
                onReset();
                setTab(next);
                setCloud(null);
                setBatch(null);
              }
            }}
          >
            <Toggle value="pending" disabled={busy}>{gt`Pending sync`}</Toggle>
            <Toggle value="local" disabled={busy}>
              {gt`Local projects`}
            </Toggle>
            <Toggle value="cloud" disabled={busy}>
              {gt`Cloud projects`}
            </Toggle>
            <Toggle value="history" disabled={busy}>{gt`Sync history`}</Toggle>
          </ToggleGroup>
          {fromCloud && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void changeSource(true)}
            >
              <RefreshIcon refreshing={pending === "projectList"} />
              {gt`Refresh`}
            </Button>
          )}
        </div>
        {tab === "pending" ? (
          <PendingSync
            environmentId={environmentId}
            projects={projects}
            onCloud={() => void changeSource(true)}
          />
        ) : tab === "history" ? (
          <div className="space-y-3 text-sm">
            <p className="text-xs text-muted-foreground">{gt`Last 20 transfers since the service started.`}</p>
            {!live.recentResults?.length && <p>{gt`No transfers yet.`}</p>}
            {live.recentResults?.map((item) => (
              <div
                key={item.projectId + item.finishedAt}
                className="space-y-1 border-b pb-3 wrap-anywhere"
              >
                <p className="font-medium">
                  {item.title} · {item.direction === "download" ? gt`Fetch from cloud` : gt`Upload`}
                </p>
                <p className="text-xs text-muted-foreground">
                  {formatDateTimeTimestamp(item.finishedAt, timestampFormat)}
                </p>
                {item.result === "failed" ? (
                  <p className="text-error">{syncFailure(item.reason, gt)}</p>
                ) : (
                  <p>
                    {item.skipped
                      ? gt`Skipped conversations` + " (" + item.skipped + ")"
                      : syncMessage(item.result, gt)}
                    <OssSkippedThreads threads={item.skippedThreads} />
                  </p>
                )}
              </div>
            ))}
          </div>
        ) : fromCloud ? (
          <OssSyncCloud
            key={cloudVersion}
            environmentId={environmentId}
            projects={projects}
            bindings={bindings}
            cloud={cloud}
            pending={pending}
            permitted={permitted}
            run={run}
            onReset={onReset}
            onBusyChange={setCloudBusy}
          />
        ) : batch ? (
          <BatchPanel
            batch={batch}
            onDone={() => setBatch(null)}
            onGoCloud={() => void changeSource(true)}
          />
        ) : (
          <>
            {localOptions.length ? (
              <LocalProjectPicker
                key="local"
                label={gt`Choose a project on this device`}
                options={localOptions}
                checked={checked}
                onChange={setChecked}
                onUnlink={(binding) => void unlink(binding)}
                renderDetails={(id) => {
                  const link = byId.get(id);
                  if (!link) return null;
                  return (
                    <div className="space-y-1 ps-7 text-xs text-muted-foreground">
                      {link.threads !== undefined && link.files !== undefined && (
                        <span>{gt`Threads ${{ threads: link.threads }} · Files ${{ files: link.files }}`}</span>
                      )}
                      <span>
                        {link.mode === "git"
                          ? gt`Git repository: conversations, memories and attachments only`
                          : gt`Non-Git project: also syncs eligible files`}
                      </span>
                      {link.sourceDevice && (
                        <span className="wrap-anywhere">
                          {gt`Source device: ${{ device: link.sourceDevice }}`}
                        </span>
                      )}
                      {link.git && (
                        <span className="wrap-anywhere">{gt`Git: ${{ git: link.git }}`}</span>
                      )}
                      {link.lastError && (
                        <p role="alert" className="text-destructive">
                          {gt`Last sync failed.`} {syncFailure(link.lastError, gt)}
                        </p>
                      )}
                      {!!(link.skipped || link.conflicts) && (
                        <p>{gt`Threads skipped ${{ skipped: link.skipped ?? 0 }} · Conflicts ${{ conflicts: link.conflicts ?? 0 }}`}</p>
                      )}
                      <OssSkippedThreads threads={link.skippedThreads} />
                    </div>
                  );
                }}
                disabled={busy}
              />
            ) : (
              <p className="text-sm text-muted-foreground">{gt`Add an unlinked local project first.`}</p>
            )}
            <div className="space-y-1 text-xs text-muted-foreground">
              <p>{gt`Git repositories sync conversations, memories and attachments only. Other projects also sync eligible files.`}</p>
              <p>{gt`Non-Git project files skip links and common credential files such as .env and SSH keys.`}</p>
              <p>{gt`OSS can see project, folder and file names. Other contents are encrypted; chat attachments are uploaded without encryption.`}</p>
            </div>
            {!permitted && (
              <p
                role="alert"
                className="text-xs text-destructive"
              >{gt`Project sync requires permission to read and write files on this machine.`}</p>
            )}
            <div className="sticky bottom-0 flex flex-wrap justify-end gap-2 bg-background py-2">
              <Button
                size="sm"
                disabled={!permitted || busy || !selectedProjects.length}
                onClick={() => void syncSelected()}
              >
                {actionLabel}
              </Button>
            </div>
          </>
        )}
      </div>
    </SettingsSection>
  );
}
