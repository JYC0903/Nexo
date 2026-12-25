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
import { useEffect, useRef, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useClientSettings } from "~/hooks/useSettings";
import { useQuietThreadShells } from "~/state/entities";
import { ossSync, useOssSyncLive } from "~/state/ossSync";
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
  ...props
}: ProjectProps & {
  projects: readonly EnvironmentProject[];
  bindings: readonly OssProjectBinding[];
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { environmentId, run, onReset, pending } = props;
  const [cloudVersion, setCloudVersion] = useState(0);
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
      );
      if (ticket !== uploadBatch.current) return;
      if (!confirmed) {
        remaining.add(option.id);
        updateBatchRow(option.id, { status: "done", message: gt`Skipped this project.` });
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
            aria-label={gt`Sync projects`}
            value={[fromCloud ? "cloud" : "local"]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "cloud" && !fromCloud) void changeSource(true);
              else if (next === "local" && fromCloud) void changeSource(false);
            }}
          >
            <Toggle value="local" disabled={busy}>
              {gt`Local projects`}
            </Toggle>
            <Toggle value="cloud" disabled={busy}>
              {gt`Cloud projects`}
            </Toggle>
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
        {fromCloud ? (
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
