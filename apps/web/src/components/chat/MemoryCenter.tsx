import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type MemoryAction,
  type MemoryItem,
  type MemoryScope,
  type MemorySnapshot,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  BookOpenTextIcon,
  DownloadIcon,
  HistoryIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { downloadPlanAsTextFile as downloadMarkdown } from "~/proposedPlan";
import { manageMemory } from "~/state/memory";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { MemoryEditor, type MemoryEdit, MemoryScopePicker, memoryScopeLabel } from "./MemoryEditor";

function failureMessage(error: unknown, gt: ReturnType<typeof useGT>) {
  if (error && typeof error === "object" && "reason" in error) {
    switch (error.reason) {
      case "sensitive":
        return gt`This looks like a secret. Remove it before saving.`;
      case "conflict":
      case "missing":
        return gt`The memory changed or conflicts with another entry. Refresh and review your edits.`;
      case "limit":
        return gt`Memory limit reached. Delete unused entries first.`;
      case "invalid":
        return gt`Check the memory text and scope.`;
    }
  }
  return gt`Could not confirm the result. Refresh before trying again.`;
}

interface MemoryCenterProps {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  projectName: string;
  threadId: ThreadId | null;
  onOpenThread: (id: ThreadId) => void;
}

export function MemoryCenter({
  environmentId,
  projectId,
  projectName,
  threadId,
  onOpenThread,
}: MemoryCenterProps) {
  const gt = useGT();
  const command = useAtomCommand(manageMemory, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<MemorySnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [edit, setEdit] = useState<MemoryEdit | null>(null);
  const [scope, setScope] = useState<MemoryScope | "all">("all");
  const request = useRef(0);

  async function run(action: MemoryAction) {
    const ticket = ++request.current;
    setBusy(true);
    setError(null);
    const result = await command({
      environmentId,
      input: { projectId, ...(threadId === null ? {} : { threadId }), action },
    });
    if (request.current !== ticket) return false;
    setBusy(false);
    if (result._tag === "Failure") {
      setError(failureMessage(squashAtomCommandFailure(result), gt));
      return false;
    }
    setData(result.value);
    if (action.type === "create" && scope !== "all") setScope(action.scope);
    setEdit(null);
    return true;
  }
  function close() {
    request.current++;
    setOpen(false);
    setData(null);
    setScope("all");
    setEdit(null);
    setError(null);
  }
  const startEdit = (next: MemoryEdit) => {
    setError(null);
    setEdit(next);
  };
  const title = gt`Memory center`;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) return close();
        setOpen(true);
        void run({ type: "list" });
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <DialogTrigger render={<Button size="sm" variant="ghost-muted" aria-label={title} />} />
          }
        >
          <BookOpenTextIcon aria-hidden />
          <span className="hidden @[32rem]/chat-header:block">{title}</span>
        </TooltipTrigger>
        <TooltipPopup>{title}</TooltipPopup>
      </Tooltip>
      <DialogPopup className="max-w-2xl" onContextMenu={(event) => event.stopPropagation()}>
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-3 pe-7">
            <div className="min-w-0 flex-1">
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>
                <span className="block truncate" dir="auto">
                  {projectName}
                </span>
              </DialogDescription>
            </div>
            {busy ? <Spinner size="sm" /> : null}
            {!edit && data ? (
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  startEdit({ type: "create", scope: scope === "all" ? "project" : scope })
                }
              >
                <PlusIcon aria-hidden />
                {gt`Add memory`}
              </Button>
            ) : null}
          </div>
          {error ? (
            <div
              role="alert"
              className="flex items-center gap-2 text-sm text-destructive-foreground"
            >
              <span className="flex-1">{error}</span>
              <Button
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() => void run({ type: "list" })}
              >{gt`Refresh`}</Button>
            </div>
          ) : null}
        </DialogHeader>
        {open && data ? (
          edit ? (
            <MemoryEditor
              edit={edit}
              hasThread={threadId !== null}
              items={data.items}
              busy={busy}
              onCancel={() => {
                setError(null);
                setEdit(null);
              }}
              onSave={(action) => void run(action)}
            />
          ) : (
            <MemoryLibrary
              data={data}
              busy={busy}
              run={run}
              hasThread={threadId !== null}
              onEdit={startEdit}
              scope={scope}
              setScope={setScope}
              onOpenSource={(id) => {
                close();
                onOpenThread(ThreadId.make(id));
              }}
            />
          )
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

interface LibraryProps {
  data: MemorySnapshot;
  scope: MemoryScope | "all";
  setScope: (scope: MemoryScope | "all") => void;
  busy: boolean;
  hasThread: boolean;
  run: (action: MemoryAction) => Promise<boolean>;
  onEdit: (edit: MemoryEdit) => void;
  onOpenSource: (source: string) => void;
}

function MemoryLibrary({
  data,
  scope,
  setScope,
  busy,
  hasThread,
  run,
  onEdit,
  onOpenSource,
}: LibraryProps) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState(false);
  const [showExpired, setShowExpired] = useState(false);
  const { items, capture, recall } = data;
  const terms = query.toLowerCase().trim().split(/\s+/u);
  const matching = items.filter(
    (entry) =>
      (scope === "all" || scope === entry.scope) &&
      terms.every((term) => entry.text.toLowerCase().includes(term)),
  );
  const pending = matching.filter((entry) => entry.status === "pending");
  const active = matching.filter((entry) => entry.status === "active");
  const expired = matching.filter((entry) => entry.status === "expired");
  const sections = preview
    ? [
        {
          label: gt`Recall preview`,
          entries: data.preview.flatMap((id) => items.find((entry) => entry.id === id) ?? []),
        },
      ]
    : [
        { label: gt`Needs review`, entries: pending },
        { label: gt`Saved`, entries: active },
        { label: gt`Expired`, entries: expired },
      ];
  const exportTitle =
    scope === "all" ? gt`Choose a scope to export` : gt`Export saved results as Markdown`;
  const exportActive = () => {
    if (scope === "all" || !active.length) return;
    const lines = active.map(({ text }) => "    " + text.replaceAll(/\r\n?|\n/gu, "\n    "));
    downloadMarkdown(
      "nexo-" + scope + ".md",
      ["# " + memoryScopeLabel(scope, gt), ...lines].join("\n\n") + "\n",
    );
  };
  const update = (action: MemoryAction) => {
    setPreview(false);
    void run(action);
  };
  return (
    <DialogPanel>
      <div className="divide-y rounded-xl border px-3">
        <label className="flex items-center gap-4 py-3">
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="text-sm font-medium">{gt`Suggest memories`}</span>
            <span className="text-xs leading-relaxed text-muted-foreground">{gt`Let local rules and your current agent via MCP suggest memories for this project. You approve them before use.`}</span>
          </span>
          <Switch
            aria-label={gt`Suggest memories`}
            checked={capture}
            disabled={busy}
            onCheckedChange={(value) => update({ type: "settings", capture: value, recall })}
          />
        </label>
        <label className="flex items-center gap-4 py-3">
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="text-sm font-medium">{gt`Automatic recall`}</span>
            <span className="text-xs leading-relaxed text-muted-foreground">{gt`Send relevant saved memories to the current provider in this project. Turning this off cannot retract past messages.`}</span>
          </span>
          <Switch
            aria-label={gt`Automatic recall`}
            checked={recall}
            disabled={busy}
            onCheckedChange={(value) => update({ type: "settings", capture, recall: value })}
          />
        </label>
      </div>
      <div className="space-y-2">
        <div className="flex min-w-0 items-center gap-2">
          <div className="min-w-0 flex-1">
            <Input
              aria-label={gt`Search memories`}
              placeholder={gt`Search memories`}
              maxLength={2000}
              value={query}
              disabled={busy}
              onValueChange={(value) => {
                setPreview(false);
                setQuery(value);
              }}
            />
          </div>
          <div className="max-w-[50%]">
            <MemoryScopePicker
              filter
              disabled={busy}
              value={scope}
              hasThread={hasThread}
              onChange={(next) => {
                setScope(next);
                setPreview(false);
              }}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={async () => {
              if (preview) setPreview(false);
              else if (await run({ type: "preview", query })) {
                setScope("all");
                setPreview(true);
              }
            }}
          >
            {preview ? gt`Back to memories` : gt`Preview recall`}
          </Button>
          {!preview && active.length > 0 ? (
            <div className="ms-auto">
              <MemoryIconAction
                label={exportTitle}
                disabled={busy || scope === "all"}
                onClick={exportActive}
              >
                <DownloadIcon aria-hidden />
              </MemoryIconAction>
            </div>
          ) : null}
          <MemoryIconAction
            label={gt`Refresh`}
            disabled={busy}
            onClick={() => update({ type: "list" })}
          >
            <RefreshCwIcon aria-hidden />
          </MemoryIconAction>
        </div>
        {preview ? (
          <p className="text-xs leading-relaxed text-muted-foreground">{gt`Matches for this prompt across all scopes, in priority order. Preview sends nothing to a provider.`}</p>
        ) : null}
      </div>
      {data.truncated ? (
        <p className="text-sm text-warning-foreground">{gt`Suggestions paused. Review pending items or delete old project memories to free up space.`}</p>
      ) : null}
      {sections.every((section) => section.entries.length === 0) ? (
        <p role="status" className="px-5 py-6 text-center text-sm text-muted-foreground">
          {items.length || preview
            ? gt`No matching memories`
            : gt`Save a project decision or pin a preference to use it across conversations.`}
        </p>
      ) : null}
      {sections.map(({ label, entries }) => {
        if (!entries.length) return null;
        const collapsible = !preview && entries === expired;
        const expanded = !collapsible || showExpired || !!query.trim();
        return (
          <section key={label} className="space-y-2">
            <h3 className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
              {collapsible && !query.trim() ? (
                <InlineButton aria-expanded={expanded} onClick={() => setShowExpired(!showExpired)}>
                  {showExpired ? gt`Hide expired` : gt`Show expired`}
                </InlineButton>
              ) : (
                label
              )}
              <Badge size="sm" variant={!preview && entries === pending ? "warning" : "secondary"}>
                {entries.length}
              </Badge>
            </h3>
            <div className="divide-y">
              {expanded
                ? entries.map((item) => (
                    <MemoryRow
                      key={item.id}
                      item={item}
                      preview={preview}
                      busy={busy}
                      onEdit={onEdit}
                      onOpenSource={onOpenSource}
                    />
                  ))
                : null}
            </div>
          </section>
        );
      })}
    </DialogPanel>
  );
}

function MemoryIconAction({
  label,
  disabled,
  onClick,
  destructive,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  destructive?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant={destructive ? "ghost-destructive" : "ghost-muted"}
            size="icon-sm"
            aria-label={label}
            aria-disabled={disabled || undefined}
            onClick={disabled ? undefined : onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

function MemoryRow({
  item,
  preview,
  busy,
  onEdit,
  onOpenSource,
}: Pick<LibraryProps, "onEdit" | "onOpenSource" | "busy"> & {
  item: MemoryItem;
  preview: boolean;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const pending = item.status === "pending";
  const { sourceThreadId } = item;
  return (
    <article className="space-y-2 py-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="outline">{memoryScopeLabel(item.scope, gt)}</Badge>
        {item.pinned ? (
          <PinIcon aria-label={gt`Pinned`} className="size-3.5 text-info-foreground" />
        ) : null}
        {pending && item.conflictId ? <Badge variant="warning">{gt`Conflict`}</Badge> : null}
        <time dateTime={item.updatedAt}>
          {formatDateTimeTimestamp(item.updatedAt, timestampFormat)}
        </time>
      </div>
      <p dir="auto" className="text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere">
        {item.text}
      </p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {sourceThreadId ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <InlineButton
                    tone="muted"
                    disabled={busy}
                    onClick={() => onOpenSource(sourceThreadId)}
                  />
                }
              >
                {gt`Source thread`}
              </TooltipTrigger>
              <TooltipPopup>{item.sourceMessageId ?? sourceThreadId}</TooltipPopup>
            </Tooltip>
          ) : (
            gt`Added manually`
          )}
        </span>
        {preview ? null : (
          <div className="flex flex-wrap gap-3 sm:gap-1">
            {pending ? (
              <>
                <Button
                  variant="ghost-muted"
                  size="xs"
                  disabled={busy}
                  onClick={() => onEdit({ type: "delete", item })}
                >{gt`Dismiss`}</Button>
                <Button
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => onEdit({ type: "edit", item })}
                >{gt`Review suggestion`}</Button>
              </>
            ) : (
              <>
                {item.status === "active" ? (
                  <>
                    <MemoryIconAction
                      disabled={busy}
                      label={gt`Edit memory`}
                      onClick={() => onEdit({ type: "edit", item })}
                    >
                      <PencilIcon aria-hidden />
                    </MemoryIconAction>
                    <MemoryIconAction
                      disabled={busy}
                      label={gt`Mark expired`}
                      onClick={() => onEdit({ type: "expire", item })}
                    >
                      <HistoryIcon aria-hidden />
                    </MemoryIconAction>
                  </>
                ) : null}
                <MemoryIconAction
                  destructive
                  disabled={busy}
                  label={gt`Delete`}
                  onClick={() => onEdit({ type: "delete", item })}
                >
                  <Trash2Icon aria-hidden />
                </MemoryIconAction>
              </>
            )}
          </div>
        )}
      </div>
    </article>
  );
}
