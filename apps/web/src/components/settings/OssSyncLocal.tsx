import {
  threadRuntimeIsActive,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import type {
  OssSyncInput,
  OssSyncSnapshot,
  OssSyncTarget,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { formatBytes } from "~/lib/formatBytes";
import { formatDateTimeTimestamp } from "~/timestampFormat";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { syncFailure, syncMessage, type RunOssSync } from "./OssSync.logic";

type LocalProps = {
  projects: readonly EnvironmentProject[];
  threads: readonly EnvironmentThreadShell[];
  checked: ReadonlySet<ThreadId>;
  linked: ReadonlySet<ThreadId>;
  onCheck: (ids: ReadonlySet<ThreadId>) => void;
  onOptions: (title: string, target: OssSyncTarget) => void;
  run: RunOssSync;
  pending: OssSyncInput["type"] | null;
  loading: boolean;
  retry: (() => void) | null;
  onReset: () => void;
};

type Item = {
  id: ThreadId;
  title: string;
  project: string;
  target: OssSyncTarget;
  updatedAt: string;
  unavailable: string | null;
};

type Review = Item & {
  preview?: OssSyncSnapshot["preview"];
  error?: string;
  result?: string;
};

function toggle<T>(current: ReadonlySet<T>, ids: readonly T[], value: boolean) {
  const next = new Set(current);
  for (const id of ids) {
    if (value) next.add(id);
    else next.delete(id);
  }
  return next;
}

export function OssSyncLocal({
  projects,
  threads,
  checked,
  linked,
  onCheck,
  onOptions,
  run,
  pending,
  loading,
  retry,
  onReset,
}: LocalProps) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<ProjectId>>(new Set());
  const [review, setReview] = useState<Review[] | null>(null);
  const [finished, setFinished] = useState(false);
  const [progress, setProgress] = useState<{ current: number; total: number } | null>(null);
  const stop = useRef(false);
  const busy = pending !== null || progress !== null;
  const needle = query.trim().toLowerCase();
  const groups = new Map(projects.map((project) => [project.id, { project, rows: [] as Item[] }]));
  const selected: Item[] = [];
  for (const thread of filterSearchableThreads(threads)) {
    const group = groups.get(thread.projectId);
    if (
      !group ||
      thread.deletedAt ||
      thread.linkOrigin ||
      thread.workflowRun ||
      (thread.handoff && thread.handoff.state !== "failed")
    )
      continue;
    const active =
      threadRuntimeIsActive(thread.runtime) ||
      thread.pendingBackgroundTasks?.length ||
      thread.runningSubagentCount;
    const row: Item = {
      id: thread.id,
      title: thread.title || gt`Untitled thread`,
      project: group.project.title,
      updatedAt: thread.updatedAt,
      unavailable: linked.has(thread.id) ? gt`Linked` : active ? gt`Working` : null,
      target: {
        projectId: thread.projectId,
        threadId: thread.id,
        memory: false,
        directories: [],
        auto: false,
      },
    };
    group.rows.push(row);
    if (!row.unavailable && checked.has(thread.id)) selected.push(row);
  }

  function check(ids: ThreadId[], value: boolean) {
    onReset();
    onCheck(toggle(checked, ids, value));
  }

  // Keep a fixed list across preview and confirmation. Never enqueue a new or failed row
  // on confirmation, or reuse per-thread file, memory or automatic-sync permissions.
  async function processBatch(type: "preview" | "sync", rows: Review[]) {
    stop.current = false;
    setFinished(type === "sync");
    const queue =
      type === "preview" ? rows : rows.filter((row) => row.preview && !row.error && !row.result);
    const results = new Map<ThreadId, Review>();
    setReview(rows);
    for (const [index, row] of queue.entries()) {
      if (stop.current) break;
      setProgress({ current: index + 1, total: queue.length });
      let error: string | undefined;
      const data = await run({ type, target: row.target }, (message) => {
        error = message;
      });
      // A superseded request or unmounted settings page must not start another transfer.
      if (!data && !error) {
        setProgress(null);
        setReview(null);
        return;
      }
      const result = data && type === "sync" ? syncMessage(data.result, gt) : null;
      const next: Review =
        data?.preview && type === "preview"
          ? { ...row, preview: data.preview }
          : result
            ? { ...row, result }
            : { ...row, error: error ?? syncFailure(null, gt) };
      results.set(row.id, next);
      setReview(rows.map((item) => results.get(item.id) ?? item));
    }
    if (type === "sync") {
      onCheck(new Set(rows.filter((row) => !results.get(row.id)?.result).map((row) => row.id)));
    } else if (stop.current) {
      setReview(null);
    }
    setProgress(null);
  }

  if (review) {
    const ready = review.filter((row) => row.preview && !row.error && !row.result);
    const count = ready.length;
    const completed = review.filter((row) => row.result).length;
    const total = review.length;
    const size = formatBytes(ready.reduce((sum, row) => sum + (row.preview?.bytes ?? 0), 0));
    return (
      <div className="space-y-3 text-sm">
        <p className="text-xs text-muted-foreground">{gt`Thread text only. No memories, files or automatic sync. Review for sensitive content before uploading.`}</p>
        <div className="max-h-80 divide-y divide-border overflow-y-auto rounded-lg border border-border">
          {review.map((row) => (
            <div key={row.id} className="space-y-1 px-3 py-2 wrap-anywhere">
              <p dir="auto">
                {row.project} · {row.title}
              </p>
              {row.error ? (
                <p className="text-xs text-destructive">{row.error}</p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {row.result ??
                    (finished && !progress
                      ? gt`Skipped`
                      : row.preview
                        ? gt`Messages ${{ messages: row.preview.messages }} · ${{ size: formatBytes(row.preview.bytes) }}`
                        : gt`Pending`)}
                </p>
              )}
              {row.preview?.gitMismatch && !row.result && (
                <p className="text-xs text-destructive">{gt`Git revisions differ. Check the local checkout before continuing. Sync will not update your code.`}</p>
              )}
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <p role="status" className="me-auto text-xs text-muted-foreground">
            {progress ? (
              <>
                {finished ? gt`Syncing…` : gt`Preparing preview…`} {progress.current} /{" "}
                {progress.total}
              </>
            ) : finished ? (
              gt`Synced ${{ completed }} of ${{ total }}`
            ) : (
              gt`Ready: ${{ count }} of ${{ total }} · ${{ size }}`
            )}
          </p>
          {progress ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                stop.current = true;
              }}
            >{gt`Stop after this thread`}</Button>
          ) : (
            <>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setReview(null)}>
                {finished ? gt`Done` : gt`Back`}
              </Button>
              {!finished && (
                <Button
                  size="sm"
                  disabled={busy || count === 0}
                  onClick={() => void processBatch("sync", review)}
                >{gt`Upload selected (${{ count }})`}</Button>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  const matches = (name: string) => name.toLowerCase().includes(needle);
  const visible = Array.from(groups.values()).flatMap(({ project, rows }) => {
    const shown = matches(project.title) ? rows : rows.filter((row) => matches(row.title));
    return shown.length ? [{ project, rows, shown }] : [];
  });
  const single = selected.length === 1 ? selected[0] : undefined;
  return (
    <>
      <Input
        type="search"
        aria-label={gt`Search projects or threads`}
        placeholder={gt`Search projects or threads`}
        value={query}
        disabled={busy}
        onChange={(e) => {
          setQuery(e.target.value);
          setCollapsed(new Set());
        }}
      />
      {needle && (
        <p className="text-xs text-muted-foreground">{gt`Selecting a project also selects threads hidden by your search.`}</p>
      )}
      {retry ? (
        <Button
          size="sm"
          variant="outline"
          onClick={retry}
        >{gt`Retry loading older threads`}</Button>
      ) : (
        loading && <p role="status" className="text-xs text-muted-foreground">{gt`Loading…`}</p>
      )}
      <div className="max-h-[min(48vh,30rem)] divide-y divide-border overflow-y-auto rounded-lg border border-border text-sm">
        {!visible.length && !loading && (
          <p className="p-3 text-muted-foreground">{gt`No matching threads.`}</p>
        )}
        {visible.map(({ project, rows, shown }) => {
          const ids = rows.filter((row) => !row.unavailable).map((row) => row.id);
          const count = ids.filter((id) => checked.has(id)).length;
          const expanded = !collapsed.has(project.id);
          return (
            <div key={project.id}>
              <div className="sticky top-0 z-10 flex items-center gap-2 bg-background px-3 py-2">
                <Checkbox
                  aria-label={project.title}
                  checked={count > 0 && count === ids.length}
                  indeterminate={count > 0 && count < ids.length}
                  disabled={busy || loading || !ids.length}
                  onCheckedChange={() => check(ids, count !== ids.length)}
                />
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-label={project.title}
                  className="flex min-w-0 flex-1 items-center gap-2 text-start font-medium"
                  onClick={() => setCollapsed(toggle(collapsed, [project.id], expanded))}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate" dir="auto">
                      {project.title}
                    </span>
                    {projects.some(
                      (other) => other.title === project.title && other.id !== project.id,
                    ) && (
                      <span
                        className="block truncate text-xs font-normal text-muted-foreground"
                        dir="ltr"
                      >
                        {project.workspaceRoot}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {count} / {ids.length}
                  </span>
                  {expanded ? (
                    <ChevronDownIcon className="size-4" />
                  ) : (
                    <ChevronRightIcon className="size-4" />
                  )}
                </button>
              </div>
              {expanded &&
                shown
                  .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
                  .map((row) => (
                    <label
                      key={row.id}
                      className="flex items-center gap-3 py-2 pe-3 ps-8 hover:bg-muted/50 has-data-checked:bg-primary/5"
                    >
                      <Checkbox
                        aria-label={row.title}
                        disabled={busy || !!row.unavailable}
                        checked={!row.unavailable && checked.has(row.id)}
                        onCheckedChange={(value) => check([row.id], value)}
                      />
                      <span className="min-w-0 flex-1">
                        <span dir="auto" className="line-clamp-2 wrap-anywhere">
                          {row.title}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {formatDateTimeTimestamp(row.updatedAt, timestampFormat)}
                        </span>
                      </span>
                      {row.unavailable && (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {row.unavailable}
                        </span>
                      )}
                    </label>
                  ))}
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span
          role="status"
          className="me-auto text-sm"
        >{gt`Selected: ${{ count: selected.length }}`}</span>
        {selected.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => onCheck(new Set())}
          >{gt`Clear selection`}</Button>
        )}
        {single && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => onOptions(single.title, single.target)}
          >{gt`Sync options`}</Button>
        )}
        <Button
          size="sm"
          disabled={busy || !selected.length || loading}
          onClick={() => void processBatch("preview", selected)}
        >{gt`Preview sync`}</Button>
      </div>
    </>
  );
}
