import type { OssSkippedThread } from "@t3tools/contracts";
import { useGT } from "gt-react";

function skipReason(reason: OssSkippedThread["reason"], gt: ReturnType<typeof useGT>) {
  switch (reason) {
    case "busy":
      return gt`Turn still in progress`;
    case "background":
      return gt`Background task still running`;
    case "subagent":
      return gt`Subagent still running`;
    case "checkpoint":
      return gt`Saving a checkpoint`;
    case "empty":
      return gt`No messages to sync`;
    case "shared":
      return gt`Shared or linked conversation`;
    case "workflow":
      return gt`Workflow conversation`;
    case "handoff":
      return gt`Conversation handed off or in transfer`;
    case "unavailable":
      return gt`Conversation unavailable for sync`;
  }
}

export function OssSkippedThreads({
  threads,
}: {
  threads: readonly OssSkippedThread[] | undefined;
}) {
  const gt = useGT();
  if (!threads?.length) return null;
  return (
    <span
      role="list"
      aria-label={gt`Skipped conversations`}
      className="mt-1 block max-h-36 space-y-1 overflow-y-auto border-s-2 border-warning/50 ps-2 text-xs text-muted-foreground wrap-anywhere"
    >
      {threads.map(({ threadId, title, reason }) => (
        <span key={threadId} role="listitem" className="block">
          <bdi className="font-medium text-foreground">{title || gt`Title hidden`}</bdi>
          {" · "}
          {skipReason(reason, gt)}
        </span>
      ))}
    </span>
  );
}
