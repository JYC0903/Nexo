// oxlint-disable effecttsgo/node-builtin-import -- No-follow file descriptors, exclusive links and read-only git subprocesses at the workspace boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";
import { OssSyncError } from "@t3tools/contracts";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";
import { containsSensitiveText } from "../memory/memoryText.ts";
import {
  serverGitConfigEnv,
  unsetInheritedRepositoryEnv,
  WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
} from "../vcs/VcsProcess.ts";
import { OssStoreError } from "./OssStore.ts";
import { newSyncId, sha } from "./SyncArchive.ts";

type FileData = { path: string; data: Uint8Array };
const isSyncError = Schema.is(OssSyncError);
const isStoreError = Schema.is(OssStoreError);
const fail = (reason: OssSyncError["reason"]) => new OssSyncError({ reason });
const maxBytes = 64 * 1024 * 1024;
const textFile = /\.(?:md|markdown|txt|csv|tsv)$/i;
const documentFile = /\.(?:pdf|docx|xlsx|pptx|odt|ods|odp|png|jpe?g|gif|webp)$/i;
const supported = (name: string) => textFile.test(name) || documentFile.test(name);
const excluded =
  /^(?:node_modules|build|dist|target|coverage|vendor|cache|logs?|__pycache__|agents\.md|claude\.md|gemini\.md|skill\.md|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;
const sensitive =
  /password|passwd|credential|secret|token|cookie|(?:api|access|private|recovery)[ _-]?key|id_(?:rsa|ed25519)|密码|口令|密钥|令牌/i;
const safeName = (part: string) =>
  !!part &&
  part.isWellFormed() &&
  !/^[.~ ]|[. ]$|[\p{Cc}\p{Cf}<>:"|?*\\/]|\.nexo-conflict-/iu.test(part) &&
  !excluded.test(part) &&
  !sensitive.test(part);

const fold = (name: string) => name.normalize("NFC").toUpperCase();
const valid = (relative: string) => relative.length <= 1024 && relative.split("/").every(safeName);

function checkContent(file: FileData, secrets: readonly string[] = []) {
  if (file.data.length > maxBytes) throw fail("size");
  const data = Buffer.from(file.data.buffer, file.data.byteOffset, file.data.byteLength);
  if (secrets.some((s) => s && (data.includes(s) || file.path.includes(s))))
    throw fail("sensitive");
  if (!textFile.test(file.path)) return;
  const scan = projectTextScanner();
  for (let i = 0; i < data.length; i += 65536) {
    scan(data.subarray(i, i + 65536));
  }
  scan();
}

async function localIO<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (isSyncError(error) || isStoreError(error)) throw error;
    throw fail("storage");
  }
}

function git(cwd: string, args: string[]) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Inherit the server's git executable resolution, not its repository selectors.
  const { env, platform } = process;
  return new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      [
        "--no-optional-locks",
        ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        cwd,
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...env,
          ...unsetInheritedRepositoryEnv(env, platform),
          ...serverGitConfigEnv(env, platform),
          LC_ALL: "C",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
      (error, stdout, stderr) => {
        if (!error) resolve(stdout);
        else if (stderr.startsWith("fatal: not a git repository")) resolve("");
        else reject(fail("storage"));
      },
    );
  });
}

export async function gitState(root: string): Promise<string> {
  return localIO(async () => {
    if (!NodePath.isAbsolute(root) || isNetworkPath(root)) throw fail("invalid");
    const info = await stat(root);
    if (!info) return "";
    if (!info.isDirectory()) throw fail("invalid");
    const out = await git(root, [
      "status",
      "--porcelain=v2",
      "--branch",
      "--no-ahead-behind",
      "--no-renames",
      "--ignore-submodules=all",
    ]);
    const branch = /^# branch.head (.+)$/m.exec(out)?.[1];
    const head = /^# branch.oid (.+)$/m.exec(out)?.[1];
    return branch && head ? branch + " " + head + (/^[12?u] /m.test(out) ? " dirty" : "") : "";
  });
}

