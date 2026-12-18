import {
  NonNegativeInt,
  OssProjectBinding,
  ThreadId,
  type OssProjectTarget,
  type OssSyncBinding,
  type OssSyncConfig,
  type OssSyncSnapshot,
  type ProjectId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ProjectOperationError } from "../project/ProjectService.ts";
import { projectArchive, type ProjectData } from "./ProjectArchive.ts";
import { encode, projectTransfer } from "./ProjectTransfer.ts";
import {
  createArchive,
  historyId,
  sha,
  type ArchiveStore,
  type SyncMessage,
} from "./SyncArchive.ts";
import { projectFiles } from "./SyncFiles.ts";
import { applyNotes, planNotes, readNotes } from "./SyncNotes.ts";
import type { makeSyncThreads } from "./SyncThreads.ts";
import { fail, io } from "./SyncIO.ts";
import { isSensitiveMemory } from "../memory/memoryText.ts";

export const projectLink = Schema.Struct({
  ...OssProjectBinding.fields,
  root: Schema.String,
  revision: Schema.String,
  links: Schema.Record(Schema.String, Schema.String),
  conversations: Schema.Record(
    Schema.String,
    Schema.Struct({ threadId: ThreadId, messages: NonNegativeInt }),
  ),
});
type Link = typeof projectLink.Type;
export type ProjectDeps = {
  projects: Effect.Effect<
    ReadonlyArray<{
      id: ProjectId;
      title: string;
      workspaceRoot: string;
      archivedAt?: string | null | undefined;
    }>,
    ProjectOperationError
  >;
  threads: Effect.Success<typeof makeSyncThreads>;
  sql: SqlClient.SqlClient;
  store: (config: OssSyncConfig) => ArchiveStore;
};
const prefix = (a: readonly SyncMessage[], b: readonly SyncMessage[]) =>
  a.length <= b.length && historyId(a) === historyId(b.slice(0, a.length));

