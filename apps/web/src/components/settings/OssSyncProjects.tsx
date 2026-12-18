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
import { CheckIcon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { ossSync } from "~/state/ossSync";
import { formatDateTimeTimestamp } from "~/timestampFormat";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { MiddleTruncate } from "../ui/middle-truncate";
import { RefreshIcon } from "../ui/refresh-icon";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import type { RunOssSync } from "./OssSync.logic";
import { syncMessage } from "./OssSync.logic";
import { SettingsSection } from "./settingsLayout";

type ProjectProps = {
  environmentId: EnvironmentId;
  pending: OssSyncInput["type"] | null;
  run: RunOssSync;
  onReset: () => void;
};

type ProjectOption = {
  id: ProjectId;
  title: string;
  detail: string;
  badge?: string | undefined;
  meta?: string | undefined;
  unavailable?: boolean | undefined;
  binding?: OssProjectBinding | undefined;
};

type BatchRow = {
  id: ProjectId;
  title: string;
  status: "pending" | "running" | "done" | "error";
  message?: string | undefined;
};

type Batch = {
  rows: BatchRow[];
  running: boolean;
};

function filterOptions<T extends { title: string; detail: string }>(
  options: readonly T[],
  query: string,
) {
  const needle = query.trim().toLowerCase();
  return needle
    ? options.filter(
        (item) =>
          item.title.toLowerCase().includes(needle) || item.detail.toLowerCase().includes(needle),
      )
    : options;
}

function RadioProjectPicker<Id extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string;
  options: readonly {
    id: Id;
    title: string;
    detail: string;
    badge?: string | undefined;
    disabled?: boolean | undefined;
  }[];
  value: Id | null;
  onChange: (value: Id) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const visible = filterOptions(options, query);

  return (
    <div className="space-y-2">
      {options.length > 3 && (
        <Input
          type="search"
          size="sm"
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={query}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      <div
        role="radiogroup"
        aria-label={label}
        className="max-h-64 divide-y divide-border/50 overflow-y-auto overscroll-contain rounded-lg border border-border/60 bg-background/60"
      >
        {visible.length ? (
          visible.map((option) => {
            const selected = option.id === value;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled || option.disabled}
                className={cn(
                  "flex w-full items-start gap-3 px-3 py-2 text-start outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64",
                  selected && "bg-primary/5",
                )}
                onClick={() => onChange(option.id)}
              >
                <span
                  aria-hidden
                  className={cn(
                    "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                    selected ? "border-primary bg-primary text-primary-foreground" : "border-input",
                  )}
                >
                  {selected && <CheckIcon className="size-3" strokeWidth={3} />}
                </span>
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium" dir="auto">
                      {option.title}
                    </span>
                    {option.badge && (
                      <Badge variant="outline" size="sm">
                        {option.badge}
                      </Badge>
                    )}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    <MiddleTruncate value={option.detail} className="max-w-full" />
                  </span>
                </span>
              </button>
            );
          })
        ) : (
          <p className="px-3 py-3 text-sm text-muted-foreground">{gt`No matching projects.`}</p>
        )}
      </div>
    </div>
  );
}

