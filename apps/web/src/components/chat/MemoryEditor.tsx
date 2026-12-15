import type { MemoryAction, MemoryItem, MemoryScope } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PinIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { DialogFooter, DialogPanel } from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";

export function memoryScopeLabel(scope: MemoryScope | "all", gt: ReturnType<typeof useGT>) {
  switch (scope) {
    case "all":
      return gt`All scopes`;
    case "global":
      return gt`All projects`;
    case "project":
      return gt`This project`;
    case "thread":
      return gt`This thread`;
  }
}

export function MemoryScopePicker({
  value,
  onChange,
  hasThread,
  filter = false,
  disabled,
}: {
  value: MemoryScope | "all";
  onChange: (value: MemoryScope | "all") => void;
  hasThread: boolean;
  filter?: boolean;
  disabled: boolean;
}) {
  const gt = useGT();
  const options: (MemoryScope | "all")[] = ["project", "global"];
  if (filter) options.unshift("all");
  if (hasThread) options.push("thread");
  const items = options.map((scope) => ({ value: scope, label: memoryScopeLabel(scope, gt) }));
  return (
    <Select
      items={items}
      disabled={disabled}
      value={value}
      onValueChange={(next) => {
        if (next) onChange(next);
      }}
    >
      <SelectTrigger aria-label={gt`Memory scope`}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export type MemoryEdit =
  | { type: "create"; scope: MemoryScope }
  | { type: "edit" | "delete" | "expire"; item: MemoryItem };

export function MemoryEditor({
  edit,
  hasThread,
  items,
  busy,
  onSave,
  onCancel,
}: {
  edit: MemoryEdit;
  hasThread: boolean;
  items: readonly MemoryItem[];
  busy: boolean;
  onSave: (action: MemoryAction) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const item = edit.type === "create" ? null : edit.item;
  const [scope, setScope] = useState<MemoryScope>(
    edit.type === "create" ? edit.scope : edit.item.scope,
  );
  const [text, setText] = useState(item?.text ?? "");
  const [pinned, setPinned] = useState(item?.pinned ?? false);
  const removing = edit.type === "delete" || edit.type === "expire";
  const approving = item?.status === "pending" && !removing;
  const replaces = approving && item.conflictId !== null;
  const conflict = replaces ? items.find((other) => other.id === item.conflictId) : null;
  const submit = () => {
    const content = { text: text.trim(), pinned };
    if (edit.type === "create") return onSave({ type: "create", scope, ...content });
    const { id, revision } = edit.item;
    if (edit.type !== "edit") return onSave({ type: edit.type, id, revision });
    if (approving) {
      return onSave({
        type: "approve",
        id,
        revision,
        ...content,
        ...(replaces ? { replace: true } : {}),
      });
    }
    onSave({ type: "edit", id, revision, ...content });
  };
  const action =
    edit.type === "delete"
      ? item?.status === "pending"
        ? gt`Dismiss`
        : gt`Delete`
      : edit.type === "expire"
        ? gt`Mark expired`
        : replaces
          ? gt`Replace existing memory`
          : approving
            ? gt`Approve`
            : gt`Save`;
  return (
    <>
      <DialogPanel>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">
            {removing
              ? action
              : approving
                ? gt`Review suggestion`
                : item
                  ? gt`Edit memory`
                  : gt`Add memory`}
          </h3>
          {item ? (
            <span className="text-xs text-muted-foreground">{memoryScopeLabel(scope, gt)}</span>
          ) : (
            <div className="max-w-full">
              <MemoryScopePicker
                hasThread={hasThread}
                disabled={busy}
                value={scope}
                onChange={(next) => {
                  if (next !== "all") setScope(next);
                }}
              />
            </div>
          )}
        </div>
        {removing ? (
          <>
            <p
              dir="auto"
              className="rounded-lg bg-muted p-3 text-sm whitespace-pre-wrap wrap-anywhere"
            >
              {text}
            </p>
            <p className="text-sm text-muted-foreground">
              {edit.type === "expire"
                ? gt`Keep this memory for reference, but stop including it in future prompts.`
                : gt`This cannot be undone. Messages already sent will not change.`}
            </p>
          </>
        ) : (
          <>
            {replaces ? (
              <div className="space-y-1 rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm">
                <p className="font-medium text-warning-foreground">{gt`Conflicts with a saved memory`}</p>
                <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">
                  {conflict?.text ?? gt`Refresh to see the latest changes.`}
                </p>
              </div>
            ) : null}
            <div className="space-y-1">
              <Textarea
                aria-label={gt`Memory text`}
                dir="auto"
                rows={5}
                maxLength={1200}
                value={text}
                disabled={busy}
                onChange={(event) => setText(event.currentTarget.value)}
                placeholder={gt`What should agents remember?`}
              />
              <div className="flex justify-between gap-3 text-xs text-muted-foreground">
                <span>
                  {scope === "global"
                    ? gt`Available to every project on this server. Keep private details out.`
                    : gt`Do not save passwords or API keys.`}
                </span>
                <span className="tabular-nums">{text.length}/1200</span>
              </div>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <PinIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="flex-1">{gt`Prioritize this memory during recall`}</span>
              <Switch checked={pinned} onCheckedChange={setPinned} disabled={busy} />
            </label>
          </>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onCancel}>{gt`Cancel`}</Button>
        <Button
          variant={edit.type === "delete" ? "destructive" : "default"}
          disabled={busy || (!removing && !text.trim()) || (replaces && !conflict)}
          onClick={submit}
        >
          {action}
        </Button>
      </DialogFooter>
    </>
  );
}