async function tracked(root: string, dirs: readonly string[]) {
  const out = await git(root, [
    "ls-files",
    "--cached",
    "-z",
    "--",
    ...dirs.map((d) => ":(literal,icase)" + d),
  ]);
  return new Set(out.split("\0").map(fold));
}

async function stat(file: string) {
  try {
    return await NodeFSP.lstat(file);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

async function workspace(root: string, directories: readonly string[]) {
  const scopes = directories.map((d) => d.replace(/\/+$/, ""));
  if (!NodePath.isAbsolute(root) || isNetworkPath(root) || !scopes.every(valid))
    throw fail("invalid");
  if (!(await stat(root))?.isDirectory()) throw fail("invalid");
  return { base: await NodeFSP.realpath(root), scopes };
}

// Check each segment, including on case-sensitive hosts, before reading or creating anything below it.
async function target(base: string, relative: string, create: boolean) {
  const parts = relative.split("/");
  let current = base;
  for (const [i, part] of parts.entries()) {
    let match: string | undefined;
    const key = fold(part);
    for (const name of await NodeFSP.readdir(current)) {
      if (fold(name) !== key) continue;
      if (match || name.normalize() !== part.normalize()) throw fail("conflict");
      match = name;
    }
    current = NodePath.join(current, match ?? part);
    const info = await stat(current);
    if (info?.isSymbolicLink()) throw fail("invalid");
    if (i === parts.length - 1) return current;
    if (!info && !create) return undefined;
    if (!info) await NodeFSP.mkdir(current, { mode: 0o700 });
    else if (!info.isDirectory()) throw fail("invalid");
    if (await stat(NodePath.join(current, ".git"))) throw fail("invalid");
  }
  throw fail("invalid");
}

async function checkReal(file: string) {
  if ((await NodeFSP.realpath(file)).normalize() !== file.normalize()) throw fail("invalid");
}
const same = (a: NodeFS.Stats, b: NodeFS.Stats) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.ctimeMs === b.ctimeMs &&
  a.mtimeMs === b.mtimeMs;

async function* readChunks(file: string, info: NodeFS.Stats, chunkSize: number) {
  if (!info.isFile() || info.nlink !== 1) throw fail("invalid");
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  );
  try {
    await checkReal(file);
    if (!same(info, await handle.stat())) throw fail("busy");
    for (let start = 0; start < info.size; start += chunkSize) {
      const data = Buffer.alloc(Math.min(info.size - start, chunkSize));
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset);
        if (!bytesRead) throw fail("busy");
        offset += bytesRead;
      }
      yield data;
    }
    if (!same(info, await handle.stat()) || !same(info, await NodeFSP.lstat(file)))
      throw fail("busy");
  } finally {
    await handle.close();
  }
}

async function read(file: string, info: NodeFS.Stats, budget: number) {
  if (info.size > budget) throw fail("size");
  let result = Buffer.alloc(0);
  for await (const data of readChunks(file, info, budget)) result = data;
  return result;
}

export async function scanFiles(
  root: string,
  directories: readonly string[],
  secrets: readonly string[] = [],
): Promise<FileData[]> {
  if (!directories.length) return [];
  return localIO(async () => {
    const { base, scopes } = await workspace(root, directories);
    const versioned = await tracked(base, scopes);
    const files: FileData[] = [];
    const seen = new Map<string, string>();
    let remaining = maxBytes;
    async function walk(file: string, relative: string) {
      const key = fold(relative);
      if (versioned.has(key)) return;
      if (seen.has(key)) {
        if (seen.get(key) !== file) throw fail("conflict");
        return;
      }
      seen.set(key, file);
      if (seen.size > 8192 || relative.length > 1024) throw fail("size");
      const info = await stat(file);
      if (info?.isDirectory()) {
        await checkReal(file);
        if (await stat(NodePath.join(file, ".git"))) return;
        const names: string[] = [];
        for await (const { name } of await NodeFSP.opendir(file)) {
          if (!safeName(name)) continue;
          names.push(name);
          if (names.length > 8192) throw fail("size");
        }
        for (const name of names.sort()) {
          await walk(NodePath.join(file, name), relative + "/" + name.normalize());
        }
      } else if (info?.isFile() && info.nlink === 1 && supported(relative)) {
        const data = await read(file, info, remaining);
        remaining -= data.length;
        const entry = { path: relative, data };
        checkContent(entry, secrets);
        files.push(entry);
      }
    }
    for (const scope of scopes) {
      const file = await target(base, scope, false);
      if (file) await walk(file, scope);
    }
    return files;
  });
}

