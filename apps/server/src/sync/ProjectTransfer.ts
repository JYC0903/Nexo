// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stream file checksums without retaining large media in memory.
import * as NodeCrypto from "node:crypto";
import { OssSyncError, type OssProjectProgress, type ProjectId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ProjectData, projectArchive } from "./ProjectArchive.ts";
import { syncMessage, syncNote, type SyncMessage } from "./SyncArchive.ts";
import type { projectFiles } from "./SyncFiles.ts";

type Files = Awaited<ReturnType<typeof projectFiles>>;
type FileRecord = ProjectData["files"][number];
type Conversation = ProjectData["threads"][number];
type Archive = ReturnType<typeof projectArchive>;
const bad = () => new OssSyncError({ reason: "response" });
const decodeNotes = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(syncNote)));
const decodePage = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(syncMessage)));
export const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
const memoryPath = "记忆/项目.json";

export async function digestLocalFile(
  local: Files,
  entry: Files["entries"][number],
): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of local.read(entry)) hash.update(chunk);
  return hash.digest("hex");
}

export function projectTransfer(
  archive: Archive,
  id: string,
  title: string,
  credentials: readonly string[],
  report?: (progress: OssProjectProgress) => void,
  projectId?: ProjectId,
) {
  function progress(
    phase: OssProjectProgress["phase"],
    current: number,
    total: number,
    item: string,
  ) {
    if (projectId) report?.({ projectId, phase, current, total, item });
  }
  const get = (path: string, hash: string) => archive.get(id, title, path, hash);
  const put = (path: string, bytes: Uint8Array) => archive.put(id, title, path, bytes);
  async function notes(hash: string) {
    const result = decodeNotes((await get(memoryPath, hash)).toString());
    if (Option.isNone(result) || result.value.some((note) => note.scope !== "project")) throw bad();
    return result.value;
  }
  async function messages(thread: Conversation, local: readonly SyncMessage[]) {
    const rows: SyncMessage[] = [];
    if (!thread.messages) throw bad();
    for (const digest of thread.pages) {
      const part = local.slice(rows.length, rows.length + 32);
      if (archive.hash(encode(part)) === digest) rows.push(...part);
      else {
        const decoded = decodePage((await get("会话/" + thread.id, digest)).toString());
        if (
          Option.isNone(decoded) ||
          decoded.value.length !== Math.min(32, thread.messages - rows.length)
        )
          throw bad();
        rows.push(...decoded.value);
      }
    }
    if (rows.length !== thread.messages) throw bad();
    return rows;
  }

  async function writeThread(
    key: string,
    name: string,
    rows: readonly SyncMessage[],
    previous?: Conversation,
  ) {
    const pages: string[] = [];
    const known = new Set(previous?.pages);
    for (let i = 0; i < rows.length; i += 32) {
      const bytes = encode(rows.slice(i, i + 32));
      const hash = archive.hash(bytes);
      pages.push(known.has(hash) ? hash : await put("会话/" + key, bytes));
    }
    return { id: key, title: name, pages, messages: rows.length };
  }

  async function* chunks(file: FileRecord) {
    const digest = NodeCrypto.createHash("sha256");
    let remaining = file.size;
    for (const hash of file.chunks) {
      const bytes = await get("文件/" + file.path, hash);
      if (bytes.length !== Math.min(remaining, 8 * 1024 * 1024)) throw bad();
      if (credentials.some((key) => key && bytes.includes(key)))
        throw new OssSyncError({ reason: "sensitive" });
      remaining -= bytes.length;
      digest.update(bytes);
      yield bytes;
    }
    if (remaining || digest.digest("hex") !== file.sha) throw bad();
  }

  async function planFiles(
    local: Files,
    remote: ProjectData | undefined,
    base: ProjectData | undefined,
    direction: "upload" | "download",
  ) {
    const prior = new Map(base?.files.map((f) => [f.path, f.sha]));
    const cloud = new Map(remote?.files.map((f) => [f.path, f]));
    const entries = new Map(local.entries.map((f) => [f.path, f]));
    // Reject cross-device spelling and file/directory collisions before writing anything.
    const paths = new Map<string, { path: string; file: boolean }>();
    function register(path: string, file: boolean) {
      const key = path.toUpperCase();
      const known = paths.get(key);
      if (known) {
        if (known.path !== path || known.file !== file)
          throw new OssSyncError({ reason: "conflict" });
        return;
      }
      paths.set(key, { path, file });
      const end = path.lastIndexOf("/");
      if (end >= 0) register(path.slice(0, end), false);
    }
    for (const path of entries.keys()) register(path, true);
    for (const path of local.emptyDirectories) register(path, false);
    for (const path of cloud.keys()) if (local.accepts(path)) register(path, true);
    for (const path of remote?.emptyDirectories ?? [])
      if (local.accepts(path)) register(path, false);
    const uploads: typeof local.entries = [];
    const downloads: { file: FileRecord; previous?: string }[] = [];
    const conflictPaths: string[] = [];
    let conflicts = 0;
    let count = 0;
    let bytes = 0;
    const checksums = new Map<string, string>();
    let scanned = 0;
    for (const entry of entries.values()) {
      if (!local.accepts(entry.path)) continue;
      count++;
      bytes += entry.size;
      if (direction === "upload") {
        const current = cloud.get(entry.path);
        if (current) {
          const hash = NodeCrypto.createHash("sha256");
          for await (const chunk of local.read(entry)) hash.update(chunk);
          const digest = hash.digest("hex");
          checksums.set(entry.path, digest);
          if (digest === current.sha) continue;
          bytes += entry.size - current.size;
        }
        uploads.push(entry);
      }
    }
    if (direction === "download") {
      for (const file of cloud.values()) {
        progress("scan", ++scanned, cloud.size, file.path);
        if (!local.accepts(file.path)) continue;
        const here = entries.get(file.path);
        count++;
        bytes += file.size;
        if (!here) {
          downloads.push({ file });
          continue;
        }
        const hash = NodeCrypto.createHash("sha256");
        for await (const chunk of local.read(here)) hash.update(chunk);
        const digest = hash.digest("hex");
        checksums.set(file.path, digest);
        if (digest === file.sha) continue;
        const before = prior.get(file.path);
        if (digest === before) {
          downloads.push({ file, previous: before });
          continue;
        }
        conflicts++;
        if (conflictPaths.length < 32) conflictPaths.push(file.path);
        downloads.push({ file });
      }
    }
    const directories = new Set(
      direction === "download"
        ? (remote?.emptyDirectories ?? [])
        : [...local.emptyDirectories, ...(remote?.emptyDirectories ?? [])],
    );
    const finalPaths =
      direction === "download"
        ? [...directories, ...cloud.keys()]
        : [...directories, ...entries.keys()];
    for (const path of finalPaths) {
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
        directories.delete(path.slice(0, i));
    }
    async function apply() {
      for (const [index, entry] of uploads.entries()) {
        progress("upload", index + 1, uploads.length, entry.path);
        const hash = NodeCrypto.createHash("sha256");
        const parts: string[] = [];
        const known = new Set(cloud.get(entry.path)?.chunks);
        const overlap = Math.max(...credentials.map((c) => Buffer.byteLength(c))) - 1;
        let tail = Buffer.alloc(0);
        for await (const chunk of local.read(entry)) {
          const boundary = Buffer.concat([tail, chunk.subarray(0, overlap)]);
          if (credentials.some((key) => chunk.includes(key) || boundary.includes(key)))
            throw new OssSyncError({ reason: "sensitive" });
          tail = Buffer.from(chunk.subarray(-overlap));
          hash.update(chunk);
          const digest = archive.hash(chunk);
          parts.push(known.has(digest) ? digest : await put("文件/" + entry.path, chunk));
        }
        const sha = hash.digest("hex");
        if (checksums.has(entry.path) && checksums.get(entry.path) !== sha)
          throw new OssSyncError({ reason: "busy" });
        cloud.set(entry.path, { path: entry.path, size: entry.size, chunks: parts, sha });
      }
      for (const path of directories) if (local.accepts(path)) await local.mkdir(path);
      for (const [index, { file, previous }] of downloads.entries()) {
        progress("download", index + 1, downloads.length, file.path);
        const result = await local.restore(file.path, chunks(file), previous);
        if (result === "conflict" && (previous || !entries.has(file.path)))
          throw new OssSyncError({ reason: "conflict" });
      }
      const files = direction === "download" ? [...cloud.values()] : [...cloud.values()];
      return { files, emptyDirectories: [...directories].sort() };
    }
    return {
      count,
      bytes,
      conflicts,
      conflictPaths,
      apply,
      downloads: downloads.length,
      uploads: uploads.length,
      signature: archive.hash(
        encode([
          [...checksums],
          downloads.map(({ file }) => file.path),
          [...directories].filter(local.accepts),
        ]),
      ),
    };
  }
  return {
    notes,
    messages,
    writeThread,
    planFiles,
    writeNotes: (bytes: Uint8Array) => put(memoryPath, bytes),
  };
}
