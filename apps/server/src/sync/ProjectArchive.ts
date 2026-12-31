import { IsoDateTime, NonNegativeInt, OssSyncError } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OssStoreError } from "./OssStore.ts";
import { archiveCipher, sha, syncNote, writeVerified, type ArchiveStore } from "./SyncArchive.ts";

const idPattern = /^[a-f0-9]{32}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const identifier = Schema.String.check(Schema.isPattern(idPattern));
const digest = Schema.String.check(Schema.isPattern(digestPattern));
const attachmentBlob = Schema.Struct({
  id: Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^[a-z0-9_-]+$/i)),
  size: NonNegativeInt,
  sha: digest,
  chunks: Schema.Array(digest),
});
export type AttachmentBlob = typeof attachmentBlob.Type;
const projectData = Schema.Struct({
  id: identifier,
  title: Schema.String,
  mode: Schema.Literals(["git", "full"]),
  updatedAt: IsoDateTime,
  sourceRoot: Schema.optionalKey(Schema.String),
  previousRoots: Schema.optionalKey(Schema.Array(Schema.String)),
  device: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  git: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  threads: Schema.Array(
    Schema.Struct({
      id: identifier,
      title: Schema.String,
      pages: Schema.Array(digest),
      messages: NonNegativeInt,
      notes: Schema.optionalKey(Schema.Array(syncNote)),
      // Positions of the original root-only transcript in the repaired prefix.
      repair: Schema.optionalKey(
        Schema.Struct({ positions: Schema.Array(NonNegativeInt), through: NonNegativeInt }),
      ),
    }),
  ),
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      size: NonNegativeInt,
      sha: digest,
      chunks: Schema.Array(digest),
    }),
  ),
  attachments: Schema.optionalKey(Schema.Array(attachmentBlob)),
  emptyDirectories: Schema.optionalKey(Schema.Array(Schema.String)),
  memory: digest,
});
export type ProjectData = typeof projectData.Type;
export interface ProjectHead {
  readonly revision: string;
  readonly data: ProjectData;
  /** Other successors kept in OSS when the same parent had concurrent writes. */
  readonly discarded?: ReadonlyArray<string>;
}

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(2), parent: digest, data: projectData }),
  ),
);
const isData = Schema.is(projectData);
const isStoreError = Schema.is(OssStoreError);
const root = "0".repeat(64);
const invalid = () => new OssSyncError({ reason: "response" });
const conflict = () => new OssSyncError({ reason: "conflict" });

