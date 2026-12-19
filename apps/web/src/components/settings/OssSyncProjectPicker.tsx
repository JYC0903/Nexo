import type { OssProjectBinding, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { MiddleTruncate } from "../ui/middle-truncate";

export type ProjectOption<Id extends string = ProjectId> = {
  id: Id;
  title: string;
  detail: string;
  badge?: string | undefined;
  meta?: string | undefined;
  unavailable?: boolean | undefined;
  binding?: OssProjectBinding | undefined;
};

function filterOptions<T extends { title: string; detail: string }>(
  options: readonly T[],
  query: string,
) {
  const needle = query.trim().toLowerCase();
  return needle
    ? options.filter(
        (item) =>
          item.title.toLowerCase().includes(needle) || item.detail.toLowerCase().includes(needle),
      )
    : options;
}

export function LocalProjectPicker<Id extends string>({
  label,
  options,
  checked,
  onChange,
  onUnlink,
  renderDetails,
  disabled,
}: {
  label: string;
  options: readonly ProjectOption<Id>[];
  checked: ReadonlySet<Id>;
  onChange: (value: ReadonlySet<Id>) => void;
  renderDetails?: (id: Id) => ReactNode;
  onUnlink?: (binding: OssProjectBinding) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const visible = filterOptions(options, query);
  const selectable = visible.filter((option) => !option.unavailable);
  const selectedVisible = selectable.filter((option) => checked.has(option.id)).length;
  const allSelected = selectable.length > 0 && selectedVisible === selectable.length;

  function toggleVisible() {
    const next = new Set(checked);
    for (const option of selectable) {
      if (allSelected) next.delete(option.id);
      else next.add(option.id);
    }
    onChange(next);
  }

  function toggleOne(id: Id) {
    const next = new Set(checked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  }

  return (
    <div className="space-y-2">
      {options.length > 3 && (
        <Input
          type="search"
          size="sm"
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={query}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox
            aria-label={gt`Select all`}
            checked={allSelected}
            indeterminate={selectedVisible > 0 && !allSelected}
            disabled={disabled || !selectable.length}
            onCheckedChange={() => toggleVisible()}
          />
          {gt`Select all`}
        </label>
        {checked.size > 0 && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>
              {gt`Selected`} {checked.size}
            </span>
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={() => onChange(new Set())}
            >{gt`Select none`}</Button>
          </div>
        )}
      </div>
      <div
        role="group"
        aria-label={label}
        className="max-h-64 divide-y divide-border/50 overflow-y-auto overscroll-contain rounded-lg border border-border/60 bg-background/60"
      >
        {visible.length ? (
          visible.map((option) => {
            const selected = !option.unavailable && checked.has(option.id);
            return (
              <div
                key={option.id}
                className={cn("space-y-2 px-3 py-2", selected && "bg-primary/5")}
              >
                <div className="flex items-start gap-2">
                  <label
                    className={cn(
                      "flex min-w-0 flex-1 items-start gap-3",
                      option.unavailable ? "cursor-default" : "cursor-pointer",
                    )}
                  >
                    <Checkbox
                      aria-label={option.title}
                      className="mt-0.5"
                      checked={selected}
                      disabled={disabled || option.unavailable}
                      onCheckedChange={() => toggleOne(option.id)}
                    />
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-sm font-medium" dir="auto">
                          {option.title}
                        </span>
                        {option.badge && (
                          <Badge variant="outline" size="sm">
                            {option.badge}
                          </Badge>
                        )}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        <MiddleTruncate value={option.detail} className="max-w-full" />
                      </span>
                      {option.meta && (
                        <span className="block text-xs text-muted-foreground">{option.meta}</span>
                      )}
                    </span>
                  </label>
                  {option.binding && onUnlink && (
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      disabled={disabled}
                      onClick={() => onUnlink(option.binding!)}
                    >{gt`Unlink project`}</Button>
                  )}
                </div>
                {renderDetails?.(option.id)}
              </div>
            );
          })
        ) : (
          <p className="px-3 py-3 text-sm text-muted-foreground">{gt`No matching projects.`}</p>
        )}
      </div>
    </div>
  );
}
