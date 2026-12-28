import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  ensureBrowseDirectoryPath,
  isWindowsPlatform,
  normalizeProjectPathForComparison,
  resolveProjectPathForDispatch,
} from "@t3tools/client-runtime/state/projects";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OssProjectBinding,
  type OssProjectTarget,
  type OssSyncInput,
  type OssSyncSnapshot,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { isNetworkPath, isPosixAbsolutePath } from "@t3tools/shared/path";
import { useGT } from "gt-react";
import { OssSkippedThreads } from "./OssSkippedThreads";
import { useEffect, useRef, useState } from "react";

import { newProjectId } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";
import { useOssSyncLive } from "~/state/ossSync";
import { useAtomCommand } from "~/state/use-atom-command";
import { getEnvironmentBrowsePlatform } from "../CommandPalette.logic";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { confirmProjectSync, syncMessage, type RunOssSync } from "./OssSync.logic";
import { OssSyncFolder } from "./OssSyncFolder";
import { LocalProjectPicker } from "./OssSyncProjectPicker";

type CloudProject = NonNullable<OssSyncSnapshot["cloudProjects"]>[number];
type Destination = { projectId: ProjectId } | { folder?: string };
type Outcome = {
  skippedThreads?: OssProjectBinding["skippedThreads"];
  error?: boolean;
  message: string;
  threadId?: ThreadId;
};

const titleKey = (title: string) => title.trim().normalize("NFC").toLowerCase();
const labelFor = (item: CloudProject) => item.title + " · " + item.cloudId.slice(0, 8);

function uniqueTitles<T extends { title: string }>(items: readonly T[]) {
  const titles = new Map<string, T | null>();
  for (const item of items) {
    const key = titleKey(item.title);
    titles.set(key, titles.has(key) ? null : item);
  }
  return titles;
}