function LocalProjectPicker({
  label,
  options,
  checked,
  onChange,
  onUnlink,
  disabled,
}: {
  label: string;
  options: readonly ProjectOption[];
  checked: ReadonlySet<ProjectId>;
  onChange: (value: ReadonlySet<ProjectId>) => void;
  onUnlink: (binding: OssProjectBinding) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const visible = filterOptions(options, query);
  const selectable = visible.filter((option) => !option.unavailable);
  const selectedVisible = selectable.filter((option) => checked.has(option.id)).length;
  const allSelected = selectable.length > 0 && selectedVisible === selectable.length;

  function toggleVisible() {
    const next = new Set(checked);
    for (const option of selectable) {
      if (allSelected) next.delete(option.id);
      else next.add(option.id);
    }
    onChange(next);
  }

  function toggleOne(id: ProjectId) {
    const next = new Set(checked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  }

  return (
    <div className="space-y-2">
      {options.length > 3 && (
        <Input
          type="search"
          size="sm"
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={query}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox
            aria-label={gt`Select all`}
            checked={allSelected}
            indeterminate={selectedVisible > 0 && !allSelected}
            disabled={disabled || !selectable.length}
            onCheckedChange={() => toggleVisible()}
          />
          {gt`Select all`}
        </label>
        {checked.size > 0 && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>
              {gt`Selected`} {checked.size}
            </span>
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={() => onChange(new Set())}
            >{gt`Select none`}</Button>
          </div>
        )}
      </div>
      <div
        role="group"
        aria-label={label}
        className="max-h-64 divide-y divide-border/50 overflow-y-auto overscroll-contain rounded-lg border border-border/60 bg-background/60"
      >
        {visible.length ? (
          visible.map((option) => {
            const selected = !option.unavailable && checked.has(option.id);
            return (
              <div
                key={option.id}
                className={cn("flex items-start gap-2 px-3 py-2", selected && "bg-primary/5")}
              >
                <label
                  className={cn(
                    "flex min-w-0 flex-1 items-start gap-3",
                    option.unavailable ? "cursor-default" : "cursor-pointer",
                  )}
                >
                  <Checkbox
                    aria-label={option.title}
                    className="mt-0.5"
                    checked={selected}
                    disabled={disabled || option.unavailable}
                    onCheckedChange={() => toggleOne(option.id)}
                  />
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-sm font-medium" dir="auto">
                        {option.title}
                      </span>
                      {option.badge && (
                        <Badge variant="outline" size="sm">
                          {option.badge}
                        </Badge>
                      )}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      <MiddleTruncate value={option.detail} className="max-w-full" />
                    </span>
                    {option.meta && (
                      <span className="block text-xs text-muted-foreground">{option.meta}</span>
                    )}
                  </span>
                </label>
                {option.binding && (
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={disabled}
                    onClick={() => onUnlink(option.binding!)}
                  >{gt`Unlink project`}</Button>
                )}
              </div>
            );
          })
        ) : (
          <p className="px-3 py-3 text-sm text-muted-foreground">{gt`No matching projects.`}</p>
        )}
      </div>
    </div>
  );
}

function BatchPanel({ batch, onDone }: { batch: Batch; onDone: () => void }) {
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
            {row.status === "error" ? (
              <p role="alert" className="text-xs text-destructive">
                {row.message}
              </p>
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

function CloudDownload({
  pending,
  run,
  remote,
  project,
  permitted,
  onDone,
}: {
  pending: OssSyncInput["type"] | null;
  run: RunOssSync;
  remote: { cloudId: string; title: string; mode: "git" | "full" };
  project: EnvironmentProject;
  permitted: boolean;
  onDone: () => void;
}) {
  const gt = useGT();
  const busy = pending !== null;
  const target: OssProjectTarget = {
    projectId: project.id,
    cloudId: remote.cloudId as OssProjectBinding["cloudId"],
    mode: "auto",
  };

  async function download() {
    const previewed = await run({ type: "projectPreview", target });
    const preview = previewed?.projectPreview;
    if (!preview) return;
    const result = await run({
      type: "projectSync",
      target: { ...target, mode: "auto", previewId: preview.previewId },
    });
    if (result) onDone();
  }

  return (
    <div className="flex justify-end">
      <Button
        size="sm"
        disabled={!permitted || busy || !project.workspaceRoot}
        onClick={() => void download()}
      >
        {pending === "projectPreview" || pending === "projectSync"
          ? gt`Syncing…`
          : gt`Download and link`}
      </Button>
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
  const [cloudId, setCloudId] = useState<string | null>(null);
  const [destinationId, setDestinationId] = useState<ProjectId | null>(null);
  const [checked, setChecked] = useState<ReadonlySet<ProjectId>>(new Set());
  const [batch, setBatch] = useState<Batch | null>(null);
  const [cloud, setCloud] = useState<OssSyncSnapshot["cloudProjects"] | null>(null);
  const fromCloud = cloud !== null;
  const busy = pending !== null || batch?.running === true;
  const available = (cloud ?? []).filter(
    (item) => !bindings.some((link) => link.cloudId === item.cloudId),
  );
  const remote = available.find((item) => item.cloudId === cloudId);
  const byId = new Map(bindings.map((link) => [link.projectId, link]));
  const permissionTarget: OssProjectTarget = {
    projectId: projects[0]?.id ?? bindings[0]?.projectId ?? ProjectId.make("project-sync"),
    mode: "auto",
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
      badge: binding ? gt`Already linked` : undefined,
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
  const destinationOptions = projects
    .filter((item) => !byId.has(item.id))
    .map((item) => ({ id: item.id, title: item.title, detail: item.workspaceRoot }));
  const destination = projects.find((item) => item.id === destinationId);
  const selectedProjects = localOptions.filter(
    (option) => !option.unavailable && checked.has(option.id),
  );
  const actionLabel =
    selectedProjects.some((option) => option.binding) || selectedProjects.length === 0
      ? gt`Sync selected projects (${{ count: selectedProjects.length }})`
      : gt`Upload selected projects (${{ count: selectedProjects.length }})`;

  async function changeSource(fetchCloud: boolean) {
    onReset();
    setBatch(null);
    setCloudId(null);
    setDestinationId(null);
    setCloud(fetchCloud ? undefined : null);
    if (fetchCloud) setCloud((await run({ type: "projectList" }))?.cloudProjects);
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
        if (destinationId === binding.projectId) setDestinationId(null);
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
    onReset();
    setBatch({
      running: true,
      rows: selectedProjects.map((option) => ({
        id: option.id,
        title: option.title,
        status: "pending",
      })),
    });
    const failed = new Set<ProjectId>();
    for (const option of selectedProjects) {
      updateBatchRow(option.id, { status: "running" });
      const binding = byId.get(option.id);
      const target: OssProjectTarget = {
        projectId: option.id,
        ...(binding ? { cloudId: binding.cloudId } : {}),
        mode: "auto",
      };
      let error: string | undefined;
      const previewed = await run({ type: "projectPreview", target }, (message) => {
        error = message;
      });
      const preview = previewed?.projectPreview;
      if (!preview) {
        if (!error) {
          setBatch(null);
          return;
        }
        failed.add(option.id);
        updateBatchRow(option.id, { status: "error", message: error });
        continue;
      }
      error = undefined;
      const result = await run(
        {
          type: "projectSync",
          target: {
            ...target,
            mode: binding ? "auto" : preview.mode,
            previewId: preview.previewId,
          },
        },
        (message) => {
          error = message;
        },
      );
      if (!result) {
        if (!error) {
          setBatch(null);
          return;
        }
        failed.add(option.id);
        updateBatchRow(option.id, { status: "error", message: error });
        continue;
      }
      updateBatchRow(option.id, {
        status: "done",
        message: syncMessage(result.result, gt) ?? gt`Done`,
      });
    }
    setChecked(new Set(failed));
    setBatch((current) => (current ? { ...current, running: false } : current));
  }

  function finishCloudDownload() {
    const id = destinationId;
    setCloud(null);
    setCloudId(null);
    setDestinationId(null);
    if (id) setChecked(new Set([id]));
  }

  return (
    <SettingsSection
      title={gt`Sync projects`}
      description={gt`Sync available threads, confirmed project memories and files together. Each nested project syncs separately.`}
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
          <>
            {!cloud && pending === "projectList" && (
              <p role="status" className="text-sm text-muted-foreground">{gt`Loading…`}</p>
            )}
            {cloud &&
              (cloud.length ? (
                <RadioProjectPicker
                  key="cloud"
                  label={gt`Choose a cloud project`}
                  options={cloud.map((item) => {
                    const linked = bindings.some((link) => link.cloudId === item.cloudId);
                    return {
                      id: item.cloudId,
                      title: item.title + " · " + item.cloudId.slice(0, 8),
                      detail: gt`Threads ${{ threads: item.threads }} · Files ${{ files: item.files }}`,
                      badge: linked ? gt`Already linked` : undefined,
                      disabled: linked,
                    };
                  })}
                  value={cloudId}
                  disabled={busy}
                  onChange={(next) => {
                    onReset();
                    setCloudId(next);
                    setDestinationId(null);
                  }}
                />
              ) : (
                <p
                  role="status"
                  className="text-sm text-muted-foreground"
                >{gt`No unlinked cloud projects.`}</p>
              ))}
            {remote && (
              <p className="text-xs text-muted-foreground">
                {remote.mode === "git"
                  ? gt`Pull the Git repository first, then select its local project. The first sync only downloads. Later syncs work in both directions.`
                  : gt`Select the matching local project. The first sync only downloads. Later syncs work in both directions.`}
              </p>
            )}
            {remote &&
              (destinationOptions.length ? (
                <RadioProjectPicker
                  key={`destination-${cloudId ?? ""}`}
                  label={gt`Choose a destination project`}
                  options={destinationOptions}
                  value={destinationId}
                  disabled={busy}
                  onChange={(next) => {
                    onReset();
                    setDestinationId(next);
                  }}
                />
              ) : (
                <p className="text-sm text-muted-foreground">{gt`Add an unlinked local project first.`}</p>
              ))}
            {remote && destination && (
              <div className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-3">
                <div className="min-w-0 space-y-1">
                  <p className="text-sm font-medium wrap-anywhere" dir="auto">
                    {destination.title}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    <MiddleTruncate value={destination.workspaceRoot} />
                  </p>
                </div>
                <div className="space-y-1 text-xs text-muted-foreground">
                  {remote.mode === "git" && (
                    <p>{gt`Ignored files may still sync. Dependencies and build caches are excluded.`}</p>
                  )}
                  <p>{gt`All modes skip Git-tracked files (even with local edits), links and common credential files such as .env and SSH keys.`}</p>
                  <p>{gt`OSS can see project, folder and file names. Contents are encrypted.`}</p>
                </div>
                {!permitted && (
                  <p
                    role="alert"
                    className="text-xs text-destructive"
                  >{gt`Project sync requires permission to read and write files on this machine.`}</p>
                )}
                <CloudDownload
                  key={JSON.stringify([
                    destination.id,
                    destination.workspaceRoot,
                    remote.cloudId,
                    remote.mode,
                  ])}
                  pending={pending}
                  run={run}
                  remote={remote}
                  project={destination}
                  permitted={permitted}
                  onDone={finishCloudDownload}
                />
              </div>
            )}
          </>
        ) : batch ? (
          <BatchPanel batch={batch} onDone={() => setBatch(null)} />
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
                disabled={busy}
              />
            ) : (
              <p className="text-sm text-muted-foreground">{gt`Add an unlinked local project first.`}</p>
            )}
            <div className="space-y-1 text-xs text-muted-foreground">
              <p>{gt`Git repositories sync untracked files. Other projects sync all eligible files.`}</p>
              <p>{gt`All modes skip Git-tracked files (even with local edits), links and common credential files such as .env and SSH keys.`}</p>
              <p>{gt`OSS can see project, folder and file names. Contents are encrypted.`}</p>
            </div>
            {!permitted && (
              <p
                role="alert"
                className="text-xs text-destructive"
              >{gt`Project sync requires permission to read and write files on this machine.`}</p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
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
