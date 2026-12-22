import type { OssSyncInput, OssSyncSnapshot } from "@t3tools/contracts";
import type { useGT } from "gt-react";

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
      return gt`The cloud has newer changes. Fetch them from Cloud projects first, then upload.`;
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
      return gt`Sync paused for potentially sensitive content. Review messages, memory and selected files.`;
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
