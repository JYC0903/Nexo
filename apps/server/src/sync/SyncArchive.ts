// oxlint-disable-next-line effecttsgo/node-builtin-import -- Authenticated encryption and keyed content addressing at the storage boundary.
import * as NodeCrypto from "node:crypto";
import { ChatAttachment, IsoDateTime, NonNegativeInt, OssSyncError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { OssStoreError, type createOssStore } from "./OssStore.ts";

const syncIdPattern = /^[a-f0-9]{32}$/;
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const message = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  createdAt: IsoDateTime,
  attachments: Schema.optionalKey(Schema.Array(ChatAttachment)),
});
export type SyncMessage = typeof message.Type;
const file = Schema.Struct({ path: Schema.String, blob: digest, size: NonNegativeInt });
export type SyncFile = typeof file.Type;
const note = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(syncIdPattern)),
  scope: Schema.Literals(["project", "thread"]),
  text: Schema.String.check(Schema.isMaxLength(1200)),
  pinned: Schema.Boolean,
  status: Schema.Literals(["active", "expired", "deleted"]),
});
export type SyncNote = typeof note.Type;
export { message as syncMessage, note as syncNote };
const manifest = Schema.Struct({
  version: Schema.Literal(1),
  parent: Schema.optionalKey(digest),
  title: Schema.String,
  updatedAt: IsoDateTime,
  git: Schema.String,
  messages: NonNegativeInt,
  pages: Schema.Array(digest),
  files: Schema.Array(file),
  notes: Schema.Array(note),
});
export type Manifest = typeof manifest.Type;
export type ArchiveStore = Pick<ReturnType<typeof createOssStore>, "list" | "get" | "put"> & {
  readonly maxKeyBytes?: number;
  readonly delete?: (key: string) => Promise<void>;
};
const isPage = Schema.is(Schema.Array(message));
const isStoreError = Schema.is(OssStoreError);
const isManifest = Schema.is(manifest);
const index = "nexo-v1/index/";
const root = "0".repeat(64);
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const invalid = () => new OssSyncError({ reason: "response" });
export const newSyncId = () => NodeCrypto.randomBytes(16).toString("hex");
export const sha = (value: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
export function historyId(messages: readonly SyncMessage[]) {
  return sha(
    json(
      messages.map(({ role, text, createdAt, attachments }) => {
        const base = [role, text, createdAt];
        if (!attachments?.length) return base;
        return [
          ...base,
          attachments.map((attachment) => [
            attachment.type,
            attachment.id,
            attachment.name,
            attachment.mimeType,
            attachment.sizeBytes,
          ]),
        ];
      }),
    ),
  );
}
/** Attachment metadata identity; blob digests are transport details. */
export const sameAttachments = (
  a: readonly ChatAttachment[] | undefined,
  b: readonly ChatAttachment[] | undefined,
) => {
  const left = a ?? [];
  const right = b ?? [];
  return (
    left.length === right.length &&
    left.every((attachment, index) => {
      const other = right[index];
      return (
        attachment.type === other?.type &&
        attachment.id === other.id &&
        attachment.name === other.name &&
        attachment.mimeType === other.mimeType &&
        attachment.sizeBytes === other.sizeBytes
      );
    })
  );
};
export const sameMessageCore = (a: SyncMessage, b: SyncMessage | undefined) =>
  a.role === b?.role && a.createdAt === b?.createdAt && a.text === b?.text;
export const sameSyncMessage = (a: SyncMessage, b: SyncMessage | undefined) =>
  sameMessageCore(a, b) && sameAttachments(a.attachments, b?.attachments);
export const sameSyncMessages = (a: readonly SyncMessage[], b: readonly SyncMessage[]) =>
  a.length === b.length && a.every((message, index) => sameSyncMessage(message, b[index]));

function parseRevision(path: string) {
  const parts = /^nexo-v1\/index\/([a-f0-9]{32})\/([a-f0-9]{64})-([a-f0-9]{64})$/.exec(path);
  if (!parts?.[1] || !parts[2] || !parts[3]) throw invalid();
  return { path, physicalId: parts[1], parent: parts[2], revision: parts[3] };
}

function checkManifest(value: unknown, parent: string): Manifest {
  if (
    !isManifest(value) ||
    (value.parent !== undefined && value.parent !== parent) ||
    value.pages.length !== Math.ceil(value.messages / 32) ||
    new Set(value.notes.map((n) => n.id)).size !== value.notes.length ||
    new Set(value.files.map((f) => f.path)).size !== value.files.length
  )
    throw invalid();
  return value;
}

const CHUNK_RETRY_DELAYS_MS = [500, 1_500, 4_000];

export async function writeVerified(
  store: ArchiveStore,
  path: string,
  data: Uint8Array,
  verify: () => Promise<void>,
  kind: "chunk" | "single" = "single",
) {
  for (let attempt = 0; ; attempt++) {
    let uncertain: OssStoreError | undefined;
    try {
      await store.put(path, data);
    } catch (error) {
      if (!isStoreError(error)) throw error;
      if (error.code === "network" || error.code === "timeout") uncertain = error;
      else if (error.code !== "conflict") throw error;
    }
    try {
      await verify();
      return;
    } catch (error) {
      if (!uncertain || !isStoreError(error)) throw error;
      if (error.code !== "notFound" && error.code !== "network" && error.code !== "timeout")
        throw error;
      const delay = CHUNK_RETRY_DELAYS_MS[attempt];
      // Retry immutable bytes only after a definitive NoSuchKey. The next put
      // checks HEAD again in case the original request committed in the meantime.
      if (
        kind === "chunk" &&
        uncertain.operation === "PUT" &&
        error.missingKey &&
        delay !== undefined
      ) {
        // oxlint-disable-next-line effecttsgo/global-timers -- ArchiveStore uses the fetch adapter's Promise boundary.
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      throw new OssStoreError({
        ...uncertain,
        verification: error.missingKey ? "missing" : error.code,
      });
    }
  }
}

export function archiveCipher(
  store: ArchiveStore,
  recoveryKey: string,
  namespace: "nexo-sync-v1" | "nexo-project-v2",
) {
  if (!/^[0-9a-f]{64}$/.test(recoveryKey)) throw new OssSyncError({ reason: "key" });
  const subkey = (purpose: string) =>
    NodeCrypto.createHmac("sha256", Buffer.from(recoveryKey, "hex")).update(purpose).digest();
  const key = subkey(namespace + "/encryption");
  const address = subkey(namespace + "/address");
  const id = (data: Uint8Array) =>
    NodeCrypto.createHmac("sha256", address).update(data).digest("hex");
  const seal = (path: string, data: Uint8Array) => {
    const nonce = NodeCrypto.randomBytes(12);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(path));
    return Buffer.concat([nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  };
  async function open(path: string) {
    const bytes = await store.get(path);
    try {
      const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(path));
      decipher.setAuthTag(bytes.subarray(-16));
      const data = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
      if (!path.endsWith(id(data))) throw invalid();
      return data;
    } catch {
      throw new OssSyncError({ reason: "key" });
    }
  }
  async function write(path: string, data: Uint8Array, kind: "chunk" | "single" = "single") {
    await writeVerified(
      store,
      path,
      seal(path, data),
      async () => {
        if (!(await open(path)).equals(data)) throw invalid();
      },
      kind,
    );
  }
  return { id, open, write };
}

export function createArchive(store: ArchiveStore, recoveryKey: string) {
  const { id, open, write } = archiveCipher(store, recoveryKey, "nexo-sync-v1");
  const blobPath = (hash: string) => "nexo-v1/data/" + hash;
  const readManifest = async (path: string) => {
    const { parent } = parseRevision(path);
    const value: unknown = JSON.parse((await open(path)).toString());
    return checkManifest(value, parent);
  };

  // Aliases identify the first edge of a fork, not a moving leaf. Walk each
  // physical stream from its root; the first child inherits its parent's alias.
  async function discover(boundPath?: string) {
    type Revision = ReturnType<typeof parseRevision>;
    const children = new Map<string, Revision[]>();
    const streams = new Set<string>();
    const seen = new Set<string>();
    const paths = await store.list(index);
    if (boundPath !== undefined && !paths.includes(boundPath)) {
      throw new OssSyncError({ reason: "notFound" });
    }
    for (const path of paths.sort()) {
      const entry = parseRevision(path);
      const { physicalId, parent, revision } = entry;
      if (revision === root || seen.has(physicalId + revision)) throw invalid();
      seen.add(physicalId + revision);
      streams.add(physicalId);
      const siblings = children.get(physicalId + parent);
      if (siblings) siblings.push(entry);
      else children.set(physicalId + parent, [entry]);
    }
    const entries = new Map<string, string>();
    let boundId: string | undefined;
    const queue = Array.from(streams, (physicalId) => ({
      key: physicalId + root,
      syncId: physicalId,
    }));
    // An iterative walk also handles long-lived streams with many revisions.
    for (const { key, syncId } of queue) {
      const siblings = children.get(key);
      if (!siblings) throw invalid();
      for (const [i, entry] of siblings.entries()) {
        const alias = i === 0 ? syncId : sha(entry.path).slice(0, 32);
        if (boundPath === entry.path) boundId = alias;
        const childKey = entry.physicalId + entry.revision;
        seen.delete(childKey);
        if (children.has(childKey)) queue.push({ key: childKey, syncId: alias });
        else {
          if (entries.has(alias)) throw invalid();
          entries.set(alias, entry.path);
        }
      }
    }
    // A missing parent, cycle or alias collision must never silently hide a fork.
    if (seen.size) throw invalid();
    if (boundId === undefined) return { entries };
    const path = entries.get(boundId);
    if (!path) throw invalid();
    return { entries, resolved: { syncId: boundId, path } };
  }

  async function heads(boundPath?: string) {
    const { entries, resolved } = await discover(boundPath);
    if (!resolved) return entries;
    const ordered = new Map([[resolved.syncId, resolved.path]]);
    for (const [alias, path] of entries) ordered.set(alias, path);
    return ordered;
  }

  async function resolve(boundPath: string) {
    const { resolved } = await discover(boundPath);
    if (!resolved) throw new OssSyncError({ reason: "notFound" });
    return resolved;
  }
  async function messages(m: Manifest, local: readonly SyncMessage[] = []) {
    const result: SyncMessage[] = [];
    for (const page of m.pages) {
      const part = local.slice(result.length, result.length + 32);
      const encoded = json(part);
      const data = id(encoded) === page ? encoded : await open(blobPath(page));
      const values: unknown = JSON.parse(data.toString());
      if (!isPage(values) || values.length > 32) throw invalid();
      result.push(...values);
    }
    if (result.length !== m.messages) throw invalid();
    return result;
  }
  async function publish(
    syncId: string,
    previousPath: string | undefined,
    previous: Manifest | undefined,
    metadata: Pick<Manifest, "title" | "git" | "notes" | "files" | "updatedAt">,
    history: readonly SyncMessage[],
    uploads: ReadonlyMap<string, Uint8Array>,
  ) {
    if (!syncIdPattern.test(syncId)) throw invalid();
    const prior = previousPath === undefined ? undefined : parseRevision(previousPath);
    const physicalId = prior?.physicalId ?? syncId;
    const parent = prior?.revision ?? root;
    const pages: string[] = [];
    const existing = new Set(previous?.pages);
    for (let offset = 0; offset < history.length; offset += 32) {
      const data = json(history.slice(offset, offset + 32));
      const hash = id(data);
      if (!existing.has(hash)) await write(blobPath(hash), data);
      pages.push(hash);
    }
    for (const [hash, data] of uploads) await write(blobPath(hash), data);
    const next: Manifest = {
      version: 1,
      ...metadata,
      // Include the parent in the revision digest: equal snapshots reached via
      // different branches must not join, even with identical device clocks.
      parent,
      pages,
      messages: history.length,
    };
    const bytes = json(checkManifest(next, parent));
    const path = index + physicalId + "/" + parent + "-" + id(bytes);
    await write(path, bytes);
    return { path, manifest: next };
  }
  return {
    heads,
    resolve,
    discover,
    streamId: (...parts: readonly unknown[]) => id(json(parts)).slice(0, 32),
    readManifest,
    publish,
    messages,
    id,
    readFile: (hash: string) => open(blobPath(hash)),
  };
}