// Never let a cloud title supply path separators, a drive or a Windows device name.
function childFolder(item: CloudProject, duplicate: boolean) {
  const name = item.title.trim().normalize("NFC");
  const suffix = item.cloudId.slice(0, 8);
  if (
    !name ||
    name.length > 72 ||
    /^[.~]|[. ]$|[\p{Cc}\p{Cf}<>:"|?*\\/]|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(name)
  )
    return "project-" + suffix;
  return duplicate ? name + "-" + suffix : name;
}

function destinationPath(input: string, platform: string) {
  const value = input.trim();
  if (isNetworkPath(value) || /[\p{Cc}\p{Cf}]/u.test(value)) return "";
  const path = resolveProjectPathForDispatch(value, null, platform);
  if (path.startsWith("~/") && path.length > 2) return path;
  if (isWindowsPlatform(platform)) return /^[a-z]:[\\/].+/i.test(path) ? path : "";
  return isPosixAbsolutePath(path) && path !== "/" ? path : "";
}

export function OssSyncCloud({
  environmentId,
  projects,
  bindings,
  cloud,
  pending,
  permitted,
  run,
  onReset,
  onBusyChange,
}: {
  environmentId: EnvironmentId;
  projects: readonly EnvironmentProject[];
  bindings: readonly OssProjectBinding[];
  cloud: OssSyncSnapshot["cloudProjects"];
  pending: OssSyncInput["type"] | null;
  permitted: boolean;
  run: RunOssSync;
  onReset: () => void;
  onBusyChange: (value: boolean) => void;
}) {
  const gt = useGT();
  const platform = getEnvironmentBrowsePlatform(
    useServerConfigs().get(environmentId)?.environment.platform.os,
  );
  const canCreate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const create = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const [choices, setChoices] = useState<ReadonlyMap<string, Destination>>(new Map());
  const [synced, setSynced] = useState<ReadonlySet<string>>(new Set());
  const [parent, setParent] = useState("");
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(new Map());
  const [current, setCurrent] = useState<string | null>(null);
  const batch = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Do not start another RPC after leaving the settings page during project creation.
  useEffect(
    () => () => {
      batch.current++;
    },
    [],
  );
  const live = useOssSyncLive(environmentId);
  const busy = pending !== null || current !== null || live.progress?.action === "sync";

  const links = new Map(bindings.map((link) => [link.cloudId, link.projectId]));
  const local = new Map(projects.map((project) => [project.id, project]));
  const available = projects.filter(
    (project) => !bindings.some((link) => link.projectId === project.id),
  );
  const byTitle = uniqueTitles(available);
  const byCloudTitle = uniqueTitles(cloud ?? []);
  const rows = (cloud ?? []).map((item) => {
    const key = titleKey(item.title);
    const duplicate = !byCloudTitle.get(key);
    const sameName = byTitle.get(key);
    const linkedId = links.get(item.cloudId);
    const linked = linkedId !== undefined;
    const suggested = duplicate ? undefined : sameName?.id;
    const choice = choices.get(item.cloudId);
    const projectId = linkedId ?? (choice && "projectId" in choice ? choice.projectId : undefined);
    const project = projectId && local.get(projectId);
    const fallback =
      item.mode === "full" && parent.trim()
        ? ensureBrowseDirectoryPath(parent) + childFolder(item, duplicate)
        : "";
    const folder = choice && "folder" in choice ? (choice.folder ?? fallback) : fallback;
    const path = project?.workspaceRoot ?? destinationPath(folder, platform);
    const unavailable = linked && !project;
    return { item, linked, suggested, projectId, project, folder, path, unavailable };
  });
  const selected = rows.filter(
    ({ item, unavailable }) => !unavailable && choices.has(item.cloudId),
  );
  const newLinks = selected.filter(({ linked }) => !linked);
  const checked = new Set(selected.map(({ item }) => item.cloudId));
  const pathKey = (path: string) =>
    normalizeProjectPathForComparison(path).normalize("NFC").toLowerCase();
  const paths = selected.map(({ path }) => pathKey(path)).filter(Boolean);
  const existingPaths = new Set(projects.map((p) => pathKey(p.workspaceRoot)));
  const duplicatePath =
    paths.length !== new Set(paths).size ||
    selected.some(({ projectId, path }) => !projectId && path && existingPaths.has(pathKey(path)));

  const canStart =
    permitted &&
    !busy &&
    !duplicatePath &&
    selected.length > 0 &&
    selected.every(
      ({ linked, projectId, project, path }) =>
        path && (projectId ? project && (linked || available.includes(project)) : canCreate),
    );

  function select(next: ReadonlySet<string>) {
    onReset();
    setOutcomes(new Map());
    const updated = new Map<string, Destination>();
    for (const { item, suggested, unavailable } of rows) {
      if (!unavailable && next.has(item.cloudId)) {
        updated.set(
          item.cloudId,
          choices.get(item.cloudId) ?? (suggested ? { projectId: suggested } : {}),
        );
      }
    }
    setChoices(updated);
  }

  function change(id: string, destination: Destination) {
    setChoices((previous) => new Map(previous).set(id, destination));
  }

  async function download() {
    if (!canStart) return;
    const ticket = ++batch.current;
    onReset();
    onBusyChange(true);
    setOutcomes(new Map());
    const remaining = new Map(choices);
    for (const { item, projectId, path } of selected) {
      const { cloudId } = item;
      setCurrent(cloudId);
      let id = projectId;
      let error: string | undefined;
      if (!id) {
        const created = await create({
          environmentId,
          input: {
            projectId: newProjectId(),
            title: item.title,
            workspaceRoot: path,
            createWorkspaceRootIfMissing: item.mode !== "git",
            defaultModelSelection: null,
          },
        });
        if (batch.current !== ticket) return;
        if (created._tag === "Failure") {
          error = gt`Failed to add project`;
        } else {
          id = created.value.id;
          remaining.set(cloudId, { projectId: id });
        }
      }
      let result: OssSyncSnapshot | null = null;
      if (id) {
        const target: OssProjectTarget = {
          projectId: id,
          cloudId,
          mode: "auto",
          direction: "download",
        };
        const onError = (message: string) => {
          error = message;
        };
        const checked = await run({ type: "projectPreview", target }, onError);
        if (batch.current !== ticket) return;
        if (checked?.projectPreview) {
          const confirmed = await confirmProjectSync(
            target,
            labelFor(item),
            checked.projectPreview,
            gt,
            run,
            onError,
          );
          if (batch.current !== ticket) return;
          if (!confirmed) {
            if (error) {
              setOutcomes((previous) =>
                new Map(previous).set(cloudId, { message: error!, error: true }),
              );
              continue;
            }
            setOutcomes((previous) =>
              new Map(previous).set(cloudId, { message: gt`Skipped this project.` }),
            );
            continue;
          }
          result = await run({ type: "projectSync", target: confirmed }, onError);
          if (batch.current !== ticket) return;
        }
      }
      if (!result && !error) break;
      if (result) {
        remaining.delete(cloudId);
        setSynced((previous) => new Set(previous).add(cloudId));
      }
      const preview = result?.projectPreview;
      const message =
        error ??
        (preview
          ? [
              gt`Project sync complete. Threads ${{ threads: preview.threads }} · Files ${{ files: preview.files }} · Threads skipped ${{ skipped: preview.skipped }} · Conflicts ${{ conflicts: preview.conflicts }}`,
              ...(preview.conflictFiles?.length
                ? [gt`Conflict copies: ${{ files: preview.conflictFiles.join(", ") }}`]
                : []),
              ...(preview.gitMismatch
                ? [
                    gt`Git branch, commit or local changes differ from the cloud copy. Review them with Git.`,
                  ]
                : []),
            ].join(" ")
          : (syncMessage(result?.result ?? "ok", gt) ?? gt`Done`));
      const threadId = result?.continueThreadId;
      setOutcomes((previous) =>
        new Map(previous).set(cloudId, {
          message,
          skippedThreads: preview?.skippedThreads,
          error: !!error,
          ...(threadId ? { threadId } : {}),
        }),
      );
    }
    setCurrent(null);
    setChoices(remaining);
    onBusyChange(false);
  }

  if (!cloud)
    return pending === "projectList" ? (
      <p role="status" className="text-sm text-muted-foreground">{gt`Loading…`}</p>
    ) : null;
  if (!cloud.length)
    return <p role="status" className="text-sm text-muted-foreground">{gt`No cloud projects.`}</p>;
  const folderProps = { environmentId, platform, disabled: busy || !permitted || !canCreate };
  const newFolders = newLinks.filter(({ item, projectId }) => item.mode === "full" && !projectId);
  return (
    <>
      <LocalProjectPicker
        label={gt`Choose a cloud project`}
        options={rows.map(({ item, linked, unavailable, project }) => ({
          id: item.cloudId,
          title: labelFor(item),
          detail: item.sourceDevice
            ? gt`From ${{ device: item.sourceDevice }} · Threads ${{ threads: item.threads }} · Files ${{ files: item.files }}`
            : gt`Threads ${{ threads: item.threads }} · Files ${{ files: item.files }}`,
          badge: linked
            ? item.hasUpdates && !synced.has(item.cloudId)
              ? gt`Cloud updates`
              : gt`Already linked`
            : item.mode === "git"
              ? "Git"
              : undefined,
          meta: unavailable
            ? gt`Local project unavailable`
            : linked
              ? project?.workspaceRoot
              : undefined,
          unavailable,
        }))}
        checked={checked}
        disabled={busy}
        onChange={select}
        renderDetails={(id) => {
          const outcome = outcomes.get(id);
          if (current === id)
            return <p role="status" className="text-xs text-muted-foreground">{gt`Syncing…`}</p>;
          return outcome ? (
            <p
              role={outcome.error ? "alert" : "status"}
              className={
                outcome.error ? "text-xs text-destructive" : "text-xs text-muted-foreground"
              }
            >
              {outcome.message}
              <OssSkippedThreads threads={outcome.skippedThreads} />
              {outcome.threadId && (
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId, threadId: outcome.threadId }}
                  className="ms-2 text-primary hover:underline"
                >{gt`Continue conversation`}</Link>
              )}
            </p>
          ) : null;
        }}
      />
      {!permitted && (
        <p
          role="alert"
          className="text-xs text-destructive"
        >{gt`Project sync requires permission to read and write files on this machine.`}</p>
      )}
      {newLinks.length > 0 && !current && (
        <>
          <p className="text-xs text-muted-foreground">
            {newLinks.some(({ item }) => item.mode === "git")
              ? gt`Pull the Git repository first, then select its local project. The first fetch only downloads. Later fetches download cloud changes.`
              : gt`Select the matching local project. The first fetch only downloads. Later fetches download cloud changes.`}
          </p>
          {newFolders.length > 0 && (newLinks.length > 1 || Boolean(parent)) && (
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">{gt`Create a folder for each new project under this parent folder.`}</p>
              <OssSyncFolder
                {...folderProps}
                label={gt`Parent folder`}
                value={parent}
                onChange={setParent}
              />
            </div>
          )}
          <div className="max-h-80 divide-y divide-border/50 overflow-y-auto overscroll-contain rounded-lg border border-border/60">
            {newLinks.map(({ item, projectId, project, folder, path }) => (
              <div key={item.cloudId} className="min-w-0 space-y-2 p-3">
                <p className="text-sm font-medium wrap-anywhere" dir="auto">
                  {labelFor(item)}
                </p>
                <Select<ProjectId | "">
                  value={projectId ?? ""}
                  disabled={busy || !permitted}
                  onValueChange={(next) => change(item.cloudId, next ? { projectId: next } : {})}
                >
                  <SelectTrigger size="sm" aria-label={gt`Choose a destination project`}>
                    <SelectValue>
                      {project?.title ??
                        (projectId ? gt`Local project unavailable` : gt`New project`)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="" disabled={!canCreate}>{gt`New project`}</SelectItem>
                    {available.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        <span className="block min-w-0 wrap-anywhere" dir="auto">
                          {p.title} · {p.workspaceRoot}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {projectId ? (
                  <p className="text-xs wrap-anywhere text-muted-foreground" dir="ltr">
                    {project?.workspaceRoot}
                  </p>
                ) : (
                  <OssSyncFolder
                    {...folderProps}
                    label={gt`Folder path`}
                    value={folder}
                    onChange={(folder) => change(item.cloudId, { folder })}
                  />
                )}
                {!projectId && folder && !path && (
                  <p
                    role="alert"
                    className="text-xs text-destructive"
                  >{gt`Enter an absolute folder path on this machine.`}</p>
                )}
              </div>
            ))}
          </div>
          {duplicatePath && (
            <p
              role="alert"
              className="text-xs text-destructive"
            >{gt`Choose a different folder for each project.`}</p>
          )}
        </>
      )}
      <div className="sticky bottom-0 flex flex-wrap justify-end gap-2 bg-background py-2">
        <Button size="sm" disabled={!canStart} onClick={() => void download()}>
          {current
            ? gt`Syncing…`
            : selected.length && selected.length === newLinks.length
              ? gt`Download and link`
              : gt`Fetch selected projects (${{ count: selected.length }})`}
        </Button>
      </div>
    </>
  );
}
