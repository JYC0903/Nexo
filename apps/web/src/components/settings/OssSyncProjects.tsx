import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type {
  EnvironmentId,
  OssProjectBinding,
  OssProjectTarget,
  OssSyncInput,
  OssSyncSnapshot,
  ProjectId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useClientSettings } from "~/hooks/useSettings";
import { formatBytes } from "~/lib/formatBytes";
import { ossSync } from "~/state/ossSync";
import { formatDateTimeTimestamp } from "~/timestampFormat";

import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import type { RunOssSync } from "./OssSync.logic";
import { SettingsSection } from "./settingsLayout";

type ProjectProps = {
  environmentId: EnvironmentId;
  pending: OssSyncInput["type"] | null;
  run: RunOssSync;
  onReset: () => void;
};

function ProjectPicker<Id extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string;
  options: readonly { id: Id; title: string; detail: string }[];
  value: Id | null;
  onChange: (value: Id) => void;
  disabled: boolean;
}) {
  return (
    <Select<Id>
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        // Linking removes the selected cloud option. That isn't a new user selection.
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger aria-label={label}>
        <SelectValue placeholder={label}>
          {options.find((item) => item.id === value)?.title}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false} className="w-(--anchor-width)">
        {options.map(({ id, title, detail }) => (
          <SelectItem key={id} value={id}>
            <span className="block truncate" dir="auto">
              {title}
            </span>
            <span className="block truncate text-xs text-muted-foreground" dir="ltr">
              {detail}
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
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
  const { run, onReset, pending } = props;
  const busy = pending !== null;
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [cloudId, setCloudId] = useState<string | null>(null);
  const [cloud, setCloud] = useState<OssSyncSnapshot["cloudProjects"] | null>(null);
  const fromCloud = cloud !== null;
  const available = (cloud ?? []).filter(
    (item) => !bindings.some((link) => link.cloudId === item.cloudId),
  );
  const remote = available.find((item) => item.cloudId === cloudId);
  const byId = new Map(bindings.map((link) => [link.projectId, link]));
  const options = projects
    .filter((item) => !fromCloud || !byId.has(item.id))
    .map((item) => ({
      id: item.id,
      title: byId.has(item.id) ? gt`${{ project: item.title }} · Linked` : item.title,
      detail: item.workspaceRoot,
    }));
  if (!fromCloud) {
    for (const link of bindings) {
      if (!projects.some((item) => item.id === link.projectId)) {
        options.push({
          id: link.projectId,
          title: link.title,
          detail: gt`Local project unavailable`,
        });
      }
    }
  }
  const project = projects.find((item) => item.id === projectId);
  const link = projectId && !fromCloud ? byId.get(projectId) : undefined;

  async function changeSource(fetchCloud: boolean) {
    onReset();
    setProjectId(null);
    setCloudId(null);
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
      if (await run({ type: "projectUnlink", projectId: binding.projectId })) setProjectId(null);
    }
  }

  return (
    <SettingsSection
      title={gt`Sync projects`}
      description={gt`Sync available threads, confirmed project memories and files together. Each nested project syncs separately.`}
    >
      <div className="space-y-3 p-4">
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={busy}
            aria-pressed={!fromCloud}
            variant={fromCloud ? "outline" : "secondary"}
            onClick={() => void changeSource(false)}
          >
            {gt`Local projects`}
          </Button>
          <Button
            size="sm"
            disabled={busy}
            aria-pressed={fromCloud}
            variant={fromCloud ? "secondary" : "outline"}
            onClick={() => void changeSource(true)}
          >
            {pending === "projectList"
              ? gt`Loading…`
              : fromCloud
                ? gt`Refresh cloud projects`
                : gt`Cloud projects`}
          </Button>
        </div>
        {cloud &&
          (available.length ? (
            <ProjectPicker
              label={gt`Choose a cloud project`}
              options={available.map((item) => ({
                id: item.cloudId,
                title: item.title + " · " + item.cloudId.slice(0, 8),
                detail: gt`Threads ${{ threads: item.threads }} · Files ${{ files: item.files }}`,
              }))}
              value={cloudId}
              disabled={busy}
              onChange={(next) => {
                onReset();
                setCloudId(next);
                setProjectId(null);
              }}
            />
          ) : (
            <p
              role="status"
              className="text-sm text-muted-foreground"
            >{gt`No unlinked cloud projects. For older backups, use Cloud threads below.`}</p>
          ))}
        {remote && (
          <p className="text-xs text-muted-foreground">
            {remote.mode === "git"
              ? gt`Pull the Git repository first, then select its local project. The first sync only downloads. Later syncs work in both directions.`
              : gt`Select the matching local project. The first sync only downloads. Later syncs work in both directions.`}
          </p>
        )}
        {(!fromCloud || remote) &&
          (options.length ? (
            <ProjectPicker
              label={
                fromCloud ? gt`Choose a destination project` : gt`Choose a project on this device`
              }
              options={options}
              value={projectId}
              disabled={busy}
              onChange={(next) => {
                onReset();
                setProjectId(next);
              }}
            />
          ) : (
            <p className="text-sm text-muted-foreground">{gt`Add an unlinked local project first.`}</p>
          ))}
        {link && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <LinkedProject binding={link} />
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={busy}
              onClick={() => void unlink(link)}
            >{gt`Unlink project`}</Button>
          </div>
        )}
        {project && (!fromCloud || (remote && !byId.has(project.id))) && (
          <ProjectTransfer
            key={JSON.stringify([
              project.id,
              project.workspaceRoot,
              link?.cloudId,
              remote?.cloudId,
            ])}
            {...props}
            project={project}
            source={link ?? remote}
            download={fromCloud}
            onDone={() => setCloud(null)}
          />
        )}
      </div>
    </SettingsSection>
  );
}

function LinkedProject({ binding }: { binding: OssProjectBinding }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const time = formatDateTimeTimestamp(binding.lastSync, timestampFormat);
  return (
    <div className="min-w-0 space-y-1 text-xs text-muted-foreground wrap-anywhere">
      <p dir="auto">
        {binding.title} · {binding.cloudId.slice(0, 8)}
      </p>
      {time && <p>{gt`Last synced ${{ time }}`}</p>}
    </div>
  );
}

function ProjectTransfer({
  environmentId,
  pending,
  onReset,
  run,
  project,
  source,
  download,
  onDone,
}: ProjectProps & {
  project: EnvironmentProject;
  source: Pick<OssProjectBinding, "cloudId" | "mode"> | undefined;
  download: boolean;
  onDone: () => void;
}) {
  const gt = useGT();
  const [mode, setMode] = useState<OssProjectTarget["mode"]>("auto");
  const [preview, setPreview] = useState<OssSyncSnapshot["projectPreview"]>();
  const target: OssProjectTarget = {
    projectId: project.id,
    ...(source ? { cloudId: source.cloudId } : {}),
    mode: source ? "auto" : mode,
  };
  const permitted = useAtomValue(
    ossSync.permissionAtom(environmentId, { type: "projectSync", target }),
  );
  const busy = pending !== null;
  const labels = {
    auto: gt`Detect Git automatically`,
    git: gt`Git project · Untracked files`,
    full: gt`Non-code project · All eligible files`,
  };
  const resolved = preview?.mode ?? source?.mode ?? mode;

  async function transfer() {
    if (!preview) {
      setPreview((await run({ type: "projectPreview", target }))?.projectPreview);
      return;
    }
    const result = await run({
      type: "projectSync",
      target: { ...target, mode: source ? "auto" : preview.mode, previewId: preview.previewId },
    });
    setPreview(undefined);
    if (result) onDone();
  }

  return (
    <>
      <p className="text-sm wrap-anywhere" dir="ltr">
        {project.workspaceRoot}
      </p>
      {!source && (
        <Select<OssProjectTarget["mode"]>
          value={mode}
          disabled={busy}
          onValueChange={(next) => {
            if (next) setMode(next);
            setPreview(undefined);
            onReset();
          }}
        >
          <SelectTrigger aria-label={gt`File scope`}>
            <SelectValue>{labels[mode]}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {(["auto", "git", "full"] as const).map((key) => (
              <SelectItem key={key} value={key}>
                {labels[key]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
      <div className="space-y-1 text-xs text-muted-foreground">
        {source || preview ? (
          <p className="font-medium text-foreground">{labels[resolved]}</p>
        ) : null}
        {resolved === "auto" && (
          <p>{gt`Git repositories sync untracked files. Other projects sync all eligible files.`}</p>
        )}
        {resolved === "git" && (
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
      {preview && (
        <div role="status" className="space-y-2">
          <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
            {[
              [gt`Threads`, preview.threads],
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
          {preview.skipped > 0 && (
            <p className="text-xs text-warning">{gt`Busy or unavailable threads skipped: ${{ count: preview.skipped }}`}</p>
          )}
          {preview.conflicts > 0 && (
            <p className="text-xs text-warning">{gt`File conflicts: ${{ count: preview.conflicts }}. Both versions will be kept.`}</p>
          )}
        </div>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {preview && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setPreview(undefined)}
          >{gt`Cancel`}</Button>
        )}
        <Button
          size="sm"
          disabled={!permitted || busy || !project.workspaceRoot}
          onClick={() => void transfer()}
        >
          {pending === "projectPreview"
            ? gt`Preparing preview…`
            : pending === "projectSync"
              ? gt`Syncing…`
              : !preview
                ? gt`Preview project`
                : download
                  ? gt`Download and link`
                  : source
                    ? gt`Sync project now`
                    : gt`Upload project`}
        </Button>
      </div>
    </>
  );
}
