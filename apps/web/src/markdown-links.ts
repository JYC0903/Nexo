import { isLocalEditorFileUrl } from "@t3tools/contracts";
import {
  fileBasename,
  isAbsolutePath,
  isNetworkPath,
  isWindowsDrivePath,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import {
  inlineCodeFilePathCandidate,
  isRelativeFilePath,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
  resolveMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import {
  formatFilePathPosition,
  joinPath,
  parseFileUrlHref,
  splitFilePathPosition,
} from "@t3tools/shared/fileLinks";

import { formatWorkspaceRelativePath } from "./filePathDisplay";
import { isTerminalLinkActivation } from "./terminal-links";

export interface MarkdownFileLinkMeta {
  filePath: string;
  workspaceLookupPath: string | null;
  targetPath: string;
  displayPath: string;
  workspaceRelativePath: string | null;
  basename: string;
  line?: number;
  column?: number;
  endLine?: number;
}

export function shouldOpenMarkdownFileLinkInEditor(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey">,
  platform?: string,
): boolean {
  return isTerminalLinkActivation(event, platform);
}

export function rewriteMarkdownFileUriHref(href: string | undefined): string | null {
  if (!href) return null;
  const normalized = normalizeMarkdownLinkDestination(href);
  const target = parseFileUrlHref(normalized);
  if (!target) return null;
  const rewritten = `${target.path}${target.hash}`;
  // Only the scheme marks some host paths, like `/nix/store/x/bin/tool`, as files.
  return parseMarkdownFileLink(rewritten) || !parseMarkdownFileLink(normalized)
    ? rewritten
    : normalized;
}

const WINDOWS_DRIVE_PATH_REGEX = /^[A-Za-z]:[\\/]/;

export function normalizeMarkdownLinkHrefKey(href: string): string {
  const normalizedHref = normalizeMarkdownLinkDestination(href);
  const rewrittenHref = rewriteMarkdownFileUriHref(normalizedHref) ?? normalizedHref;
  return WINDOWS_DRIVE_PATH_REGEX.test(rewrittenHref)
    ? rewrittenHref.replaceAll("\\", "/")
    : rewrittenHref;
}

export function isLocalEditorFileHref(href: string): boolean {
  try {
    return isLocalEditorFileUrl(new URL(href));
  } catch {
    return false;
  }
}

// Every message resolves its links and code spans more than once while rendering.
const MAX_MEMOIZED = 4_000;
const inlineCodeMetas = new Map<string, MarkdownFileLinkMeta | null>();
const linkMetas = new Map<string, MarkdownFileLinkMeta | null>();

function memoized(
  cache: Map<string, MarkdownFileLinkMeta | null>,
  key: string,
  resolve: () => MarkdownFileLinkMeta | null,
): MarkdownFileLinkMeta | null {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  if (cache.size >= MAX_MEMOIZED) cache.clear();
  const meta = resolve();
  cache.set(key, meta);
  return meta;
}

export function resolveInlineCodeFileLinkMeta(
  codeText: string,
  cwd?: string,
  baseDir: string | undefined = cwd,
  homeDirectory?: string,
  syncedRoots?: readonly string[],
): MarkdownFileLinkMeta | null {
  const meta = memoized(
    inlineCodeMetas,
    `${cwd ?? ""}\u0000${baseDir ?? ""}\u0000${homeDirectory ?? ""}\u0000${codeText}`,
    () => resolveInlineCodeFileLinkMetaUncached(codeText, cwd, baseDir, homeDirectory),
  );
  return syncedFileLink(meta, cwd, syncedRoots);
}

function resolveInlineCodeFileLinkMetaUncached(
  codeText: string,
  cwd: string | undefined,
  baseDir: string | undefined,
  homeDirectory: string | undefined,
): MarkdownFileLinkMeta | null {
  const candidate = inlineCodeFilePathCandidate(codeText);
  if (candidate === null) return null;

  return resolveMarkdownFileLinkMeta(
    candidate,
    cwd,
    inlineCodePathNamesFromWorkspaceRoot(candidate, cwd, baseDir) ? cwd : baseDir,
    homeDirectory,
  );
}

function inlineCodePathNamesFromWorkspaceRoot(
  candidate: string,
  cwd: string | undefined,
  baseDir: string | undefined,
): boolean {
  if (!cwd || !baseDir || !isRelativeFilePath(candidate)) return false;
  if (/^(?:~|\.{1,2})\//.test(candidate)) return false;
  if (!splitFilePathPosition(candidate).path.includes("/")) return false;
  return workspaceRelativeFilePath(baseDir, cwd) !== null;
}

export function resolveMarkdownFileLinkMeta(
  href: string | undefined,
  cwd?: string,
  baseDir: string | undefined = cwd,
  homeDirectory?: string,
  syncedRoots?: readonly string[],
): MarkdownFileLinkMeta | null {
  if (href === undefined) return null;
  const meta = memoized(
    linkMetas,
    `${cwd ?? ""}\u0000${baseDir ?? ""}\u0000${homeDirectory ?? ""}\u0000${href}`,
    () => resolveMarkdownFileLinkMetaUncached(href, cwd, baseDir, homeDirectory),
  );
  return syncedFileLink(meta, cwd, syncedRoots);
}

function resolveMarkdownFileLinkMetaUncached(
  href: string | undefined,
  cwd: string | undefined,
  baseDir: string | undefined,
  homeDirectory: string | undefined,
): MarkdownFileLinkMeta | null {
  const resolved = resolveMarkdownFileLink(href, cwd, baseDir, homeDirectory);
  if (!resolved) return null;
  const {
    sourcePath,
    targetPath,
    position: { path, ...lines },
  } = resolved;
  return {
    filePath: path,
    targetPath,
    displayPath: formatWorkspaceRelativePath(targetPath, cwd),
    workspaceRelativePath: workspaceRelativeFilePath(path, cwd),
    basename: fileBasename(path),
    ...lines,
    workspaceLookupPath:
      !isAbsolutePath(sourcePath) &&
      baseDir !== undefined &&
      workspaceRelativeFilePath(baseDir, cwd) === "."
        ? sourcePath
        : null,
  };
}

// Map parsed file targets only. Rewriting Markdown would also change code samples,
// citation offsets and the message prefix compared on the next sync.
export function syncedFilePath(
  path: string,
  cwd: string | undefined,
  roots: readonly string[] | undefined,
) {
  if (
    !roots?.length ||
    !cwd ||
    !isAbsolutePath(path) ||
    isNetworkPath(path) ||
    isNetworkPath(cwd) ||
    workspaceRelativeFilePath(path, cwd) !== null
  )
    return path;
  for (const root of roots) {
    if (!isAbsolutePath(root) || isNetworkPath(root) || /^(?:[A-Za-z]:)?[\\/]*$/.test(root))
      continue;
    const relative = workspaceRelativeFilePath(path, root);
    if (
      !relative ||
      relative === "." ||
      /[\\:\0]/.test(relative) ||
      relative.split("/").some((part) => part === ".." || part === ".")
    )
      continue;
    return joinPath(cwd, relative, isWindowsDrivePath(cwd) ? "\\" : "/");
  }
  return path;
}

function syncedFileLink(
  meta: MarkdownFileLinkMeta | null,
  cwd: string | undefined,
  roots: readonly string[] | undefined,
): MarkdownFileLinkMeta | null {
  if (!meta || !roots?.length || meta.workspaceLookupPath !== null) return meta;
  const filePath = syncedFilePath(meta.filePath, cwd, roots);
  if (filePath === meta.filePath) return meta;
  const targetPath = formatFilePathPosition({ ...meta, path: filePath });
  return {
    ...meta,
    filePath,
    targetPath,
    displayPath: formatWorkspaceRelativePath(targetPath, cwd),
    workspaceRelativePath: workspaceRelativeFilePath(filePath, cwd),
    workspaceLookupPath: null,
  };
}
