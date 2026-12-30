import type {
  OssProjectProgress,
  OssProjectTarget,
  OssSyncInput,
  OssSyncSnapshot,
} from "@t3tools/contracts";
import type { useGT } from "gt-react";
import { requestConfirmDialog } from "~/confirmDialog";
import { formatBytes, formatFixed } from "~/lib/formatBytes";

function projectSize(bytes: number) {
  if (bytes >= 1024 ** 3) return `${formatFixed(bytes / 1024 ** 3, 2)} GiB`;
  return `${Math.ceil(bytes / 1024 ** 2)} MiB`;
}

export async function confirmProjectSync(
  target: OssProjectTarget,
  title: string,
  preview: NonNullable<OssSyncSnapshot["projectPreview"]>,
  gt: ReturnType<typeof useGT>,
  run: RunOssSync,
  onError: NonNullable<Parameters<RunOssSync>[1]>,
): Promise<OssProjectTarget | null> {
  if (target.direction === "upload" && preview.overwrite) {
    onError(gt`Sync stopped to protect local data. Update Nexo and try again.`);
    return null;
  }
  let next = { ...target, previewId: preview.previewId };
  const cloudDeletes =
    target.direction === "upload" && preview.cloudDeletes?.files ? preview.cloudDeletes : undefined;
  let cloudDeleteConfirmed = false;
  if (preview.overLimit) {
    const { files, bytes, entries } = preview.overLimit;
    const lines: string[] = [];
    if (target.direction === "upload") {
      lines.push(gt`Upload changes to “${{ title }}”?`);
      if (preview.uploadBytes !== undefined) {
        lines.push(gt`Estimated upload: ${{ size: formatBytes(preview.uploadBytes) }}`);
        if (preview.pendingFiles)
          lines.push(gt`Pending files ${{ pending: preview.pendingFiles }}`);
      }
      if (cloudDeletes)
        lines.push(
          gt`Files missing locally will also be deleted from the cloud: ${{ size: formatBytes(cloudDeletes.bytes) }}`,
        );
    } else {
      lines.push(gt`Fetch “${{ title }}” above the default limits this time?`);
      if (files)
        lines.push(gt`Local files: ${{ actual: files.actual }} (limit ${{ limit: files.limit }})`);
      if (bytes)
        lines.push(
          gt`Local size: ${{ actual: projectSize(bytes.actual) }} (limit ${{ limit: projectSize(bytes.limit) }})`,
        );
      if (entries)
        lines.push(
          gt`Scanned entries: ${{ actual: entries.actual }} (limit ${{ limit: entries.limit }})`,
        );
    }
    lines.push(
      gt`Large projects may take longer and incur OSS charges. Cancel to skip this project.`,
    );
    if (!(await requestConfirmDialog(lines.join("\n")))) return null;
    next = {
      ...next,
      confirmLargeProject: true,
      ...(cloudDeletes ? { confirmCloudDelete: true as const } : {}),
    };
    cloudDeleteConfirmed = !!cloudDeletes;
    if (target.direction === "download") {
      const detailed = (await run({ type: "projectPreview", target: next }, onError))
        ?.projectPreview;
      if (!detailed || detailed.overLimit) return null;
      preview = detailed;
      next = { ...next, previewId: detailed.previewId };
    }
  }
  if (cloudDeletes && !cloudDeleteConfirmed) {
    const lines = [
      gt`Upload changes to “${{ title }}”?`,
      gt`Files missing locally will also be deleted from the cloud: ${{ size: formatBytes(cloudDeletes.bytes) }}`,
    ];
    if (
      !(await requestConfirmDialog(lines.join("\n"), {
        variant: "destructive",
        initialFocus: "cancel",
      }))
    )
      return null;
    next = { ...next, confirmCloudDelete: true };
  }
  const impact = preview.overwrite;
  if (!impact) return next;
  // Older servers can omit removals from the bounded list of affected conversations.
  if (
    impact.threadChanges.some((entry) => entry.action === "remove") ||
    (!impact.preservesLocalThreads &&
      (impact.threads > impact.threadChanges.length ||
        impact.threadChanges.some((entry) => entry.action === "replace")))
  ) {
    onError(gt`Sync stopped to protect local data. Update Nexo and try again.`);
    return null;
  }
  const lines = [gt`Fetch “${{ title }}” from the cloud? Local conversations will be kept.`];
  const deleted = impact.deletedFiles ?? 0;
  const paths = impact.filePaths.map((path) => path.replace(/\s+/g, " ").slice(0, 180));
  if (deleted) {
    lines.push(
      "",
      gt`Local files missing from the cloud will be permanently deleted (${{ count: deleted }})`,
    );
    lines.push(...paths.slice(0, deleted));
    const more = deleted - paths.length;
    if (more > 0) lines.push(gt`And ${{ more }} more`);
  }
  if (impact.threads) {
    lines.push("", gt`Affected conversations: ${{ count: impact.threads }}`);
    for (const entry of impact.threadChanges) {
      const name = entry.title.replace(/\s+/g, " ").slice(0, 160);
      const count = entry.messages;
      lines.push(
        entry.action === "rename"
          ? gt`Rename “${{ name }}”`
          : gt`Update attachments in “${{ name }}” (${{ count }} messages)`,
      );
    }
    const more = impact.threads - impact.threadChanges.length;
    if (more > 0) lines.push(gt`And ${{ more }} more`);
  }
  if (impact.files > deleted) {
    lines.push(
      "",
      gt`Affected files, folders or attachments: ${{ count: impact.files - deleted }}`,
    );
    const affected = paths.slice(deleted);
    lines.push(...affected);
    const more = impact.files - deleted - affected.length;
    if (affected.length && more > 0) lines.push(gt`And ${{ more }} more`);
  }
  if (impact.memories) lines.push("", gt`Affected memories: ${{ count: impact.memories }}`);
  lines.push("", gt`Cancel to keep local data. If needed, back up your work before fetching.`);
  return (await requestConfirmDialog(lines.join("\n"), {
    variant: "destructive",
    initialFocus: "cancel",
  }))
    ? { ...next, confirmOverwrite: true }
    : null;
}

