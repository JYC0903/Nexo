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
): Promise<OssProjectTarget | null> {
  const next = { ...target, previewId: preview.previewId };
  if (!preview.overLimit) return next;
  const { files, bytes, entries } = preview.overLimit;
  const lines = [
    target.direction === "upload"
      ? gt`Upload “${{ title }}” above the default limits this time?`
      : gt`Fetch “${{ title }}” above the default limits this time?`,
  ];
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
  lines.push(
    gt`Large projects may take longer and incur OSS charges. Cancel to skip this project.`,
  );
  if (!(await requestConfirmDialog(lines.join("\n")))) return null;
  return { ...next, confirmLargeProject: true };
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
    case "remoteChanges":
      return gt`The cloud has changes this computer hasn't fetched. Back up local work first. Fetching from Cloud projects will overwrite unuploaded changes, including conversations.`;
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
