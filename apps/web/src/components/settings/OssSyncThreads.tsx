import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  OssSyncInput,
  OssSyncSnapshot,
  OssSyncTarget,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useClientSettings } from "~/hooks/useSettings";
import { formatBytes } from "~/lib/formatBytes";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { ossSync } from "~/state/ossSync";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "~/state/olderSettledShelf";
import { formatDateTimeTimestamp } from "~/timestampFormat";

import { Button } from "../ui/button";
import { Command, CommandInput, CommandItem, CommandList } from "../ui/command";
import { PickerRowContent } from "../ui/picker-row-content";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { syncFailure, type RunOssSync } from "./OssSync.logic";
import { OssSyncLocal } from "./OssSyncLocal";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const PATH_EXAMPLE = "reports\noutput/report.pdf";

type SyncProps = {
  pending: OssSyncInput["type"] | null;
  run: RunOssSync;
};

type Selection = {
  title: string;
  target: OssSyncTarget;
};

type ThreadsProps = SyncProps &
  Pick<OssSyncSnapshot, "bindings" | "cloud"> & {
    environmentId: EnvironmentId;
    onReset: () => void;
  };

export function OssSyncThreads({
  environmentId,
  bindings,
  cloud,
  run,
  onReset,
  pending,
}: ThreadsProps) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId && !project.isScratch && !project.archivedAt,
  );
  const threads = useQuietThreadShells().filter((thread) => thread.environmentId === environmentId);
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [fromCloud, setFromCloud] = useState(false);
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<Selection | null>(null);
  const project = projects.find((item) => item.id === projectId);
  const busy = pending !== null;
  const [checked, setChecked] = useState<ReadonlySet<ThreadId>>(new Set());
  // A project selection must include older settled conversations, not only the sidebar's first page.
  const shelf = useOlderSettledShelf({
    scopes: [{ environmentId, projectIds: null }],
    expanded: true,
    visibleCount: Number.POSITIVE_INFINITY,
  });
  useOlderSettledShelfGrowth(shelf, threads);
  const loadingHistory = shelf.environments.get(environmentId)?.pages.frontier != null;

  async function unlink(syncId: string) {
    if (
      await requestConfirmDialog(
        gt`Stop syncing this thread on this device? Both local and cloud copies will remain.`,
        { variant: "destructive" },
      )
    ) {
      await run({ type: "unlink", syncId });
    }
  }

  function select(next: Selection | null) {
    onReset();
    setSelection(next);
  }

  if (selection) {
    const selectedProject = projects.find((entry) => entry.id === selection.target.projectId);
    return (
      <Transfer
        environmentId={environmentId}
        selection={selection}
        root={selectedProject?.workspaceRoot}
        run={run}
        pending={pending}
        onCancel={() => select(null)}
        onDone={() => {
          setSelection(null);
          if (selection.target.threadId && !selection.target.syncId) setChecked(new Set());
        }}
      />
    );
  }

  const matches = (title: string) => title.toLowerCase().includes(query.trim().toLowerCase());
  const linkedThreads = new Set(bindings.map((item) => item.threadId));
  const linkedCloud = new Set(bindings.map((item) => item.syncId));
  const options = (cloud ?? []).filter(
    (item) => !linkedCloud.has(item.syncId) && matches(item.title),
  );
  return (
    <>
      <SettingsSection
        title={gt`Sync threads`}
        description={
          fromCloud
            ? gt`Choose a local project for the cloud thread.`
            : gt`Select a project to include all its available threads, or pick individual threads. Code stays in Git.`
        }
      >
        {projects.length ? (
          <div className="space-y-3 p-4">
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant={fromCloud ? "outline" : "secondary"}
                aria-pressed={!fromCloud}
                disabled={busy}
                onClick={() => {
                  setFromCloud(false);
                  setQuery("");
                  onReset();
                }}
              >{gt`Local threads`}</Button>
              <Button
                size="sm"
                variant={fromCloud ? "secondary" : "outline"}
                aria-pressed={fromCloud}
                disabled={busy}
                onClick={() => {
                  setFromCloud(true);
                  setQuery("");
                  void run({ type: "list" });
                }}
              >
                {pending === "list"
                  ? gt`Loading…`
                  : fromCloud
                    ? gt`Refresh cloud threads`
                    : gt`Cloud threads`}
              </Button>
            </div>

            {fromCloud ? (
              <>
                <Select<ProjectId>
                  value={project?.id ?? null}
                  disabled={busy}
                  onValueChange={(next) => {
                    setProjectId(next);
                    setQuery("");
                    onReset();
                  }}
                >
                  <SelectTrigger aria-label={gt`Local project`} className="w-full">
                    <SelectValue placeholder={gt`Choose a local project`}>
                      {project?.title}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {projects.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        <span className="block truncate">
                          {item.title} · {item.workspaceRoot}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {project ? (
                  <>
                    <p className="text-xs wrap-anywhere text-muted-foreground" dir="auto">
                      {project.workspaceRoot}
                    </p>
                    {cloud !== null && (
                      <Command
                        mode="none"
                        value={query}
                        onValueChange={setQuery}
                        aria-label={gt`Choose a thread`}
                      >
                        <CommandInput placeholder={gt`Search threads`} disabled={busy} />
                        <CommandList className="max-h-60 overflow-y-auto">
                          {options.length === 0 ? (
                            <p role="status" className="p-3 text-sm text-muted-foreground">
                              {gt`No matching unlinked threads.`}
                            </p>
                          ) : (
                            options.map((item) => {
                              const title = item.title || gt`Untitled thread`;
                              const id = item.syncId;
                              const updated = formatDateTimeTimestamp(
                                item.updatedAt,
                                timestampFormat,
                              );
                              const counts = gt`Messages ${{ messages: item.messages }} · Files ${{ files: item.files }}`;
                              return (
                                <CommandItem
                                  key={id}
                                  value={id}
                                  disabled={busy}
                                  onClick={() =>
                                    select({
                                      title,
                                      target: {
                                        projectId: project.id,
                                        syncId: item.syncId,
                                        memory: false,
                                        directories: [],
                                        auto: false,
                                      },
                                    })
                                  }
                                >
                                  <PickerRowContent
                                    title={
                                      <span dir="auto" className="truncate">
                                        {title}
                                      </span>
                                    }
                                    description={[updated, counts].filter(Boolean).join(" · ")}
                                  />
                                </CommandItem>
                              );
                            })
                          )}
                        </CommandList>
                      </Command>
                    )}
                  </>
                ) : null}
              </>
            ) : (
              <OssSyncLocal
                projects={projects}
                threads={threads}
                linked={linkedThreads}
                checked={checked}
                onCheck={setChecked}
                onOptions={(title, target) => select({ title, target })}
                run={run}
                pending={pending}
                loading={loadingHistory}
                retry={shelf.failed ? shelf.retry : null}
                onReset={onReset}
              />
            )}
          </div>
        ) : (
          <p className="p-4 text-sm text-muted-foreground">{gt`Add a local project first.`}</p>
        )}
      </SettingsSection>
      <SettingsSection
        title={gt`Linked threads`}
        headerAction={
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void run({ type: "status" })}
          >
            {pending === "status" ? gt`Refreshing…` : gt`Refresh`}
          </Button>
        }
      >
        {bindings.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">{gt`No threads linked on this device.`}</p>
        ) : (
          bindings.map((binding) => {
            const title =
              threads.find((thread) => thread.id === binding.threadId)?.title ||
              cloud?.find((item) => item.syncId === binding.syncId)?.title ||
              binding.threadId;
            const projectTitle = projects.find((item) => item.id === binding.projectId)?.title;
            const time = formatDateTimeTimestamp(binding.lastSync, timestampFormat);
            return (
              <div
                key={binding.syncId}
                className="flex flex-wrap items-center justify-between gap-3 p-4"
              >
                <div className="min-w-0 flex-1 basis-52 space-y-1 wrap-anywhere">
                  <p className="text-sm font-medium" dir="auto">
                    {title}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {[
                      projectTitle,
                      binding.auto ? gt`Automatic` : gt`Manual`,
                      time ? gt`Last synced ${{ time }}` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  {binding.lastError ? (
                    <p className="text-xs text-destructive">{syncFailure(binding.lastError, gt)}</p>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => select({ title, target: binding })}
                  >{gt`Sync options`}</Button>
                  <Button
                    size="sm"
                    variant="destructive-outline"
                    disabled={busy}
                    onClick={() => void unlink(binding.syncId)}
                  >{gt`Unlink`}</Button>
                </div>
              </div>
            );
          })
        )}
      </SettingsSection>
    </>
  );
}

function Transfer({
  environmentId,
  selection,
  root,
  pending,
  run,
  onCancel,
  onDone,
}: SyncProps & {
  environmentId: EnvironmentId;
  selection: Selection;
  root: string | undefined;
  onCancel: () => void;
  onDone: () => void;
}) {
  const gt = useGT();
  const { target, title } = selection;
  const [paths, setPaths] = useState(target.directories.join("\n"));
  const [memory, setMemory] = useState(target.memory);
  const [auto, setAuto] = useState(target.auto);
  const [preview, setPreview] = useState<OssSyncSnapshot["preview"]>(null);
  const directories = paths
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const tooMany = directories.length > 16 || directories.some((path) => path.length > 512);
  const busy = pending !== null;
  const action = !target.syncId
    ? gt`Upload thread`
    : !target.threadId
      ? gt`Import thread`
      : gt`Sync now`;

  const scope = {
    projectId: target.projectId,
    ...(target.threadId ? { threadId: target.threadId } : {}),
    ...(target.syncId ? { syncId: target.syncId } : {}),
    memory,
    directories,
    auto,
  };
  const permitted = useAtomValue(
    ossSync.permissionAtom(environmentId, tooMany ? undefined : { type: "sync", target: scope }),
  );

  async function transfer() {
    const type = preview ? "sync" : "preview";
    const result = await run({ type, target: scope });
    if (type === "sync" && result) onDone();
    else setPreview(result?.preview ?? null);
  }

  return (
    <SettingsSection
      title={gt`Sync options`}
      description={gt`Only select data you can share. Sensitive information may go undetected. Code and running tasks do not sync.`}
    >
      <div className="space-y-1 p-4 wrap-anywhere">
        <p className="text-sm font-medium" dir="auto">
          {title}
        </p>
        <p className="text-xs text-muted-foreground" dir="auto">
          {root ?? gt`Local project unavailable`}
        </p>
      </div>
      <SettingsRow
        title={gt`Include confirmed project and thread memories`}
        control={
          <Switch
            checked={memory}
            disabled={busy}
            aria-label={gt`Include confirmed project and thread memories`}
            onCheckedChange={(checked) => {
              setMemory(checked);
              setPreview(null);
            }}
          />
        }
      />
      <div className="space-y-2 p-4">
        <label className="grid gap-1.5 text-sm">
          {gt`Files and folders (optional)`}
          <Textarea
            rows={3}
            value={paths}
            disabled={busy}
            dir="ltr"
            spellCheck={false}
            placeholder={PATH_EXAMPLE}
            onChange={(event) => {
              setPaths(event.target.value);
              setPreview(null);
            }}
          />
        </label>
        <p className="text-xs text-muted-foreground">{gt`Enter up to 16 project-relative paths, one per line. Leave blank to exclude files.`}</p>
        {!permitted && (
          <p
            role="alert"
            className="text-xs text-destructive"
          >{gt`File sync requires permission to read and write files on this machine. Clear the paths to sync without files.`}</p>
        )}
        {tooMany && (
          <p
            role="alert"
            className="text-xs text-destructive"
          >{gt`Use at most 16 paths with up to 512 characters each.`}</p>
        )}
      </div>
      <SettingsRow
        title={gt`Automatic sync`}
        description={gt`Check every two minutes while the local service is running. Changes take effect after sync.`}
        control={
          <Switch
            checked={auto}
            disabled={busy}
            aria-label={gt`Automatic sync`}
            onCheckedChange={(checked) => {
              setAuto(checked);
              setPreview(null);
            }}
          />
        }
      />
      <div className="space-y-3 p-4">
        {preview && (
          <div role="status" className="space-y-2">
            <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
              {[
                [gt`Messages`, preview.messages],
                [gt`Memories`, preview.memories],
                [gt`Files`, preview.files],
                [gt`Size`, formatBytes(preview.bytes)],
              ].map(([label, count]) => (
                <div key={label}>
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="font-medium">{count}</dd>
                </div>
              ))}
            </dl>
            {preview.gitMismatch && (
              <p className="text-sm text-destructive">{gt`Git revisions differ. Check the local checkout before continuing. Sync will not update your code.`}</p>
            )}
          </div>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>{gt`Cancel`}</Button>
          <Button
            size="sm"
            disabled={busy || tooMany || !root || !permitted}
            onClick={() => void transfer()}
          >
            {pending === "preview"
              ? gt`Preparing preview…`
              : pending === "sync"
                ? gt`Syncing…`
                : preview
                  ? action
                  : gt`Preview sync`}
          </Button>
        </div>
      </div>
    </SettingsSection>
  );
}
