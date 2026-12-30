// oxlint-disable effecttsgo/node-builtin-import -- Stream file checksums and attachment chunks without retaining large media in memory.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  OssSyncError,
  type ChatAttachment,
  type OssProjectProgress,
  type ProjectId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import type { AttachmentBlob, ProjectData, projectArchive } from "./ProjectArchive.ts";
import { syncMessage, syncNote, type SyncMessage } from "./SyncArchive.ts";
import type { projectFiles } from "./SyncFiles.ts";

type Files = Awaited<ReturnType<typeof projectFiles>>;
type FileRecord = ProjectData["files"][number];
type Conversation = ProjectData["threads"][number];
type Archive = ReturnType<typeof projectArchive>;
const bad = () => new OssSyncError({ reason: "response" });
const conflict = () => new OssSyncError({ reason: "conflict" });
const busy = () => new OssSyncError({ reason: "busy" });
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
  report?: (progress: OssProjectProgress) => void,
  projectId?: ProjectId,
  attachmentsDir = "",
  direction: "upload" | "download" = "upload",
) {
  // Transfer bytes are counted at the storage boundary so progress and speed cover
  // encrypted objects and attachment chunks alike.
  const meter = { bytes: 0, transferred: 0, totalBytes: 0, counting: false };
  let reporter = report;
  let last:
    | { phase: OssProjectProgress["phase"]; current: number; total: number; item: string }
    | undefined;
  let lastEmit = 0;
  function emit() {
    if (!projectId || !last) return;
    lastEmit = performance.now();
    const extra =
      meter.counting && (last.phase === "upload" || last.phase === "download")
        ? { bytes: meter.bytes, transferredBytes: meter.transferred, totalBytes: meter.totalBytes }
        : {};
    reporter?.({
      projectId,
      phase: last.phase,
      current: last.current,
      total: last.total,
      item: last.item,
      ...extra,
    });
  }
  function progress(
    phase: OssProjectProgress["phase"],
    current: number,
    total: number,
    item: string,
  ) {
    last = { phase: archive.estimate ? "scan" : phase, current, total, item };
    emit();
  }
  function resetTransfer(totalBytes: number) {
    meter.bytes = 0;
    meter.transferred = 0;
    meter.totalBytes = totalBytes;
    meter.counting = true;
  }
  function extendTransfer(extraBytes: number) {
    meter.totalBytes += extraBytes;
  }
  function countBytes(bytes: number, transferred = bytes) {
    if (!meter.counting) return;
    meter.bytes += bytes;
    meter.transferred += transferred;
    if (meter.totalBytes < meter.bytes) meter.totalBytes = meter.bytes;
    if (performance.now() - lastEmit >= 150) emit();
  }
  function stopTransfer() {
    meter.counting = false;
  }
  const get = async (path: string, hash: string) => {
    const bytes = await archive.get(id, title, path, hash);
    if (direction === "download") countBytes(bytes.byteLength);
    return bytes;
  };
  const put = async (path: string, bytes: Uint8Array) => {
    const digest = await archive.put(id, title, path, bytes);
    if (direction === "upload") countBytes(bytes.byteLength);
    return digest;
  };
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

  function attachmentEntries(messages: readonly SyncMessage[]) {
    const seen = new Set<string>();
    const result: ChatAttachment[] = [];
    for (const message of messages) {
      for (const attachment of message.attachments ?? []) {
        if (attachment.type !== "image" && attachment.type !== "file") continue;
        if (seen.has(attachment.id)) continue;
        seen.add(attachment.id);
        result.push(attachment);
      }
    }
    return result;
  }

  async function readAttachmentInfo(path: string) {
    try {
      const info = await NodeFSP.lstat(path);
      if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) throw bad();
      return info;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
        return undefined;
      throw error;
    }
  }

  async function uploadAttachments(
    messages: readonly SyncMessage[],
    previous: readonly AttachmentBlob[] | undefined,
  ): Promise<AttachmentBlob[]> {
    const result = [...(previous ?? [])];
    const indexes = new Map(result.map((blob, index) => [blob.id, index]));
    const known = new Map(result.map((blob) => [blob.id, blob]));
    const entries = attachmentEntries(messages);
    if (direction === "upload") {
      let total = 0;
      for (const attachment of entries) {
        const knownBlob = known.get(attachment.id);
        if (knownBlob && knownBlob.size === attachment.sizeBytes) continue;
        total += attachment.sizeBytes;
      }
      if (meter.counting) extendTransfer(total);
      else resetTransfer(total);
    }
    for (const [index, attachment] of entries.entries()) {
      progress("upload", index + 1, entries.length, attachment.name);
      const knownBlob = known.get(attachment.id);
      if (knownBlob && knownBlob.size === attachment.sizeBytes) continue;
      const path = attachmentsDir ? resolveAttachmentPath({ attachmentsDir, attachment }) : null;
      if (!path) continue;
      const info = await readAttachmentInfo(path);
      if (!info || info.size !== attachment.sizeBytes) continue;
      const chunks: string[] = [];
      const whole = NodeCrypto.createHash("sha256");
      const handle = await NodeFSP.open(
        path,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      let total = 0;
      try {
        for (;;) {
          const buffer = Buffer.allocUnsafe(8 * 1024 * 1024);
          let offset = 0;
          while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          if (!offset) break;
          const chunk = buffer.subarray(0, offset);
          total += offset;
          whole.update(chunk);
          chunks.push(await archive.putAttachment(id, title, chunk));
          if (direction === "upload") countBytes(offset);
          if (offset < buffer.length) break;
        }
        const after = await handle.stat();
        if (total !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs)
          throw busy();
      } finally {
        await handle.close();
      }
      const sha = whole.digest("hex");
      const blob = { id: attachment.id, size: info.size, sha, chunks };
      const existing = indexes.get(attachment.id);
      if (existing === undefined) {
        indexes.set(attachment.id, result.length);
        result.push(blob);
      } else {
        result[existing] = blob;
      }
      known.set(attachment.id, blob);
      emit();
    }
    return result;
  }

  function attachmentIndex(messages: readonly SyncMessage[]) {
    const byId = new Map<string, ChatAttachment>();
    for (const message of messages)
      for (const attachment of message.attachments ?? [])
        if (!byId.has(attachment.id)) byId.set(attachment.id, attachment);
    return byId;
  }

  async function inspectAttachments(
    blobs: readonly AttachmentBlob[],
    messages: readonly SyncMessage[],
  ) {
    const byId = attachmentIndex(messages);
    const changed: string[] = [];
    const digests: Array<[string, string | null]> = [];
    for (const blob of blobs) {
      const attachment = byId.get(blob.id);
      if (!attachment || !attachmentsDir) continue;
      if (attachment.sizeBytes !== blob.size) throw bad();
      const path = resolveAttachmentPath({ attachmentsDir, attachment });
      if (!path) continue;
      const existing = await readAttachmentInfo(path);
      const digest = existing ? await attachmentDigest(path) : null;
      digests.push([blob.id, digest]);
      if (digest && digest !== blob.sha) changed.push(attachment.name);
    }
    return { changed, signature: archive.hash(encode(digests)) };
  }

  async function attachmentDigest(path: string) {
    const hash = NodeCrypto.createHash("sha256");
    for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk as Uint8Array);
    return hash.digest("hex");
  }

  async function downloadAttachments(
    blobs: readonly AttachmentBlob[],
    messages: readonly SyncMessage[],
    overwrite = false,
  ) {
    const byId = attachmentIndex(messages);
    let written = 0;
    if (direction === "download") {
      const total = blobs.reduce((sum, blob) => sum + blob.size, 0);
      if (meter.counting) extendTransfer(total);
      else resetTransfer(total);
    }
    for (const [index, blob] of blobs.entries()) {
      const attachment = byId.get(blob.id);
      if (!attachment || !attachmentsDir) continue;
      if (attachment.sizeBytes !== blob.size) throw bad();
      const path = resolveAttachmentPath({ attachmentsDir, attachment });
      if (!path) continue;
      const existing = await readAttachmentInfo(path);
      if (existing) {
        if (existing.size === blob.size && (await attachmentDigest(path)) === blob.sha) continue;
        if (!overwrite) throw conflict();
      }
      progress("download", index + 1, blobs.length, attachment.name);
      await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
      const tmp = path + ".nexo-" + NodeCrypto.randomUUID();
      const handle = await NodeFSP.open(tmp, "wx", 0o600);
      try {
        let remaining = blob.size;
        const whole = NodeCrypto.createHash("sha256");
        for (const hash of blob.chunks) {
          const bytes = await archive.getAttachment(id, title, hash);
          if (bytes.length !== Math.min(remaining, 8 * 1024 * 1024)) throw bad();
          if (direction === "download") countBytes(bytes.length);
          remaining -= bytes.length;
          whole.update(bytes);
          await handle.writeFile(bytes);
        }
        if (remaining || whole.digest("hex") !== blob.sha) throw bad();
        await handle.sync();
      } catch (error) {
        await handle.close().catch(() => undefined);
        await NodeFSP.rm(tmp, { force: true }).catch(() => undefined);
        throw error;
      }
      await handle.close();
      try {
        await NodeFSP.rename(tmp, path);
      } catch (error) {
        await NodeFSP.rm(tmp, { force: true }).catch(() => undefined);
        throw error;
      }
      written++;
      emit();
    }
    return written;
  }

  async function* chunks(file: FileRecord) {
    const digest = NodeCrypto.createHash("sha256");
    let remaining = file.size;
    for (const hash of file.chunks) {
      const bytes = await get("文件/" + file.path, hash);
      if (bytes.length !== Math.min(remaining, 8 * 1024 * 1024)) throw bad();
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
    overwrite = false,
    deleteCloud = true,
  ) {
    if (local.mode === "git")
      return {
        count: 0,
        bytes: 0,
        conflicts: 0,
        conflictPaths: [] as string[],
        overwritePaths: [] as string[],
        overwriteCount: 0,
        apply: async () => ({ files: [], emptyDirectories: [], removedFiles: [] as FileRecord[] }),
        downloads: 0,
        uploads: 0,
        removed: 0,
        deletedFiles: 0,
        cloudDeletes: { files: 0, bytes: 0 },
        uploadPaths: [] as string[],
        removeExtras: async () => {},
        signature: archive.hash(encode([[], [], []])),
      };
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
    const cloudOnly =
      deleteCloud && direction === "upload"
        ? [...cloud.values()].filter((file) => local.accepts(file.path) && !entries.has(file.path))
        : [];
    const uploads: typeof local.entries = [];
    // For a large upload preview, build the manifest and count missing chunks
    // in a single streaming pass instead of reading changed files twice.
    const estimating = direction === "upload" && !!archive.estimate && !!local.overLimit;
    let changedFiles = 0;
    const downloads: { file: FileRecord; previous?: string; overwrite?: boolean }[] = [];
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
        if (current && !estimating) {
          const hash = NodeCrypto.createHash("sha256");
          for await (const chunk of local.read(entry)) hash.update(chunk);
          const digest = hash.digest("hex");
          checksums.set(entry.path, digest);
          if (digest === current.sha) continue;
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
        if (overwrite) {
          if (digest === before) {
            downloads.push({ file, previous: digest, overwrite: true });
            continue;
          }
          conflicts++;
          if (conflictPaths.length < 32) conflictPaths.push(file.path);
          downloads.push({ file, overwrite: true });
          continue;
        }
        if (digest === before) {
          downloads.push({ file, previous: before });
          continue;
        }
        conflicts++;
        if (conflictPaths.length < 32) conflictPaths.push(file.path);
        downloads.push({ file });
      }
    }
    const extras =
      direction === "download" && remote && local.canDelete
        ? [...entries.values()].filter(
            (entry) => local.accepts(entry.path) && !cloud.has(entry.path),
          )
        : [];
    const remoteDirectories = new Set(remote?.emptyDirectories ?? []);
    const extraDirectories =
      direction === "download" && overwrite && local.canDelete
        ? local.emptyDirectories.filter(
            (directory) => local.accepts(directory) && !remoteDirectories.has(directory),
          )
        : [];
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
      const pending: Array<() => Promise<string>> = [];
      async function flush() {
        const results = await Promise.allSettled(pending.splice(0).map((send) => send()));
        for (const result of results) if (result.status === "rejected") throw result.reason;
      }
      if (
        !estimating &&
        (uploads.length > 1 || uploads.some((entry) => entry.size > 8 * 1024 * 1024))
      )
        await archive.indexObjects(id, title);
      resetTransfer(uploads.reduce((sum, entry) => sum + entry.size, 0));
      for (const [index, entry] of uploads.entries()) {
        progress("upload", index + 1, uploads.length, entry.path);
        const hash = NodeCrypto.createHash("sha256");
        const parts: string[] = [];
        const known = new Set(cloud.get(entry.path)?.chunks);
        for await (const chunk of local.read(entry)) {
          hash.update(chunk);
          const digest = archive.hash(chunk);
          parts.push(digest);
          if (!known.has(digest)) {
            known.add(digest);
            pending.push(() => put("文件/" + entry.path, chunk));
            if (pending.length === 4) await flush();
          } else {
            countBytes(chunk.byteLength, 0);
          }
        }
        const sha = hash.digest("hex");
        if (estimating && sha === cloud.get(entry.path)?.sha) continue;
        changedFiles++;
        if (checksums.has(entry.path) && checksums.get(entry.path) !== sha)
          throw new OssSyncError({ reason: "busy" });
        cloud.set(entry.path, { path: entry.path, size: entry.size, chunks: parts, sha });
      }
      await flush();
      emit();
      if (direction === "upload") for (const file of cloudOnly) cloud.delete(file.path);
      if (archive.estimate)
        return {
          files: [...cloud.values()],
          emptyDirectories: [...directories].sort(),
          removedFiles: cloudOnly,
        };
      for (const path of directories) if (local.accepts(path)) await local.mkdir(path);
      resetTransfer(downloads.reduce((sum, { file }) => sum + file.size, 0));
      for (const [index, { file, previous, overwrite }] of downloads.entries()) {
        progress("download", index + 1, downloads.length, file.path);
        const result = await local.restore(file.path, chunks(file), previous, overwrite);
        if (result === "conflict" && !overwrite && (previous || !entries.has(file.path)))
          throw new OssSyncError({ reason: "conflict" });
      }
      return {
        files: [...cloud.values()],
        emptyDirectories: [...directories].sort(),
        removedFiles: cloudOnly,
      };
    }
    const affectedPaths = [
      ...extras.map(({ path }) => path),
      ...downloads
        .filter(({ file, overwrite }) => overwrite && entries.has(file.path))
        .map(({ file }) => file.path),
      ...extraDirectories,
    ];
    return {
      count,
      bytes,
      conflicts,
      conflictPaths,
      overwritePaths: affectedPaths.slice(0, 12),
      overwriteCount: affectedPaths.length,
      apply,
      downloads: downloads.length,
      get uploads() {
        return estimating ? changedFiles : uploads.length;
      },
      removed: extras.length + extraDirectories.length,
      deletedFiles: extras.length,
      get cloudDeletes() {
        return {
          files: cloudOnly.length,
          bytes: cloudOnly.reduce((sum, file) => sum + file.size, 0),
        };
      },
      get uploadPaths() {
        return uploads.map((entry) => entry.path);
      },
      async removeExtras() {
        for (const entry of extras) await local.removeFile(entry.path);
        for (const directory of extraDirectories) await local.removeEmptyDirectory(directory);
      },
      signature: archive.hash(
        encode([
          [...checksums],
          downloads.map(({ file }) => file.path),
          { deleteFiles: extras.map((entry) => entry.path) },
          extraDirectories,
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
    uploadAttachments,
    inspectAttachments,
    downloadAttachments,
    stopTransfer,
    setReport: (next?: (progress: OssProjectProgress) => void) => {
      reporter = next;
    },
    writeNotes: (bytes: Uint8Array) => put(memoryPath, bytes),
  };
}