function directory(id: string, title: string) {
  if (!idPattern.test(id) || !title.isWellFormed()) throw invalid();
  const name = title
    .normalize()
    .replace(/[\p{Cc}\p{Cf}<>:"|?*\\/]/gu, "_")
    .trim();
  return (Array.from(name).slice(0, 64).join("") || "项目") + "--" + id + "/";
}

function relative(path: string) {
  return (
    path.isWellFormed() &&
    !/[\p{Cc}\\]/u.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

function isValidManifest(data: ProjectData) {
  if (
    !isData(data) ||
    new Set(data.threads.map((t) => t.id)).size !== data.threads.length ||
    data.threads.some(
      ({ pages, messages, repair }) =>
        pages.length !== Math.ceil(messages / 32) ||
        (repair &&
          (!repair.positions.length ||
            repair.through > messages ||
            repair.positions.length >= repair.through ||
            repair.positions.some(
              (position, index) =>
                position >= repair.through || position <= (repair.positions[index - 1] ?? -1),
            ))),
    ) ||
    data.files.some((f) => f.chunks.length !== Math.ceil(f.size / (8 * 1024 * 1024))) ||
    (data.attachments &&
      (new Set(data.attachments.map((a) => a.id)).size !== data.attachments.length ||
        data.attachments.some((a) => a.chunks.length !== Math.ceil(a.size / (8 * 1024 * 1024)))))
  )
    return false;

  const paths = [...data.files.map((file) => file.path), ...(data.emptyDirectories ?? [])].map(
    (path) => path.normalize(),
  );
  const leaves = new Set(paths.map((path) => path.toUpperCase()));
  if (paths.length !== leaves.size) return false;
  const parents = new Map<string, string>();
  for (const path of paths) {
    if (!relative(path)) return false;
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const parent = path.slice(0, i);
      const folded = parent.toUpperCase();
      const other = parents.get(folded);
      if (leaves.has(folded) || (other !== undefined && other !== parent)) return false;
      parents.set(folded, parent);
    }
  }
  return true;
}

export function projectArchive(
  store: ArchiveStore,
  recoveryKey: string,
  mode: "sync" | "estimate" = "sync",
) {
  const { id: hash, open, write } = archiveCipher(store, recoveryKey, "nexo-project-v2");
  // Count a dry run's new objects, not the size of the local tree. The archive
  // envelope adds a 12-byte nonce and a 16-byte tag; attachments are stored raw.
  const estimate = mode === "estimate" ? { bytes: 0 } : undefined;
  const sealedSize = (data: Uint8Array) => data.byteLength + 12 + 16;
  const verified = new Set<string>();
  const existing = new Set<string>();

  async function indexObjects(id: string, title: string) {
    try {
      for (const key of await store.list(directory(id, title))) existing.add(key);
    } catch (error) {
      // Large archives can exceed the listing budget. Each put still checks its own key.
      if (!isStoreError(error) || error.code !== "size") throw error;
    }
  }

  function object(id: string, title: string, path: string, digest: string) {
    if (
      !relative(path) ||
      !/^(?:(?:文件|会话|记忆)\/|附件$)/.test(path) ||
      !digestPattern.test(digest)
    )
      throw invalid();
    const dir = directory(id, title);
    const key = dir + path + "/" + digest;
    // The OSS byte limit includes the user's prefix. Preserve the full relative name in the manifest.
    if (Buffer.byteLength(key) > (store.maxKeyBytes ?? 1023)) {
      return dir + "长路径/" + hash(Buffer.from(path)) + "/" + digest;
    }
    return key;
  }

  async function put(id: string, title: string, path: string, data: Uint8Array) {
    const digest = hash(data);
    const key = object(id, title, path, digest);
    if (!verified.has(key)) {
      if (estimate) {
        if (!existing.has(key)) estimate.bytes += sealedSize(data);
      } else if (existing.has(key)) {
        if (!(await open(key)).equals(data)) throw invalid();
      } else await write(key, data, "chunk");
      verified.add(key);
    }
    return digest;
  }
  const get = (id: string, title: string, path: string, digest: string) =>
    open(object(id, title, path, digest));

  const plainVerified = new Set<string>();
  // Attachment contents are stored unencrypted, keyed by their plain SHA-256.
  async function putAttachment(id: string, title: string, data: Uint8Array) {
    const digest = sha(data);
    const key = object(id, title, "附件", digest);
    if (!plainVerified.has(key)) {
      const verify = async () => {
        if (sha(await store.get(key)) !== digest) throw invalid();
      };
      if (estimate) {
        if (!existing.has(key)) estimate.bytes += data.byteLength;
      } else if (existing.has(key)) await verify();
      else await writeVerified(store, key, data, verify, "chunk");
      plainVerified.add(key);
    }
    return digest;
  }
  async function getAttachment(id: string, title: string, digest: string) {
    if (!digestPattern.test(digest)) throw invalid();
    const data = await store.get(object(id, title, "附件", digest));
    if (sha(data) !== digest) throw invalid();
    return data;
  }

  async function directories(id?: string) {
    const dirs = new Set<string>();
    for (const key of await store.list("", "/")) {
      const match = /^[^/]+--([a-f0-9]{32})\//.exec(key);
      if (match && (id === undefined || match[1] === id)) dirs.add(match[0]);
    }
    return dirs;
  }

  async function read(dir: string, revision?: string): Promise<ProjectHead | undefined> {
    const prefix = dir + "项目配置/";
    const children = new Map<string, string[]>();
    const revisions = new Map<string, string>();
    for (const key of await store.list(prefix)) {
      if (key === prefix) continue;
      const match = /^([a-f0-9]{64})-([a-f0-9]{64})$/.exec(key.slice(prefix.length));
      const parent = match?.[1];
      const next = match?.[2];
      if (!parent || !next || next === root || revisions.has(next)) throw invalid();
      const list = children.get(parent);
      if (list) list.push(next);
      else children.set(parent, [next]);
      revisions.set(next, parent);
    }
    if (!children.size) return undefined;
    let selected: string;
    let discarded: string[] | undefined;
    if (revision !== undefined) {
      if (!revisions.has(revision)) throw new OssSyncError({ reason: "notFound" });
      selected = revision;
    } else {
      let current = root;
      const visited = new Set<string>([current]);
      for (;;) {
        const next = children.get(current);
        if (!next?.length) break;
        let chosen = next[0]!;
        discarded = undefined;
        if (next.length > 1) {
          const updated = new Map<string, string>();
          for (const candidate of next) {
            const manifest = decode((await open(prefix + current + "-" + candidate)).toString());
            if (Option.isNone(manifest) || manifest.value.parent !== current) throw invalid();
            updated.set(candidate, manifest.value.data.updatedAt);
          }
          // Single-writer retries can leave two successors under one parent. Keep the newest;
          // the other stays in OSS, unreferenced, rather than blocking every later sync.
          chosen = next.toSorted((a, b) => {
            const byTime = (updated.get(b) ?? "").localeCompare(updated.get(a) ?? "");
            return byTime !== 0 ? byTime : b.localeCompare(a);
          })[0]!;
          discarded = next.filter((candidate) => candidate !== chosen);
        }
        if (visited.has(chosen)) throw invalid();
        visited.add(chosen);
        current = chosen;
      }
      if (!revisions.has(current)) throw invalid();
      selected = current;
    }
    const parent = revisions.get(selected);
    if (!parent) throw new OssSyncError({ reason: "notFound" });
    // Verify the selected chain reaches the root without a cycle.
    const chain = new Set<string>();
    let step = selected;
    while (step !== root) {
      if (chain.has(step)) throw invalid();
      chain.add(step);
      const previous = revisions.get(step);
      if (previous === undefined) throw invalid();
      step = previous;
    }
    const content = await open(prefix + parent + "-" + selected);
    const manifest = decode(content.toString());
    if (Option.isNone(manifest) || manifest.value.parent !== parent) throw invalid();
    const { data } = manifest.value;
    if (!isValidManifest(data) || directory(data.id, data.title) !== dir) throw invalid();
    return discarded ? { revision: selected, data, discarded } : { revision: selected, data };
  }

  async function list(id?: string, revision?: string) {
    const result = new Map<string, ProjectHead>();
    for (const dir of await directories(id)) {
      const head = await read(dir, revision);
      if (!head) continue;
      if (result.has(head.data.id)) throw conflict();
      result.set(head.data.id, head);
    }
    return [...result.values()];
  }

  async function load(id: string, revision?: string) {
    if (!idPattern.test(id) || (revision !== undefined && !digestPattern.test(revision)))
      throw invalid();
    const [head] = await list(id, revision);
    if (!head) throw new OssSyncError({ reason: "notFound" });
    return head;
  }

  async function publish(data: ProjectData, parent?: string): Promise<ProjectHead> {
    if (!isValidManifest(data)) throw new OssSyncError({ reason: "invalid" });
    const previous = parent ?? root;
    const content = Buffer.from(JSON.stringify({ version: 2, parent: previous, data }));
    const revision = hash(content);
    if (estimate) {
      estimate.bytes += sealedSize(content);
      return { revision, data };
    }
    const [head] = await list(data.id);
    if (head?.revision === revision) return head;
    if (head?.revision !== parent || (head && head.data.title !== data.title)) throw conflict();
    const path = directory(data.id, data.title) + "项目配置/" + previous + "-" + revision;
    await write(path, content);
    // Two devices can both pass the preflight. Distinct immutable keys retain both successors.
    const published = await load(data.id);
    if (published.revision !== revision || published.discarded?.length) throw conflict();
    return published;
  }

  async function deleteFileChunks(
    id: string,
    title: string,
    files: readonly Pick<ProjectData["files"][number], "path" | "chunks">[],
  ) {
    const remove = store.delete;
    if (!remove) return;
    const keys = new Set<string>();
    for (const file of files)
      for (const digest of file.chunks) keys.add(object(id, title, "文件/" + file.path, digest));
    const pending = [...keys];
    await Promise.all(
      Array.from({ length: Math.min(4, pending.length) }, async () => {
        for (;;) {
          const key = pending.pop();
          if (key === undefined) return;
          await remove(key);
        }
      }),
    );
  }

  return {
    estimate,
    list: () => list(),
    load,
    publish,
    put,
    get,
    hash,
    putAttachment,
    getAttachment,
    indexObjects,
    deleteFileChunks,
  };
}