async function stage<T>(
  parent: string,
  chunks: AsyncIterable<Uint8Array> | readonly Uint8Array[],
  commit: (tmp: string, digest: string) => Promise<T>,
) {
  const tmp = NodePath.join(parent, ".nexo-" + newSyncId());
  await checkReal(parent);
  const handle = await NodeFSP.open(tmp, "wx", 0o600);
  const hash = NodeCrypto.createHash("sha256");
  try {
    try {
      for await (const data of chunks) {
        hash.update(data);
        await handle.writeFile(data);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await checkReal(parent);
    return await commit(tmp, hash.digest("hex"));
  } finally {
    await NodeFSP.rm(tmp, { force: true });
  }
}

async function commitStaged(tmp: string, file: string, previous?: NodeFS.Stats) {
  if (previous) {
    if (!same(previous, await NodeFSP.lstat(file))) throw fail("busy");
    await NodeFSP.rename(tmp, file);
  } else {
    // Publish a complete file without replacing a concurrent create.
    await NodeFSP.link(tmp, file);
  }
}

async function publish(file: string, data: Uint8Array, previous?: NodeFS.Stats) {
  return stage(NodePath.dirname(file), [data], (tmp) => commitStaged(tmp, file, previous));
}

export async function restoreFile(
  root: string,
  directories: readonly string[],
  file: FileData,
  previous?: string,
): Promise<"ok" | "conflict"> {
  return localIO(async () => {
    const { base, scopes } = await workspace(root, directories);
    const name = file.path;
    if (
      !valid(name) ||
      !supported(name) ||
      !scopes.some((s) => name === s || name.startsWith(s + "/"))
    )
      throw fail("invalid");
    checkContent(file);
    const ext = NodePath.extname(name);
    const digest = sha(file.data);
    const copy = name.slice(0, -ext.length) + ".nexo-conflict-" + digest.slice(0, 12) + ext;
    const versioned = await tracked(base, [name, copy]);
    if (versioned.has(fold(name))) throw fail("invalid");
    const dest = await target(base, name, true);
    if (!dest) throw fail("invalid");
    const info = await stat(dest);
    if (info) {
      const present = sha(await read(dest, info, maxBytes));
      if (present === digest) return "ok";
      if (present !== previous) {
        if (versioned.has(fold(copy))) throw fail("conflict");
        const sibling = await target(base, copy, true);
        if (!sibling) throw fail("invalid");
        const existing = await stat(sibling);
        if (!existing) await publish(sibling, file.data);
        else if (sha(await read(sibling, existing, maxBytes)) !== digest) throw fail("conflict");
        return "conflict";
      }
    }
    await publish(dest, file.data, info);
    return "ok";
  });
}

const projectChunkSize = 8 * 1024 * 1024;
const projectLimits = { files: 4096, bytes: 512 * 1024 * 1024, entries: 8192 };
// Even a confirmed scan must bound the in-memory index and the subsequent file reads.
const maxProjectEntries = 65_536;
const maxProjectBytes = 32 * 1024 ** 3;

function projectOverLimit(files: number, bytes: number, entries: number) {
  const limits = projectLimits;
  if (files <= limits.files && bytes <= limits.bytes && entries <= limits.entries) return undefined;
  return {
    ...(files > limits.files && { files: { actual: files, limit: limits.files } }),
    ...(bytes > limits.bytes && { bytes: { actual: bytes, limit: limits.bytes } }),
    ...(entries > limits.entries && { entries: { actual: entries, limit: limits.entries } }),
  };
}

const projectTextFile = /\.(?:md|markdown|txt|csv|tsv)$/i;
const systemMetadata = /^(?:\.DS_Store|Thumbs\.db)$/i;
const projectExcluded =
  /^(?:\.git|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|\.nexo-[a-f0-9]{32})$|\.(?:pem|p12|pfx|key|jks|keystore)$|\.nexo-conflict-/i;
const buildOutput =
  /^(?:node_modules|dist|target|build|vendor|coverage|__pycache__|\.venv|venv|\.cache|\.gradle|\.next|\.nuxt|\.turbo|\.pnpm-store|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.eslintcache|\.parcel-cache|\.tox)$/i;
const portable = (part: string) =>
  !!part &&
  part.isWellFormed() &&
  !/[. ]$|[\p{Cc}<>:"|?*\\/]|^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(
    part,
  ) &&
  !projectExcluded.test(part) &&
  !systemMetadata.test(part);

async function gitIndex(base: string) {
  // A non-code project can run on a machine without Git.
  let dir = base;
  while (!(await stat(NodePath.join(dir, ".git")))) {
    const parent = NodePath.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  const [inside, name] = (
    await git(base, [
      "-c",
      "core.quotePath=false",
      "rev-parse",
      "--is-inside-work-tree",
      "--git-path",
      "index",
    ])
  ).split(/\r?\n/);
  if (inside !== "true" || !name || isNetworkPath(name)) throw fail("invalid");
  const index = NodePath.resolve(base, name);
  const before = await stat(index);
  return async () => {
    const now = await stat(index);
    if (before ? !now || !same(before, now) : now) throw fail("busy");
  };
}

async function fileDigest(file: string, info: NodeFS.Stats) {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of readChunks(file, info, projectChunkSize)) hash.update(chunk);
  return hash.digest("hex");
}

const rolloutUuid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i.source;
const rolloutReference = new RegExp(
  String.raw`(?<![\w+=-])rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-${rolloutUuid}(?:_${rolloutUuid})?\.jsonl(?:\.zst)?(?![\w+=-]|\.\w)`,
  "gi",
);

const publicMediaReference =
  /https:\/\/(?:unsplash\.com\/photos\/(?:[a-z]{1,20}-){3,20}[\w-]{11}|mixkit\.co\/free-stock-video\/(?:[a-z]{1,20}-){3,20}\d{3,9}\/|help\.pexels\.com\/hc\/en-us\/articles\/\d{6,16}(?:-[a-zA-Z]{1,20}){3,20})(?![\w+=-])/g;
const separatorLine = /^[ \t]{0,8}(?:\/?\* )?(?:-{40,256}|={40,256})[ \t]{0,8}\r?$/gm;
const unfinishedReference =
  /(?:rollout-[\w.-]{0,112}|https:\/\/[\w./-]{0,480}|(?:^|\n)[ \t]{0,8}(?:\/?\* )?(?:-{1,256}|={1,256})[ \t]{0,8}\r?)$/i;

function projectTextScanner() {
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  let tail = "";
  return (chunk?: Uint8Array) => {
    const text = tail + (chunk ? decoder.write(chunk) : decoder.end());
    // Wait for the right boundary before classifying a reference split across chunks.
    const partial = chunk ? (unfinishedReference.exec(text.slice(-512))?.[0] ?? "") : "";
    const complete = text.slice(0, text.length - partial.length);
    const checked = complete.replace(rolloutReference, "rollout.jsonl");
    // Only the long-token heuristic ignores these references. Check explicit credentials verbatim.
    const tokens = checked
      .replace(publicMediaReference, "reference")
      .replace(separatorLine, "rule");
    if (containsSensitiveText(checked, tokens)) throw fail("sensitive");
    tail = tokens.slice(-512) + partial;
    return partial.length;
  };
}

async function* scannedProjectText<T extends Uint8Array>(path: string, chunks: AsyncIterable<T>) {
  if (!projectTextFile.test(path)) return yield* chunks;
  const scan = projectTextScanner();
  const pending: T[] = [];
  let buffered = 0;
  for await (const chunk of chunks) {
    const deferred = scan(chunk);
    pending.push(chunk);
    buffered += chunk.byteLength;
    while (pending.length && buffered - pending[0]!.byteLength >= deferred) {
      const ready = pending.shift()!;
      buffered -= ready.byteLength;
      yield ready;
    }
  }
  scan();
  yield* pending;
}

type ProjectFile = { path: string; size: number };
export async function projectFiles(
  root: string,
  mode: "auto" | "git" | "full",
  nestedRoots: readonly string[],
  direction: "upload" | "download" = "download",
) {
  return localIO(async () => {
    const { base } = await workspace(root, []);
    const checkIndex = await gitIndex(base);
    if (mode === "git" && !checkIndex) throw fail("invalid");
    const selected: "git" | "full" = mode === "auto" ? (checkIndex ? "git" : "full") : mode;
    // Git projects keep code and generated artifacts in Git; only conversations and memories sync.
    const gitOnly = selected === "git";
    const blocked = gitOnly
      ? new Set<string>()
      : checkIndex
        ? await tracked(base, [])
        : new Set<string>();
    if (!gitOnly)
      for (const nested of nestedRoots) {
        if (!NodePath.isAbsolute(nested) || isNetworkPath(nested)) continue;
        // A project may be registered through an alias, or its folder may not exist yet.
        const canonical = await NodeFSP.realpath(nested).catch(() => nested);
        for (const [parent, child] of [
          [root, nested],
          [base, nested],
          [base, canonical],
        ] as const) {
          const relative = NodePath.relative(
            fold(NodePath.resolve(parent)),
            fold(NodePath.resolve(child)),
          );
          if (
            relative &&
            relative !== ".." &&
            !relative.startsWith(".." + NodePath.sep) &&
            !NodePath.isAbsolute(relative)
          )
            blocked.add(relative.split(NodePath.sep).join("/"));
        }
      }
    // Dependency and build directories are never project materials, even without Git.
    const allowed = (name: string) => portable(name) && !buildOutput.test(name);
    function accepts(path: string) {
      if (gitOnly) return false;
      let key = "";
      for (const part of path.split("/")) {
        if (!allowed(part)) return false;
        key = key ? key + "/" + fold(part) : fold(part);
        if (blocked.has(key)) return false;
      }
      return true;
    }
    const sources = new Map<string, { file: string; info: NodeFS.Stats }>();
    const entries: Array<ProjectFile & { mtimeMs: number; ctimeMs: number }> = [];
    const emptyDirectories: string[] = [];
    let totalBytes = 0;
    let visited = 0;
    async function walk(directory: string, prefix: string) {
      await checkReal(directory);
      const names = await NodeFSP.readdir(directory);
      if (prefix && names.every((name) => systemMetadata.test(name)))
        emptyDirectories.push(prefix.slice(0, -1));
      const seen = new Set<string>();
      for (const name of names.sort()) {
        if (!allowed(name)) continue;
        if (++visited > maxProjectEntries) throw fail("size");
        const path = prefix + name.normalize();
        if (path.length > 1024) throw fail("size");
        const key = fold(path);
        if (seen.has(key)) throw fail("conflict");
        seen.add(key);
        if (blocked.has(key)) continue;
        const file = NodePath.join(directory, name);
        const info = await stat(file);
        if (!info) throw fail("busy");
        if (info.isDirectory() && !(await stat(NodePath.join(file, ".git")))) {
          await walk(file, path + "/");
        } else if (info.isFile() && info.nlink === 1) {
          if (totalBytes + info.size > maxProjectBytes) throw fail("size");
          totalBytes += info.size;
          entries.push({ path, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs });
          sources.set(path, { file, info });
        } else {
          blocked.add(key);
        }
      }
    }
    async function verifyIndex() {
      if (checkIndex) await checkIndex();
      else if (await stat(NodePath.join(base, ".git"))) throw fail("busy");
    }
    if (!gitOnly) {
      await walk(base, "");
      await verifyIndex();
    }
    async function destination(path: string) {
      if (!accepts(path)) throw fail("invalid");
      await verifyIndex();
      const dest = await target(base, path, true);
      if (!dest) throw fail("invalid");
      return dest;
    }
    async function mkdir(path: string) {
      return localIO(async () => {
        const dir = await destination(path);
        const info = await stat(dir);
        if (!info) await NodeFSP.mkdir(dir, { mode: 0o700 });
        else if (!info.isDirectory()) throw fail("conflict");
        await checkReal(dir);
        if (await stat(NodePath.join(dir, ".git"))) throw fail("invalid");
      });
    }
    async function* readEntry(entry: ProjectFile) {
      const source = sources.get(entry.path);
      if (!source || entry.size !== source.info.size) throw fail("invalid");
      try {
        await verifyIndex();
        const chunks = readChunks(source.file, source.info, projectChunkSize);
        yield* direction === "upload" ? chunks : scannedProjectText(entry.path, chunks);
        await verifyIndex();
      } catch (error) {
        if (isSyncError(error)) throw error;
        throw fail("storage");
      }
    }
    async function restore(
      path: string,
      chunks: AsyncIterable<Uint8Array>,
      previous?: string,
      overwrite = false,
    ): Promise<"written" | "conflict" | "unchanged"> {
      return localIO(async () => {
        const dest = await destination(path);
        return stage(
          NodePath.dirname(dest),
          scannedProjectText(path, chunks),
          async (tmp, digest) => {
            const info = await stat(dest);
            if (info) {
              const present = await fileDigest(dest, info);
              if (present === digest) return "unchanged";
              if (present !== previous) {
                const ext = NodePath.extname(path);
                const copy =
                  path.slice(0, path.length - ext.length) +
                  ".nexo-conflict-" +
                  (overwrite ? present : digest).slice(0, 12) +
                  ext;
                if (blocked.has(fold(copy))) throw fail("conflict");
                const sibling = await target(base, copy, true);
                if (!sibling) throw fail("invalid");
                const existing = await stat(sibling);
                await verifyIndex();
                if (overwrite) {
                  // Keep the local version as the conflict copy, then replace it with cloud content.
                  if (!existing) await NodeFSP.rename(dest, sibling);
                  else if ((await fileDigest(sibling, existing)) !== present)
                    throw fail("conflict");
                  else await NodeFSP.unlink(dest);
                  await NodeFSP.rename(tmp, dest);
                  return "conflict";
                }
                if (!existing) await commitStaged(tmp, sibling);
                else if ((await fileDigest(sibling, existing)) !== digest) throw fail("conflict");
                return "conflict";
              }
            }
            await verifyIndex();
            await commitStaged(tmp, dest, info);
            return "written";
          },
        );
      });
    }
    async function retire(path: string) {
      return localIO(async () => {
        const dest = await destination(path);
        const info = await stat(dest);
        if (!info) return;
        if (!info.isFile() || info.nlink !== 1) throw fail("invalid");
        const digest = await fileDigest(dest, info);
        const ext = NodePath.extname(path);
        const copy =
          path.slice(0, path.length - ext.length) + ".nexo-conflict-" + digest.slice(0, 12) + ext;
        if (blocked.has(fold(copy))) throw fail("conflict");
        const sibling = await target(base, copy, true);
        if (!sibling) throw fail("invalid");
        const existing = await stat(sibling);
        await verifyIndex();
        if (!existing) await NodeFSP.rename(dest, sibling);
        else if ((await fileDigest(sibling, existing)) === digest) await NodeFSP.unlink(dest);
        else throw fail("conflict");
      });
    }
    async function removeEmptyDirectory(path: string) {
      return localIO(async () => {
        const dest = await target(base, path, false);
        if (!dest) return;
        const info = await stat(dest);
        if (!info || !info.isDirectory()) return;
        await verifyIndex();
        if ((await NodeFSP.readdir(dest)).length) return;
        await NodeFSP.rmdir(dest);
      });
    }
    return {
      mode: selected,
      entries,
      emptyDirectories,
      overLimit: projectOverLimit(entries.length, totalBytes, visited),
      accepts,
      read: readEntry,
      restore,
      retire,
      removeEmptyDirectory,
      mkdir,
    };
  });
}
