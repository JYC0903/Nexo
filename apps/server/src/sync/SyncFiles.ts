// oxlint-disable effecttsgo/node-builtin-import -- No-follow file descriptors, exclusive links and read-only git subprocesses at the workspace boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { OssSyncError } from "@t3tools/contracts";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";
import { isSensitiveMemory } from "../memory/memoryText.ts";
import {
  serverGitConfigEnv,
  unsetInheritedRepositoryEnv,
  WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
} from "../vcs/VcsProcess.ts";
import { newSyncId, sha } from "./SyncArchive.ts";

type FileData = { path: string; data: Uint8Array };
const isSyncError = Schema.is(OssSyncError);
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
  for (let i = 0; i < data.length; i += 65536) {
    const text = data.toString("utf8", Math.max(i - 512, 0), i + 65536);
    if (isSensitiveMemory(text)) throw fail("sensitive");
  }
}

async function localIO<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (isSyncError(error)) throw error;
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
    for await (const { name } of await NodeFSP.opendir(current)) {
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

async function read(file: string, info: NodeFS.Stats, budget: number) {
  if (!info.isFile() || info.nlink !== 1) throw fail("invalid");
  if (info.size > budget) throw fail("size");
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  );
  try {
    await checkReal(file);
    if (!same(info, await handle.stat())) throw fail("busy");
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset);
      if (!bytesRead) throw fail("busy");
      offset += bytesRead;
    }
    if (!same(info, await handle.stat())) throw fail("busy");
    return data;
  } finally {
    await handle.close();
  }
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

async function publish(file: string, data: Uint8Array, previous?: NodeFS.Stats) {
  const parent = NodePath.dirname(file);
  const tmp = NodePath.join(parent, ".nexo-" + newSyncId());
  await checkReal(parent);
  const handle = await NodeFSP.open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await checkReal(parent);
    if (previous) {
      if (!same(previous, await NodeFSP.lstat(file))) throw fail("busy");
      await NodeFSP.rename(tmp, file);
    } else {
      // Publish a complete file without replacing a concurrent create.
      await NodeFSP.link(tmp, file);
    }
  } finally {
    await NodeFSP.rm(tmp, { force: true });
  }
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