export const syncProject = Effect.fn("OssSync.project")(function* (
  deps: ProjectDeps,
  state: { config: OssSyncConfig; bindings: readonly OssSyncBinding[]; projects?: readonly Link[] },
  target: OssProjectTarget,
  preview: boolean,
) {
  const { projectId } = target;
  const projects = yield* deps.projects;
  const local = projects.find((p) => p.id === projectId && !p.archivedAt);
  if (!local) return yield* fail("invalid");
  const root = local.workspaceRoot;
  const bound = state.projects?.find((p) => p.projectId === projectId);
  if (bound && (bound.root !== root || (target.cloudId && target.cloudId !== bound.cloudId)))
    return yield* fail("conflict");
  const { config } = state;
  const store = yield* Effect.try({ try: () => deps.store(config), catch: () => fail("config") });
  const archive = projectArchive(store, config.recoveryKey);
  const legacy = createArchive(store, config.recoveryKey);
  const id = bound?.cloudId ?? target.cloudId ?? legacy.streamId("project", projectId);
  if (state.projects?.some((p) => p.cloudId === id && p.projectId !== projectId))
    return yield* fail("conflict");
  const pullOnly = !bound && !!target.cloudId;
  const head = yield* io(async () => {
    if (bound || target.cloudId) return archive.load(id);
    const others = await archive.list();
    if (others.some((p) => p.data.id === id)) throw fail("conflict");
    const sample = (await legacy.heads()).values().next().value;
    if (sample) await legacy.readManifest(sample);
    return undefined;
  });
  const remote = head?.data;
  const base =
    bound && bound.revision !== head?.revision
      ? (yield* io(() => archive.load(id, bound.revision))).data
      : bound
        ? remote
        : undefined;
  const title = remote?.title ?? local.title;
  if (
    (bound && bound.mode !== remote?.mode) ||
    (remote && target.mode !== "auto" && remote.mode !== target.mode)
  )
    return yield* fail("conflict");
  const files = yield* io(() =>
    projectFiles(
      root,
      remote?.mode ?? target.mode,
      projects.filter((p) => p !== local).map((p) => p.workspaceRoot),
    ),
  );
  const credentials = [config.accessKeyId, config.accessKeySecret, config.recoveryKey];
  const sensitive = (value: string) => credentials.some((key) => value.includes(key));
  if (
    sensitive(title) ||
    files.entries.some((f) => sensitive(f.path)) ||
    files.emptyDirectories.some(sensitive)
  )
    return yield* fail("sensitive");
  const transfer = projectTransfer(archive, id, title, credentials);
  const filePlan = yield* io(() => transfer.planFiles(files, remote, base, pullOnly));
  const scope = { projectId };
  const items = (yield* readNotes(deps.sql, scope)).filter((n) => n.scope === "project");
  const incoming = remote ? yield* io(() => transfer.notes(remote.memory)) : [];
  const prior =
    base && base.memory !== remote?.memory
      ? yield* io(() => transfer.notes(base.memory))
      : base
        ? incoming
        : [];
  const notes = yield* Effect.try({
    try: () => planNotes(items, prior, incoming, bound?.links ?? {}),
    catch: () => fail("conflict"),
  });
  if (notes.notes.some((note) => isSensitiveMemory(note.text) || sensitive(note.text)))
    return yield* fail("sensitive");
  const rows = new Map(remote?.threads.map((t) => [t.id, t]));
  const localIds = new Set((yield* deps.threads.list(projectId)).toSorted());
  const bindings = state.bindings.filter((b) => b.projectId === projectId);
  const mapping = new Map<ThreadId, string>();
  for (const b of bindings) mapping.set(b.threadId, b.syncId);
  // A previous download may have imported the conversation before saving its local binding.
  for (const key of rows.keys())
    mapping.set(
      ThreadId.make("thread:import:" + sha("nexo-sync\n" + key + "\nsync-v1").slice(0, 32)),
      key,
    );
  for (const [key, value] of Object.entries(bound?.conversations ?? {}))
    mapping.set(value.threadId, key);
  const conversations: Record<string, Link["conversations"][string]> = { ...bound?.conversations };
  const available = new Map<string, { threadId: ThreadId; title: string; digest: string }>();
  const skipped = new Set<string>();
  for (const threadId of localIds) {
    const key = mapping.get(threadId) ?? legacy.streamId("thread", projectId, threadId);
    if (pullOnly && !rows.has(key)) continue;
    const localThread = yield* deps.threads
      .read(threadId)
      .pipe(Effect.asSome, Effect.catchTags({ SyncThreadError: () => Effect.succeedNone }));
    if (Option.isNone(localThread) || !localThread.value.messages.length) {
      skipped.add(key);
      continue;
    }
    if (localThread.value.projectId !== projectId || available.has(key))
      return yield* fail("conflict");
    available.set(key, {
      threadId,
      title: localThread.value.title,
      digest: historyId(localThread.value.messages),
    });
  }
  for (const [key, value] of Object.entries(conversations)) {
    if (!localIds.has(value.threadId)) skipped.add(key);
  }
  const keys = new Set([...rows.keys(), ...available.keys()]);
  const previewId = archive.hash(
    encode([
      config.region,
      config.bucket,
      config.prefix,
      config.endpoint,
      projectId,
      root,
      id,
      title,
      files.mode,
      pullOnly,
      head?.revision,
      bound?.revision,
      files.entries,
      files.emptyDirectories,
      filePlan.signature,
      items,
      [...available],
      [...skipped],
    ]),
  );
  const projectPreview = {
    previewId,
    mode: files.mode,
    files: filePlan.count,
    bytes: filePlan.bytes,
    memories: (pullOnly ? incoming : notes.notes).filter((n) => n.status === "active").length,
    threads: [...keys].filter((k) => !skipped.has(k)).length,
    skipped: skipped.size,
    conflicts: filePlan.conflicts,
  };
  if (preview) return { projectPreview, result: "ok" as const };
  if (target.previewId !== previewId) return yield* fail("conflict");

  let downloaded = filePlan.downloads > 0;
  for (const key of keys) {
    if (skipped.has(key)) continue;
    const entry = available.get(key);
    const here = entry
      ? yield* deps.threads.read(entry.threadId).pipe(Effect.mapError(() => fail("busy")))
      : undefined;
    const messages = here?.messages ?? [];
    if (
      entry &&
      (here?.projectId !== projectId ||
        entry.digest !== historyId(messages) ||
        entry.title !== here.title)
    )
      return yield* fail("busy");
    const other = rows.get(key);
    const there = other ? yield* io(() => transfer.messages(other, messages)) : [];
    // A busy thread can lag several project revisions. Only compare to its own last sync.
    const priorCount = conversations[key]?.messages ?? 0;
    if ((entry && messages.length < priorCount) || there.length < priorCount)
      return yield* fail("conflict");
    if (!prefix(messages, there) && !prefix(there, messages)) return yield* fail("conflict");
    let threadId = entry?.threadId;
    if (other && there.length > messages.length) {
      downloaded = true;
      threadId = yield* deps.threads
        .apply({
          projectId,
          syncId: key,
          title: other.title,
          messages: there,
          baseCount: messages.length,
          ...(entry ? { threadId: entry.threadId } : {}),
        })
        .pipe(Effect.mapError(() => fail("conflict")));
    } else if (!pullOnly && here && messages.length > there.length) {
      rows.set(key, yield* io(() => transfer.writeThread(key, here.title, messages, other)));
    }
    if (threadId) conversations[key] = { threadId, messages: rows.get(key)?.messages ?? 0 };
  }
  const resources = yield* io(() => filePlan.apply());
  const timestamp = DateTime.formatIso(yield* DateTime.now);
  let revision = head?.revision;
  let result: OssSyncSnapshot["result"] =
    !downloaded && revision === bound?.revision ? "unchanged" : "downloaded";
  if (!pullOnly) {
    const bytes = encode(
      notes.notes.map(({ id, scope, text, pinned, status }) => ({
        id,
        scope,
        text,
        pinned,
        status,
      })),
    );
    const memory =
      archive.hash(bytes) === remote?.memory
        ? remote.memory
        : yield* io(() => transfer.writeNotes(bytes));
    const data: ProjectData = {
      id,
      title,
      mode: files.mode,
      threads: [...rows.values()],
      ...resources,
      memory,
      updatedAt: timestamp,
    };
    if (!remote || !Equal.equals({ ...remote, updatedAt: timestamp }, data)) {
      revision = (yield* io(() => archive.publish(data, head?.revision))).revision;
      result = "uploaded";
    }
  }
  if (!revision) return yield* fail("storage");
  const links = yield* deps.sql.withTransaction(applyNotes(deps.sql, scope, notes));
  const link: Link = {
    projectId,
    root,
    title,
    cloudId: id,
    mode: files.mode,
    revision,
    conversations,
    links,
    lastSync: timestamp,
  };
  return { projectPreview, result, link };
});