// Do not surface raw command errors, including errors from the storage provider.
export function syncFailure(reason: unknown, gt: ReturnType<typeof useGT>) {
  switch (reason) {
    case "config":
      return gt`Check the region, bucket, prefix and RAM credentials.`;
    case "endpoint":
      return gt`Check the HTTPS endpoint. If public access is blocked, use a custom domain bound to this bucket.`;
    case "permission":
      return gt`Check the RAM credentials and list, read and write permissions for this prefix.`;
    case "notFound":
      return gt`The project, thread or cloud data was not found. Refresh and check the sync location.`;
    case "conflict":
      return gt`Refresh and check for changes. Unlink all projects and threads before changing the sync location or recovery key.`;
    case "localChanges":
      return gt`This computer has changes that were not uploaded. Upload them from Local projects first, or discard them before fetching.`;
    case "overwrite":
      return gt`Run the fetch check again and review what will change on this device.`;
    case "cloudDelete":
      return gt`Run the upload check again and confirm the cloud files to delete.`;
    case "remoteChanges":
      return gt`Upload paused. No local data was changed. Review and fetch cloud updates before uploading again.`;
    case "size":
      return gt`The selection exceeds the sync limit. Choose less data.`;
    case "timeout":
    case "network":
      return gt`Could not reach OSS. Check the network and endpoint, then retry.`;
    case "response":
      return gt`Unexpected response from OSS. Check the endpoint and try again.`;
    case "key":
      return gt`Check that the recovery key matches the one from the first device.`;
    case "sensitive":
      return gt`Sync paused for potentially sensitive content. Check project files, paths, attachments and confirmed memories.`;
    case "busy":
      return gt`Wait for the active turn or sync to finish, then retry.`;
    case "storage":
      return gt`Could not access local storage. Check file permissions and available space.`;
    case "invalid":
      return gt`Check the selected thread and project paths. Only supported data can sync.`;
    default:
      return gt`Could not confirm the result. Refresh before trying again.`;
  }
}

export function syncMessage(result: OssSyncSnapshot["result"], gt: ReturnType<typeof useGT>) {
  switch (result) {
    case "uploaded":
      return gt`Uploaded to OSS.`;
    case "downloaded":
      return gt`Downloaded to this project.`;
    case "unchanged":
      return gt`Already up to date.`;
    case "ok":
      return null;
  }
}

export type RunOssSync = (
  input: OssSyncInput,
  onItemError?: (message: string, reason?: string | null) => void,
) => Promise<OssSyncSnapshot | null>;

export function syncPhaseLabel(phase: OssProjectProgress["phase"], gt: ReturnType<typeof useGT>) {
  switch (phase) {
    case "scan":
      return gt`Checking local and cloud data…`;
    case "threads":
      return gt`Syncing conversations…`;
    case "upload":
      return gt`Uploading files…`;
    case "download":
      return gt`Downloading files…`;
    case "publish":
      return gt`Saving sync changes…`;
  }
}

/** Byte progress and speed while files transfer, otherwise the item counter. */
export function syncProgressSummary(progress: OssProjectProgress): string | null {
  const transferring =
    (progress.phase === "upload" || progress.phase === "download") &&
    (progress.totalBytes ?? 0) > 0;
  if (transferring) {
    const bytes = progress.bytes ?? 0;
    const total = progress.totalBytes ?? 0;
    const percent = Math.floor(Math.min(1, bytes / total) * 100);
    const parts = [`${percent}%`, `${formatBytes(bytes)} / ${formatBytes(total)}`];
    if (progress.bytesPerSecond && progress.bytesPerSecond > 0) {
      parts.push(`${formatBytes(progress.bytesPerSecond)}/s`);
    }
    return parts.join(" · ");
  }
  return progress.total > 0 ? `${progress.current} / ${progress.total}` : null;
}
