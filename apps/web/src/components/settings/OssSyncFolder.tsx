import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import { ensureBrowseDirectoryPath } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts";
import { isNetworkPath, resolvePastedPath } from "@t3tools/shared/path";
import { useGT } from "gt-react";
import { FolderIcon, FolderOpenIcon } from "lucide-react";
import { useState } from "react";

import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { resolveTrackedFolderInput } from "./trackedFolders.logic";

export function OssSyncFolder({
  environmentId,
  platform,
  label,
  value,
  onChange,
  disabled,
}: {
  environmentId: EnvironmentId;
  platform: string;
  label: string;
  value: string;
  onChange: (path: string) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const [query, setQuery] = useState<string | null>(null);
  const path = getFilesystemBrowsePath(
    query ?? "",
    platform,
    !disabled && !isNetworkPath(query?.trim() ?? ""),
  );
  const browse = useEnvironmentQuery(
    path.directoryPath
      ? filesystemEnvironment.browse({ environmentId, input: { partialPath: path.directoryPath } })
      : null,
  );
  const { visibleEntries, exactEntry } = filterFilesystemBrowseEntries(
    browse.data?.entries ?? [],
    path.filterQuery,
  );
  const choice = resolveTrackedFolderInput({
    query: query ?? "",
    listedDirectoryPath: browse.data?.parentPath ?? null,
    exactEntryPath: exactEntry?.fullPath ?? null,
    platform,
  });
  return (
    <div className="flex min-w-0 items-center gap-2">
      <div className="min-w-0 flex-1">
        <Input
          size="sm"
          aria-label={label}
          placeholder={gt`Folder path`}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          value={value}
          onChange={(event) => onChange(resolvePastedPath(value, event.currentTarget.value))}
        />
      </div>
      <Button
        size="sm"
        variant="outline"
        aria-label={gt`Browse folders`}
        disabled={disabled}
        onClick={() => setQuery(value || "~/")}
      >
        <FolderOpenIcon />
      </Button>
      {query !== null && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setQuery(null);
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>{label}</DialogTitle>
              <Input
                aria-label={gt`Folder path`}
                autoComplete="off"
                spellCheck={false}
                value={query}
                onChange={(event) => setQuery(resolvePastedPath(query, event.currentTarget.value))}
              />
            </DialogHeader>
            <DialogPanel>
              <div className="flex max-h-72 min-h-32 flex-col overflow-y-auto">
                {path.canBrowseUp && path.parentPath && (
                  <Button size="sm" variant="ghost" onClick={() => setQuery(path.parentPath)}>
                    <FolderIcon />
                    <span className="flex-1 text-start">..</span>
                  </Button>
                )}
                {visibleEntries.map((entry) => (
                  <Button
                    key={entry.fullPath}
                    size="sm"
                    variant="ghost"
                    onClick={() => setQuery(ensureBrowseDirectoryPath(entry.fullPath))}
                  >
                    <FolderIcon />
                    <span className="min-w-0 flex-1 truncate text-start" dir="auto">
                      {entry.name}
                    </span>
                  </Button>
                ))}
                {browse.isPending && (
                  <p
                    role="status"
                    className="text-sm text-muted-foreground"
                  >{gt`Loading folders…`}</p>
                )}
                {browse.error && (
                  <p role="alert" className="text-sm text-destructive">
                    {browse.error}
                  </p>
                )}
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" onClick={() => setQuery(null)}>{gt`Cancel`}</Button>
              <Button
                disabled={disabled || !choice || isNetworkPath(choice.path)}
                onClick={() => {
                  if (choice) onChange(choice.path);
                  setQuery(null);
                }}
              >{gt`Select folder`}</Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </div>
  );
}
