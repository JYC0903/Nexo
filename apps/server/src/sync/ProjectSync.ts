import {
  NonNegativeInt,
  OssProjectBinding,
  ThreadId,
  type OssProjectProgress,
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
import { planHistory } from "./ProjectHistory.ts";
import { encode, projectTransfer } from "./ProjectTransfer.ts";
import { createArchive, historyId, sha, type ArchiveStore } from "./SyncArchive.ts";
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
    Schema.Struct({
      threadId: ThreadId,
      messages: NonNegativeInt,
      links: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      memoryRevision: Schema.optionalKey(Schema.String),
    }),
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
  threads: Pick<Effect.Success<typeof makeSyncThreads>, "list" | "read" | "apply">;
  sql: SqlClient.SqlClient;
  store: (config: OssSyncConfig) => ArchiveStore;
};
export const syncProject = Effect.fn("OssSync.project")(function* (
  deps: ProjectDeps,
  state: { config: OssSyncConfig; bindings: readonly OssSyncBinding[]; projects?: readonly Link[] },
  target: OssProjectTarget,
  preview: boolean,
  report?: (progress: OssProjectProgress) => void,
) {
  const { projectId } = target;
  report?.({ projectId, phase: "scan", current: 0, total: 0, item: "" });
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
  const transfer = projectTransfer(archive, id, title, credentials, report, projectId);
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
  let scanned = 0;
  for (const threadId of localIds) {
    report?.({ projectId, phase: "scan", current: ++scanned, total: localIds.size, item: "" });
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
  // Busy conversations can miss several project revisions. Keep their own baseline
  // until they catch up, without storing plaintext memory text in the local link.
  const baselines = new Map<string, ReadonlyMap<string, ProjectData["threads"][number]>>();
  if (base && bound) baselines.set(bound.revision, new Map(base.threads.map((t) => [t.id, t])));
  const threadPlans = new Map<string, ReturnType<typeof planNotes>>();
  const noteInputs = [];
  let threadMemories = 0;
  for (const key of keys) {
    if (skipped.has(key)) continue;
    const localId = available.get(key)?.threadId;
    const localNotes = localId
      ? (yield* readNotes(deps.sql, { projectId, threadId: localId })).filter(
          (n) => n.scope === "thread",
        )
      : [];
    const incomingNotes = rows.get(key)?.notes ?? [];
    if (incomingNotes.some((n) => n.scope !== "thread")) return yield* fail("invalid");
    const previous = conversations[key];
    if (!localNotes.length && !incomingNotes.length && !previous?.links) continue;
    const revision = previous?.memoryRevision ?? bound?.revision;
    if (revision && !baselines.has(revision)) {
      const old = yield* io(() => archive.load(id, revision));
      baselines.set(revision, new Map(old.data.threads.map((t) => [t.id, t])));
    }
    const original = previous && revision ? (baselines.get(revision)?.get(key)?.notes ?? []) : [];
    const plan = yield* Effect.try({
      try: () => planNotes(localNotes, original, incomingNotes, previous?.links ?? {}),
      catch: () => fail("conflict"),
    });
    if (plan.notes.some((n) => sensitive(n.text) || isSensitiveMemory(n.text)))
      return yield* fail("sensitive");
    threadMemories += (pullOnly ? incomingNotes : plan.notes).filter(
      (n) => n.status === "active",
    ).length;
    threadPlans.set(key, plan);
    noteInputs.push([key, localNotes]);
  }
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
      noteInputs,
      [...available],
      [...skipped],
    ]),
  );
  const projectPreview = {
    previewId,
    mode: files.mode,
    files: filePlan.count,
    bytes: filePlan.bytes,
    memories:
      threadMemories +
      (pullOnly ? incoming : notes.notes).filter((n) => n.status === "active").length,
    threads: [...keys].filter((k) => !skipped.has(k)).length,
    skipped: skipped.size,
    conflicts: filePlan.conflicts,
  };
  if (preview) return { projectPreview, result: "ok" as const };
  if (target.previewId !== previewId) return yield* fail("conflict");

  let downloaded = filePlan.downloads > 0;
  let processed = 0;
  for (const key of keys) {
    if (skipped.has(key)) continue;
    const entry = available.get(key);
    const other = rows.get(key);
    report?.({
      projectId,
      phase: "threads",
      current: ++processed,
      total: projectPreview.threads,
      item: entry?.title ?? other?.title ?? "",
    });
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
    const there = other ? yield* io(() => transfer.messages(other, messages)) : [];
    // A busy thread can lag several project revisions. Only compare to its own last sync.
    const priorCount = conversations[key]?.messages ?? 0;
    if ((entry && messages.length < priorCount) || there.length < priorCount)
      return yield* fail("conflict");
    const plan = planHistory(messages, there, priorCount, here?.legacyIndices ?? [], other?.repair);
    if (!plan) return yield* fail("conflict");
    let threadId = entry?.threadId;
    if (other && plan.messages.length > messages.length) {
      downloaded = true;
      threadId = yield* deps.threads
        .apply({
          projectId,
          syncId: key,
          title: other.title,
          messages: plan.messages,
          baseCount: messages.length,
          ...(plan.applyRepair ? { repair: plan.applyRepair } : {}),
          ...(entry ? { threadId: entry.threadId } : {}),
        })
        .pipe(Effect.mapError(() => fail("conflict")));
    }
    if (!pullOnly && here && plan.messages.length > there.length) {
      const next = yield* io(() => transfer.writeThread(key, here.title, plan.messages, other));
      const repair = plan.publishRepair ?? other?.repair;
      rows.set(key, { ...other, ...next, ...(repair ? { repair } : {}) });
    }
    const row = rows.get(key);
    const threadPlan = threadPlans.get(key);
    if (!threadId || !row) return yield* fail("conflict");
    if (!pullOnly && threadPlan?.notes.length) rows.set(key, { ...row, notes: threadPlan.notes });
    conversations[key] = { threadId, messages: row.messages };
  }
  const resources = yield* io(() => filePlan.apply());
  const timestamp = DateTime.formatIso(yield* DateTime.now);
  let revision = head?.revision;
  let result: OssSyncSnapshot["result"] =
    !downloaded && revision === bound?.revision ? "unchanged" : "downloaded";
  if (!pullOnly) {
    report?.({ projectId, phase: "publish", current: 0, total: 0, item: "" });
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
  const currentRevision = revision;
  const links = yield* deps.sql.withTransaction(
    Effect.gen(function* () {
      const projectLinks = yield* applyNotes(deps.sql, scope, notes);
      for (const [key, plan] of threadPlans) {
        const entry = conversations[key];
        if (!entry) return yield* fail("conflict");
        const mapping = yield* applyNotes(deps.sql, { projectId, threadId: entry.threadId }, plan);
        conversations[key] = { ...entry, links: mapping, memoryRevision: currentRevision };
      }
      return projectLinks;
    }),
  );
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
    auto: bound?.auto ?? false,
    lastError: null,
    threads: projectPreview.threads,
    files: projectPreview.files,
    skipped: projectPreview.skipped,
    conflicts: projectPreview.conflicts,
  };
  return { projectPreview, result, link };
});
