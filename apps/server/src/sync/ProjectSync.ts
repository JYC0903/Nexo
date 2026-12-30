import {
  ThreadId,
  type OssProjectProgress,
  type OssProjectTarget,
  type OssSkippedThread,
  type OssSyncConfig,
  type OssSyncSnapshot,
  type ProjectId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ProjectOperationError } from "../project/ProjectService.ts";
import { projectArchive, type AttachmentBlob, type ProjectData } from "./ProjectArchive.ts";
import { planHistory } from "./ProjectHistory.ts";
import { digestLocalFile, encode, projectTransfer } from "./ProjectTransfer.ts";
import {
  createArchive,
  historyId,
  sameAttachments,
  sameMessageCore,
  sameSyncMessage,
  sameSyncMessages,
  sha,
  type ArchiveStore,
  type SyncMessage,
} from "./SyncArchive.ts";
import { gitState, projectFiles } from "./SyncFiles.ts";
import { applyNotes, planCloudNotes, planNotes, readNotes } from "./SyncNotes.ts";
import type { MemoryItem } from "@t3tools/contracts";
import type { makeSyncThreads } from "./SyncThreads.ts";
import { fail, io, syncLabel } from "./SyncIO.ts";
import type { ProjectLink, SyncState } from "./SyncStore.ts";

type Link = ProjectLink;
type Direction = OssProjectTarget["direction"];
type NotePlan = ReturnType<typeof planNotes>;
type Files = Awaited<ReturnType<typeof projectFiles>>;
type ThreadSummary = { threadId: ThreadId; title: string; digest: string };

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
  device: string;
  attachmentsDir?: string;
};

type Scanned = {
  readonly target: OssProjectTarget;
  readonly direction: Direction;
  readonly projectId: ProjectId;
  readonly root: string;
  readonly bound: Link | undefined;
  readonly id: string;
  readonly archive: ReturnType<typeof projectArchive>;
  readonly head: { readonly revision: string; readonly data: ProjectData } | undefined;
  readonly remote: ProjectData | undefined;
  readonly base: ProjectData | undefined;
  readonly title: string;
  readonly files: Files;
  readonly git: string;
  readonly gitMismatch: boolean;
  readonly nestedRoots: readonly string[];
  readonly transfer: ReturnType<typeof projectTransfer>;
  readonly scope: { readonly projectId: ProjectId };
  readonly items: readonly MemoryItem[];
  readonly incoming: Awaited<ReturnType<ReturnType<typeof projectTransfer>["notes"]>>;
  readonly prior: Awaited<ReturnType<ReturnType<typeof projectTransfer>["notes"]>>;
  readonly notes: NotePlan;
  readonly rows: Map<string, ProjectData["threads"][number]>;
  readonly binding: readonly SyncState["bindings"][number][];
  readonly conversations: Record<string, Link["conversations"][string]>;
  readonly available: Map<
    string,
    ThreadSummary & { messages: readonly SyncMessage[]; legacyIndices: readonly number[] }
  >;
  readonly excluded: Set<string>;
  readonly keys: Set<string>;
  readonly baselines: Map<string, ReadonlyMap<string, ProjectData["threads"][number]>>;
  readonly threadPlans: Map<string, NotePlan>;
  readonly pullOnly: boolean;
  readonly overwrite: boolean;
  readonly previewId: string;
  readonly projectPreview: NonNullable<OssSyncSnapshot["projectPreview"]>;
};

const scanProject = Effect.fn("OssSync.scan")(function* (
  deps: ProjectDeps,
  state: SyncState,
  target: OssProjectTarget,
  report?: (progress: OssProjectProgress) => void,
) {
  const { projectId, direction } = target;
  report?.({ projectId, phase: "scan", current: 0, total: 0, item: "" });
  const projects = yield* deps.projects;
  const local = projects.find((p) => p.id === projectId && !p.archivedAt);
  if (!local) return yield* fail("invalid");
  const root = local.workspaceRoot;
  const bound = state.projects.find((p) => p.projectId === projectId);
  if (bound && (bound.root !== root || (target.cloudId && target.cloudId !== bound.cloudId)))
    return yield* fail("conflict");
  if (direction === "upload" && !bound && target.cloudId) return yield* fail("conflict");
  if (direction === "download" && !bound && !target.cloudId) return yield* fail("notFound");
  const { config } = state;
  const store = yield* Effect.try({ try: () => deps.store(config), catch: () => fail("config") });
  const archive = projectArchive(store, config.recoveryKey);
  const legacy = createArchive(store, config.recoveryKey);
  const id = bound?.cloudId ?? target.cloudId ?? legacy.streamId("project", projectId);
  if (state.projects.some((p) => p.cloudId === id && p.projectId !== projectId))
    return yield* fail("conflict");
  const pullOnly = !bound && !!target.cloudId;
  // File mirroring on a bound fetch does not imply deleting local conversations.
  const overwrite = direction === "download" && !!bound;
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
  const nestedRoots = projects.filter((p) => p !== local).map((p) => p.workspaceRoot);
  const files = yield* io(() =>
    projectFiles(root, remote?.mode ?? target.mode, nestedRoots, direction),
  );
  const git = yield* io(() => gitState(root));
  // An upload publishes the local Git state, so a mismatch only matters when fetching.
  const gitMismatch = direction === "download" ? Boolean(remote?.git && remote.git !== git) : false;
  const transfer = projectTransfer(
    archive,
    id,
    title,
    report,
    projectId,
    deps.attachmentsDir ?? "",
    direction,
  );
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
    try: () =>
      overwrite
        ? planCloudNotes(items, incoming, bound?.links ?? {})
        : planNotes(items, prior, incoming, bound?.links ?? {}),
    catch: () => fail("conflict"),
  });
  const rows = new Map<string, ProjectData["threads"][number]>(
    remote?.threads.map((t) => [t.id, t]),
  );
  const localThreads = yield* deps.threads.list(projectId);
  const localIds = new Set(localThreads.map(({ id }) => id));
  const binding = state.bindings.filter((b) => b.projectId === projectId);
  const identity = new Map<ThreadId, string>();
  for (const b of binding) identity.set(b.threadId, b.syncId);
  // A previous download may have imported the conversation before saving its local link.
  for (const key of rows.keys())
    identity.set(
      ThreadId.make("thread:import:" + sha("nexo-sync\n" + key + "\nsync-v1").slice(0, 32)),
      key,
    );
  for (const [key, value] of Object.entries(bound?.conversations ?? {}))
    identity.set(value.threadId, key);
  const conversations: Record<string, Link["conversations"][string]> = { ...bound?.conversations };
  const available = new Map<
    string,
    ThreadSummary & { messages: readonly SyncMessage[]; legacyIndices: readonly number[] }
  >();
  const excluded = new Set<string>();
  const skippedThreads: OssSkippedThread[] = [];
  let scanned = 0;
  for (const { id: threadId, title } of localThreads.toSorted((a, b) => a.id.localeCompare(b.id))) {
    report?.({ projectId, phase: "scan", current: ++scanned, total: localIds.size, item: "" });
    const key = identity.get(threadId) ?? legacy.streamId("thread", projectId, threadId);
    // A cloud manifest is not a deletion log. Local-only threads and their
    // memories must stay out of the entire fetch plan, including repeat fetches.
    if (direction === "download" && !rows.has(key)) continue;
    const localThread = yield* deps.threads.read(threadId, direction).pipe(
      Effect.catchTags({
        SyncThreadError: (error) =>
          Effect.succeed({ skipReason: error.skipReason ?? ("unavailable" as const) }),
      }),
    );
    if ("skipReason" in localThread || !localThread.messages.length) {
      excluded.add(key);
      skippedThreads.push({
        threadId,
        title: syncLabel(title, config).replace(/\s+/g, " ").trim(),
        reason: "skipReason" in localThread ? localThread.skipReason : "empty",
      });
      continue;
    }
    if (localThread.projectId !== projectId || available.has(key)) return yield* fail("conflict");
    available.set(key, {
      threadId,
      title: localThread.title,
      digest: historyId(localThread.messages),
      messages: localThread.messages,
      legacyIndices: localThread.legacyIndices,
    });
  }
  // Absent links (deleted or archived locally) still protect the remote row from
  // re-import or modification, but are not active conversations skipped this run.
  for (const [key, value] of Object.entries(conversations)) {
    if (!localIds.has(value.threadId)) excluded.add(key);
  }
  const keys = new Set([...rows.keys(), ...available.keys()]);
  const baselines = new Map<string, ReadonlyMap<string, ProjectData["threads"][number]>>();
  if (base && bound) baselines.set(bound.revision, new Map(base.threads.map((t) => [t.id, t])));
  const threadPlans = new Map<string, NotePlan>();
  const noteInputs: Array<readonly [string, readonly MemoryItem[]]> = [];
  let threadMemories = 0;
  for (const key of keys) {
    if (excluded.has(key)) continue;
    const localId = available.get(key)?.threadId;
    const localNotes = localId
      ? (yield* readNotes(deps.sql, { projectId, threadId: localId })).filter(
          (n) => n.scope === "thread",
        )
      : [];
    const incomingNotes = rows.get(key)?.notes ?? [];
    if (incomingNotes.some((n) => n.scope !== "thread")) return yield* fail("invalid");
    // Keep the local identity, but publish from scratch if a previously linked
    // conversation is no longer present in this manifest.
    const previous = rows.has(key) ? conversations[key] : undefined;
    if (!localNotes.length && !incomingNotes.length && !previous?.links) continue;
    const revision = previous?.memoryRevision ?? bound?.revision;
    if (revision && !baselines.has(revision)) {
      const old = yield* io(() => archive.load(id, revision));
      baselines.set(revision, new Map(old.data.threads.map((t) => [t.id, t])));
    }
    const original = previous && revision ? (baselines.get(revision)?.get(key)?.notes ?? []) : [];
    const plan = yield* Effect.try({
      try: () =>
        overwrite
          ? planCloudNotes(localNotes, incomingNotes, previous?.links ?? {})
          : planNotes(localNotes, original, incomingNotes, previous?.links ?? {}),
      catch: () => fail("conflict"),
    });
    threadMemories += (pullOnly ? incomingNotes : plan.notes).filter(
      (n) => n.status === "active",
    ).length;
    threadPlans.set(key, plan);
    noteInputs.push([key, localNotes]);
  }
  const fileSignature = archive.hash(
    encode(files.entries.map((entry) => [entry.path, entry.size])),
  );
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
      direction,
      pullOnly,
      head?.revision,
      bound?.revision,
      files.entries,
      files.emptyDirectories,
      files.overLimit,
      fileSignature,
      items,
      noteInputs,
      [...available].map(([key, value]) => [key, value.title, value.digest]),
      [...excluded],
    ]),
  );
  const projectPreview = {
    previewId,
    mode: files.mode,
    files: files.entries.length,
    bytes: files.entries.reduce((sum, entry) => sum + entry.size, 0),
    memories:
      threadMemories +
      (pullOnly ? incoming : notes.notes).filter((n) => n.status === "active").length,
    threads: [...keys].filter((k) => !excluded.has(k)).length,
    skipped: skippedThreads.length,
    ...(skippedThreads.length ? { skippedThreads } : {}),
    conflicts: 0,
    pendingFiles: 0,
    gitMismatch,
  };
  return {
    target,
    direction,
    projectId,
    root,
    bound,
    id,
    archive,
    head,
    remote,
    base,
    title,
    files,
    git,
    gitMismatch,
    nestedRoots,
    transfer,
    scope,
    items,
    incoming,
    prior,
    notes,
    rows,
    binding,
    conversations,
    available,
    excluded,
    keys,
    baselines,
    threadPlans,
    pullOnly,
    overwrite,
    previewId,
    projectPreview,
  };
});

type Plan = {
  readonly direction: Direction;
  readonly filePlan: Awaited<ReturnType<Scanned["transfer"]["planFiles"]>>;
  readonly conflicts: number;
  readonly alreadyUploaded: boolean;
};

type Overwrite = NonNullable<NonNullable<OssSyncSnapshot["projectPreview"]>["overwrite"]>;

// A fetch can extend a history, but it cannot shorten it or rewrite either
// side of a fork. Keep the proven legacy repair path for omitted replies.
function fetchHistory(
  local: { messages: readonly SyncMessage[]; legacyIndices: readonly number[] },
  cloud: readonly SyncMessage[],
  row: ProjectData["threads"][number],
  priorCount: number,
) {
  const messages = local.messages;
  if (messages.length > cloud.length && cloud.every((m, i) => sameSyncMessage(m, messages[i])))
    return { kind: "ahead" } as const;
  if (messages.length <= cloud.length && messages.every((m, i) => sameMessageCore(m, cloud[i])))
    return { kind: "extend" } as const;
  if (row.repair) {
    const history = planHistory(messages, cloud, priorCount, local.legacyIndices, row.repair);
    if (history?.applyRepair && sameSyncMessages(history.messages, cloud))
      return { kind: "repair", repair: history.applyRepair } as const;
  }
  return { kind: "fork" } as const;
}

const inspectOverwrite = Effect.fn("OssSync.inspectOverwrite")(function* (
  scan: Scanned,
  plan: Plan,
) {
  const messages = new Map<string, readonly SyncMessage[]>();
  const histories = new Map<string, ReturnType<typeof fetchHistory>>();
  const threadChanges: Array<Overwrite["threadChanges"][number]> = [];
  const { deletedFiles } = plan.filePlan;
  if (!scan.overwrite) {
    // Initial linking only removes files absent from the cloud. Keep the existing
    // import rules for matching files, conversations, attachments and memories.
    return {
      messages,
      histories,
      attachmentSignature: "",
      impact: {
        threads: 0,
        threadChanges,
        files: deletedFiles,
        deletedFiles,
        filePaths: plan.filePlan.overwritePaths,
        memories: 0,
      },
    };
  }
  let threads = 0;
  let memories = scan.notes.changes.filter((change) => change.before).length;
  for (const [key, local] of scan.available) {
    if (scan.excluded.has(key)) continue;
    const row = scan.rows.get(key);
    if (!row) continue;
    const cloud = yield* io(() => scan.transfer.messages(row, local.messages));
    messages.set(key, cloud);
    const history = fetchHistory(local, cloud, row, scan.conversations[key]?.messages ?? 0);
    histories.set(key, history);
    if (history.kind === "ahead") {
      // Do not apply the empty/older cloud memory set to the local continuation.
      scan.threadPlans.delete(key);
      continue;
    }
    if (history.kind === "fork") {
      // Cloud notes belong to the new branch, never to the existing local thread.
      scan.threadPlans.set(
        key,
        yield* Effect.try({
          try: () => planCloudNotes([], row.notes ?? [], {}),
          catch: () => fail("conflict"),
        }),
      );
      continue;
    }
    const repair = history.kind === "repair" ? history.repair : undefined;
    const inserted = repair ? repair.through - repair.positions.length : 0;
    let changed = 0;
    for (const [i, message] of local.messages.entries()) {
      const incoming = cloud[repair?.positions[i] ?? i + inserted];
      if (
        incoming?.attachments?.length &&
        !sameAttachments(message.attachments, incoming.attachments)
      )
        changed++;
    }
    const action = changed ? "replace" : local.title !== row.title ? "rename" : null;
    if (action) {
      threads++;
      if (threadChanges.length < 12)
        threadChanges.push({ title: local.title, action, messages: changed });
    }
    const notePlan = scan.threadPlans.get(key);
    memories += notePlan?.changes.filter((change) => change.before).length ?? 0;
  }
  // Existing attachment bytes can change independently of the conversation metadata.
  if (scan.remote?.attachments?.length)
    for (const [key, row] of scan.rows)
      if (!scan.excluded.has(key) && !messages.has(key))
        messages.set(key, yield* io(() => scan.transfer.messages(row, [])));
  const attachments = yield* io(() =>
    scan.transfer.inspectAttachments(scan.remote?.attachments ?? [], [...messages.values()].flat()),
  );
  const files = plan.filePlan.overwriteCount + attachments.changed.length;
  const filePaths = [...plan.filePlan.overwritePaths, ...attachments.changed].slice(0, 12);
  return {
    messages,
    histories,
    attachmentSignature: attachments.signature,
    impact:
      threads || files || memories
        ? {
            threads,
            preservesLocalThreads: true as const,
            threadChanges,
            files,
            filePaths,
            memories,
            ...(deletedFiles && { deletedFiles }),
          }
        : undefined,
  };
});

function sameNotes(
  a: ReadonlyArray<{ id: string; scope: string; text: string; pinned: boolean; status: string }>,
  b: ReadonlyArray<{ id: string; scope: string; text: string; pinned: boolean; status: string }>,
) {
  if (a.length !== b.length) return false;
  const key = (note: (typeof a)[number]) =>
    [note.id, note.scope, note.text, note.pinned, note.status].join("\u0000");
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.every((value, index) => value === right[index]);
}

const matchesLocal = Effect.fn("OssSync.matchesLocal")(function* (
  scan: Scanned,
  data: ProjectData,
) {
  const entries = new Map(scan.files.entries.map((entry) => [entry.path, entry]));
  const accepted = data.files.filter((file) => scan.files.accepts(file.path));
  if (accepted.length !== entries.size) return false;
  for (const file of accepted) {
    const entry = entries.get(file.path);
    if (!entry) return false;
    if ((yield* io(() => digestLocalFile(scan.files, entry))) !== file.sha) return false;
  }
  const dirs = (data.emptyDirectories ?? []).filter(scan.files.accepts).toSorted();
  if (
    dirs.length !== scan.files.emptyDirectories.length ||
    dirs.some((dir, index) => dir !== scan.files.emptyDirectories[index])
  )
    return false;
  const rows = new Map(data.threads.map((thread) => [thread.id, thread]));
  for (const [key, info] of scan.available) {
    const row = rows.get(key);
    if (!row || scan.excluded.has(key)) return false;
    const messages = yield* io(() => scan.transfer.messages(row, info.messages));
    if (historyId(messages) !== info.digest || row.title !== info.title) return false;
  }
  if (scan.available.size !== rows.size) return false;
  if (!sameNotes(scan.notes.notes, yield* io(() => scan.transfer.notes(data.memory)))) return false;
  for (const [key, plan] of scan.threadPlans) {
    const row = rows.get(key);
    if (!sameNotes(plan.notes, row?.notes ?? [])) return false;
  }
  return true;
});

const planProject = Effect.fn("OssSync.plan")(function* (
  deps: ProjectDeps,
  scan: Scanned,
  report?: (progress: OssProjectProgress) => void,
  options?: { keepCloudFiles?: boolean },
) {
  const { bound, head, direction, base, files, transfer } = scan;
  let alreadyUploaded = false;
  if (direction === "upload") {
    if (bound && !head) return yield* fail("notFound");
    if (bound && head && head.revision !== bound.revision) {
      // An interrupted upload may already have published the manifest. Adopt it when the
      // cloud copy equals local instead of reporting a false remote change.
      if (!(yield* matchesLocal(scan, head.data))) return yield* fail("remoteChanges");
      alreadyUploaded = true;
    } else if (bound && head) {
      // A fetch advances the project revision even if a busy conversation was skipped.
      for (const row of head.data.threads) {
        const previous = bound.conversations[row.id];
        const local = scan.available.get(row.id);
        if (!previous || !local || row.messages <= previous.messages) continue;
        if (row.messages > local.messages.length) return yield* fail("remoteChanges");
        const cloud = yield* io(() => transfer.messages(row, local.messages));
        const history = planHistory(
          local.messages,
          cloud,
          previous.messages,
          local.legacyIndices,
          row.repair,
        );
        if (history?.messages.length !== local.messages.length) return yield* fail("remoteChanges");
      }
    }
  } else if (bound && base && !scan.overwrite) {
    // A download must not silently overwrite local edits made since the last sync.
    const changed = yield* Effect.gen(function* () {
      const baseFiles = new Map(base.files.map((file) => [file.path, file.sha]));
      const entries = new Map(files.entries.map((entry) => [entry.path, entry]));
      for (const [path, sha] of baseFiles) {
        if (!files.accepts(path)) continue;
        const entry = entries.get(path);
        if (!entry) return true;
        if ((yield* io(() => digestLocalFile(files, entry))) !== sha) return true;
      }
      for (const path of entries.keys()) if (!baseFiles.has(path)) return true;
      const baseDirs = (base.emptyDirectories ?? []).filter(files.accepts).toSorted();
      if (
        baseDirs.length !== files.emptyDirectories.length ||
        baseDirs.some((dir, index) => dir !== files.emptyDirectories[index])
      )
        return true;
      const baseProjectNotes = yield* io(() => transfer.notes(base.memory));
      const projectPlan = yield* Effect.try({
        try: () => planNotes(scan.items, baseProjectNotes, baseProjectNotes, bound.links ?? {}),
        catch: () => fail("conflict"),
      });
      if (!sameNotes(projectPlan.notes, baseProjectNotes)) return true;
      const baseRows = new Map(base.threads.map((thread) => [thread.id, thread]));
      for (const [key, info] of scan.available) {
        if (scan.excluded.has(key)) continue;
        const previous = scan.conversations[key];
        if (!previous) return true;
        const row = baseRows.get(key);
        if (!row) return true;
        const baseMessages = yield* io(() => transfer.messages(row, info.messages));
        const priorCount = previous.messages;
        if (info.messages.length < priorCount || baseMessages.length < priorCount) return true;
        const prefix = baseMessages.slice(0, info.messages.length);
        if (
          info.messages.some((message, index) => !sameMessageCore(message, prefix[index])) ||
          row.title !== info.title
        )
          return true;
        const revision = previous.memoryRevision ?? bound.revision;
        if (!scan.baselines.has(revision)) {
          const old = yield* io(() => scan.archive.load(scan.id, revision));
          scan.baselines.set(
            revision,
            new Map(old.data.threads.map((thread) => [thread.id, thread])),
          );
        }
        const memoryRow = scan.baselines.get(revision)?.get(key);
        if (!memoryRow) return true;
        const localNotes = (yield* readNotes(deps.sql, {
          projectId: scan.projectId,
          threadId: info.threadId,
        })).filter((note) => note.scope === "thread");
        const original = previous.memoryRevision ? (memoryRow.notes ?? []) : [];
        if (localNotes.length || original.length || previous.links) {
          const plan = yield* Effect.try({
            try: () => planNotes(localNotes, original, original, previous.links ?? {}),
            catch: () => fail("conflict"),
          });
          if (!sameNotes(plan.notes, original)) return true;
        }
      }
      for (const key of scan.available.keys())
        if (!scan.excluded.has(key) && !scan.conversations[key]) return true;
      return false;
    }).pipe(
      Effect.catchTags({
        OssSyncError: (error) =>
          error.reason === "conflict" ? Effect.fail(fail("localChanges")) : Effect.fail(error),
      }),
    );
    if (changed) return yield* fail("localChanges");
  }
  report?.({
    projectId: scan.projectId,
    phase: direction === "upload" ? "upload" : "download",
    current: 0,
    total: 0,
    item: "",
  });
  const filePlan = yield* io(() =>
    scan.transfer.planFiles(
      scan.files,
      scan.remote,
      scan.base,
      direction,
      scan.overwrite,
      !options?.keepCloudFiles,
    ),
  );
  return {
    direction,
    filePlan,
    conflicts: filePlan.conflicts,
    alreadyUploaded,
  };
});

type Applied = {
  readonly downloaded: boolean;
  readonly continueThreadId?: ThreadId;
  readonly resources: {
    readonly files: ProjectData["files"];
    readonly emptyDirectories: string[];
    readonly attachments?: readonly AttachmentBlob[];
  };
  readonly removedFiles: readonly ProjectData["files"][number][];
  readonly timestamp: string;
};

const applyProject = Effect.fn("OssSync.apply")(function* (
  deps: ProjectDeps,
  scan: Scanned,
  plan: Plan,
  report?: (progress: OssProjectProgress) => void,
  inspected?: Effect.Success<ReturnType<typeof inspectOverwrite>>,
) {
  const { direction } = plan;
  let downloaded =
    plan.filePlan.downloads > 0 ||
    plan.filePlan.removed > 0 ||
    (scan.overwrite &&
      (scan.notes.changes.length > 0 ||
        [...scan.threadPlans.values()].some((notePlan) => notePlan.changes.length > 0)));
  let processed = 0;
  const cloudMessages: SyncMessage[] = [];
  const uploadMessages: SyncMessage[] = [];
  let latest: { threadId: ThreadId; at: number } | undefined;
  const recordThread = (threadId: ThreadId, messages: readonly SyncMessage[]) => {
    const at = Date.parse(messages.at(-1)?.createdAt ?? "") || 0;
    if (!latest || at > latest.at) latest = { threadId, at };
  };
  const syncThread = (input: Parameters<typeof deps.threads.apply>[0]) =>
    deps.threads.apply(input).pipe(Effect.mapError(() => fail("conflict")));
  for (const key of scan.keys) {
    if (scan.excluded.has(key)) continue;
    const entry = scan.available.get(key);
    const other = scan.rows.get(key);
    report?.({
      projectId: scan.projectId,
      phase: "threads",
      current: ++processed,
      total: scan.projectPreview.threads,
      item: entry?.title ?? other?.title ?? "",
    });
    const here = entry
      ? yield* deps.threads
          .read(entry.threadId, direction)
          .pipe(Effect.mapError(() => fail("busy")))
      : undefined;
    const messages = here?.messages ?? [];
    if (
      entry &&
      (here?.projectId !== scan.projectId ||
        entry.digest !== historyId(messages) ||
        entry.title !== here.title)
    )
      return yield* fail("busy");
    const there =
      inspected?.messages.get(key) ??
      (other ? yield* io(() => scan.transfer.messages(other, messages)) : []);
    cloudMessages.push(...there);
    if (direction === "download" && scan.overwrite) {
      if (!other) return yield* fail("conflict");
      const history = inspected?.histories.get(key);
      if (entry && !history) return yield* fail("conflict");
      if (entry && history?.kind === "ahead") {
        scan.conversations[key] = {
          ...scan.conversations[key],
          threadId: entry.threadId,
          messages: other.messages,
        };
        continue;
      }
      let threadId = entry?.threadId;
      if (entry && history?.kind !== "fork") {
        if (here?.title !== other.title || !sameSyncMessages(messages, there)) {
          threadId = yield* syncThread({
            projectId: scan.projectId,
            syncId: key,
            title: other.title,
            messages: there,
            baseCount: messages.length,
            threadId: entry.threadId,
            ...(history?.kind === "repair" ? { repair: history.repair } : {}),
          });
          downloaded = true;
          recordThread(threadId, there);
        }
      } else {
        // Derive a stable local branch key so retries before saveLink reuse the
        // same cloud import. The original thread stays intact and can upload later.
        const branch = entry
          ? sha(encode(["local-branch", key, entry.threadId])).slice(0, 32)
          : undefined;
        if (
          branch &&
          (scan.rows.has(branch) || scan.conversations[branch] || scan.available.has(branch))
        )
          return yield* fail("conflict");
        threadId = yield* syncThread({
          projectId: scan.projectId,
          syncId: key,
          title: other.title,
          messages: there,
          baseCount: 0,
          ...(branch && { handoffId: "sync-fork-" + branch }),
        });
        if (entry && branch) {
          if (threadId === entry.threadId) return yield* fail("conflict");
          scan.conversations[branch] = { threadId: entry.threadId, messages: 0 };
        }
        downloaded = true;
        recordThread(threadId, there);
      }
      if (!threadId) return yield* fail("conflict");
      scan.rows.set(key, other);
      scan.conversations[key] = { threadId, messages: other.messages };
      continue;
    }
    const priorCount = other ? (scan.conversations[key]?.messages ?? 0) : 0;
    if ((entry && messages.length < priorCount) || there.length < priorCount)
      return yield* fail("conflict");
    const history = planHistory(
      messages,
      there,
      priorCount,
      here?.legacyIndices ?? [],
      other?.repair,
    );
    if (!history) return yield* fail("conflict");
    let threadId = entry?.threadId;
    if (direction === "upload" && !scan.pullOnly) {
      // Only local changes cross to the cloud; remote progress must be fetched first.
      if (history.messages.length !== messages.length) return yield* fail("conflict");
      if (!sameSyncMessages(history.messages, there)) {
        const next = yield* io(() =>
          scan.transfer.writeThread(key, here!.title, history.messages, other),
        );
        const repair = history.publishRepair ?? other?.repair;
        scan.rows.set(key, { ...other, ...next, ...(repair ? { repair } : {}) });
      }
      uploadMessages.push(...history.messages);
    } else if (
      direction === "download" &&
      other &&
      (!sameSyncMessages(history.messages, messages) ||
        (history.messages.length === there.length && here?.title !== other.title))
    ) {
      downloaded = true;
      threadId = yield* syncThread({
        projectId: scan.projectId,
        syncId: key,
        title: other.title,
        messages: history.messages,
        baseCount: messages.length,
        ...(history.applyRepair ? { repair: history.applyRepair } : {}),
        ...(entry ? { threadId: entry.threadId } : {}),
      });
      recordThread(threadId, there);
    } else if (
      history.messages.length > messages.length ||
      history.messages.length > there.length
    ) {
      return yield* fail("conflict");
    }
    let row = scan.rows.get(key);
    const threadPlan = scan.threadPlans.get(key);
    if (!threadId || !row) return yield* fail("conflict");
    if (direction === "upload" && row.title !== here!.title) {
      row = { ...row, title: here!.title };
      scan.rows.set(key, row);
    }
    if (direction === "upload" && threadPlan?.notes.length) {
      row = { ...row, notes: threadPlan.notes };
      scan.rows.set(key, row);
    }
    scan.conversations[key] = { threadId, messages: row.messages };
  }
  const { removedFiles, ...resources } = yield* io(() => plan.filePlan.apply());
  let attachments = scan.remote?.attachments;
  if (direction === "upload") {
    attachments = yield* io(() =>
      scan.transfer.uploadAttachments(uploadMessages, scan.remote?.attachments),
    );
  } else {
    const blobs = scan.remote?.attachments ?? [];
    if (blobs.length) {
      const written = yield* io(() =>
        scan.transfer.downloadAttachments(blobs, cloudMessages, scan.overwrite),
      );
      if (written > 0) downloaded = true;
    }
    if (plan.filePlan.removed) {
      const current = yield* io(() => scan.archive.load(scan.id));
      if (current.revision !== scan.head?.revision) return yield* fail("conflict");
      yield* io(() => plan.filePlan.removeExtras());
    }
  }
  return {
    downloaded,
    ...(latest ? { continueThreadId: latest.threadId } : {}),
    resources: {
      ...resources,
      ...(attachments?.length ? { attachments } : {}),
    },
    removedFiles,
    timestamp: DateTime.formatIso(yield* DateTime.now),
  };
});

// History pages retain their original Markdown when another machine appends a turn.
function sourceRoots(data: ProjectData | undefined, localRoot: string) {
  const roots = new Set(data?.previousRoots);
  if (data?.sourceRoot) roots.add(data.sourceRoot);
  roots.delete(localRoot);
  return [...roots].sort((a, b) => b.length - a.length);
}

const publishProject = Effect.fn("OssSync.publish")(function* (
  deps: ProjectDeps,
  scan: Scanned,
  applied: Applied,
  report?: (progress: OssProjectProgress) => void,
) {
  const { archive, notes, head, remote, bound, files } = scan;
  if (scan.direction === "download") {
    const revision = head?.revision;
    if (!revision) return yield* fail("storage");
    const result: OssSyncSnapshot["result"] =
      applied.downloaded || revision !== bound?.revision ? "downloaded" : "unchanged";
    return { revision, result };
  }
  report?.({ projectId: scan.projectId, phase: "publish", current: 0, total: 0, item: "" });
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
      ? remote!.memory
      : yield* io(() => scan.transfer.writeNotes(bytes));
  const previousRoots = sourceRoots(remote, scan.root);
  const data: ProjectData = {
    sourceRoot: scan.root,
    ...(previousRoots.length ? { previousRoots } : {}),
    id: scan.id,
    title: scan.title,
    mode: files.mode,
    device: deps.device,
    ...(scan.git ? { git: scan.git } : {}),
    threads: [...scan.rows.values()],
    ...applied.resources,
    memory,
    updatedAt: applied.timestamp,
  };
  if (
    (remote?.sourceRoot === scan.root || remote?.previousRoots?.includes(scan.root)) &&
    Equal.equals(
      {
        ...remote,
        updatedAt: applied.timestamp,
        device: data.device,
        sourceRoot: scan.root,
        previousRoots,
      },
      { ...data, previousRoots },
    )
  )
    return { revision: head!.revision, result: "unchanged" as const };
  const published = yield* io(() => archive.publish(data, head?.revision));
  return { revision: published.revision, result: "uploaded" as const };
});

const saveLink = Effect.fn("OssSync.saveLink")(function* (
  deps: ProjectDeps,
  scan: Scanned,
  applied: Applied,
  revision: string,
) {
  const conversations = scan.conversations;
  const links = yield* deps.sql.withTransaction(
    Effect.gen(function* () {
      const projectLinks = yield* applyNotes(deps.sql, scan.scope, scan.notes);
      for (const [key, plan] of scan.threadPlans) {
        const entry = conversations[key];
        if (!entry) return yield* fail("conflict");
        const mapping = yield* applyNotes(
          deps.sql,
          { projectId: scan.projectId, threadId: entry.threadId },
          plan,
        );
        conversations[key] = { ...entry, links: mapping, memoryRevision: revision };
      }
      return projectLinks;
    }),
  );
  return {
    projectId: scan.projectId,
    root: scan.root,
    sourceRoots: sourceRoots(scan.remote, scan.root),
    title: scan.title,
    cloudId: scan.id,
    mode: scan.files.mode,
    revision,
    conversations,
    links,
    lastSync: applied.timestamp,
    lastError: null,
    ...(scan.direction === "upload"
      ? { sourceDevice: deps.device }
      : (scan.remote?.device ?? scan.bound?.sourceDevice)
        ? { sourceDevice: (scan.remote?.device ?? scan.bound?.sourceDevice)! }
        : {}),
    ...(scan.direction === "upload"
      ? scan.git
        ? { git: scan.git }
        : {}
      : (scan.remote?.git ?? scan.bound?.git)
        ? { git: (scan.remote?.git ?? scan.bound?.git)! }
        : {}),
    threads: scan.projectPreview.threads,
    files: scan.projectPreview.files,
    skipped: scan.projectPreview.skipped,
    ...(scan.projectPreview.skippedThreads && {
      skippedThreads: scan.projectPreview.skippedThreads,
    }),
    conflicts: scan.projectPreview.conflicts,
  };
});

export type PreparedProject = {
  readonly previewId: string;
  readonly projectId: ProjectId;
  readonly scan: Scanned;
  readonly plan: Plan;
  readonly inspected: Effect.Success<ReturnType<typeof inspectOverwrite>> | undefined;
  readonly projectPreview: NonNullable<OssSyncSnapshot["projectPreview"]>;
};

const estimateUploadBytes = Effect.fn("OssSync.estimateUpload")(function* (
  deps: ProjectDeps,
  state: SyncState,
  scan: Scanned,
  plan: Plan,
  report?: (progress: OssProjectProgress) => void,
) {
  if (plan.alreadyUploaded) return 0;
  const uploadPaths = new Set(plan.filePlan.uploadPaths);
  const archive = projectArchive(deps.store(state.config), state.config.recoveryKey, "estimate");
  const files = {
    ...scan.files,
    entries: scan.files.entries.filter((entry) => uploadPaths.has(entry.path)),
  };
  const estimateScan: Scanned = {
    ...scan,
    archive,
    files,
    transfer: projectTransfer(
      archive,
      scan.id,
      scan.title,
      report,
      scan.projectId,
      deps.attachmentsDir ?? "",
      scan.direction,
    ),
    rows: new Map(scan.rows),
    conversations: { ...scan.conversations },
    baselines: new Map(scan.baselines),
    threadPlans: new Map(scan.threadPlans),
  };
  const estimatePlan = yield* planProject(deps, estimateScan, report, { keepCloudFiles: true });
  yield* io(() => archive.indexObjects(scan.id, scan.title));
  const applied = yield* applyProject(deps, estimateScan, estimatePlan, report);
  yield* publishProject(deps, estimateScan, applied, report);
  return archive.estimate?.bytes ?? 0;
});

const finishProject = Effect.fn("OssSync.finish")(function* (
  deps: ProjectDeps,
  scan: Scanned,
  plan: Plan,
  inspected: Effect.Success<ReturnType<typeof inspectOverwrite>> | undefined,
  projectPreview: NonNullable<OssSyncSnapshot["projectPreview"]>,
  report?: (progress: OssProjectProgress) => void,
) {
  if (plan.alreadyUploaded && scan.head) {
    for (const key of scan.keys) {
      if (scan.excluded.has(key)) continue;
      const row = scan.rows.get(key);
      const threadId = scan.available.get(key)?.threadId ?? scan.conversations[key]?.threadId;
      if (row && threadId) scan.conversations[key] = { threadId, messages: row.messages };
    }
    const applied: Applied = {
      downloaded: false,
      resources: {
        files: scan.head.data.files,
        emptyDirectories: [...(scan.head.data.emptyDirectories ?? [])],
        ...(scan.head.data.attachments?.length ? { attachments: scan.head.data.attachments } : {}),
      },
      removedFiles: [],
      timestamp: DateTime.formatIso(yield* DateTime.now),
    };
    const link = yield* saveLink(deps, scan, applied, scan.head.revision);
    return {
      projectPreview,
      result: "unchanged" as const,
      link,
      continueThreadId: undefined,
    };
  }
  const applied = yield* applyProject(deps, scan, plan, report, inspected);
  const published = yield* publishProject(deps, scan, applied, report);
  if (applied.removedFiles.length)
    yield* io(() => scan.archive.deleteFileChunks(scan.id, scan.title, applied.removedFiles));
  const link = yield* saveLink(deps, scan, applied, published.revision);
  return {
    projectPreview,
    result: published.result,
    link,
    continueThreadId: applied.continueThreadId,
  };
});

export const syncProject = Effect.fn("OssSync.project")(function* (
  deps: ProjectDeps,
  state: SyncState,
  target: OssProjectTarget,
  preview: boolean,
  report?: (progress: OssProjectProgress) => void,
) {
  const scan = yield* scanProject(deps, state, target, report);
  if (preview && target.confirmLargeProject && target.previewId !== scan.previewId)
    return yield* fail("conflict");
  // Keep the fetch safety gate separate. For uploads, show the size of the
  // incremental payload before authorizing any writes, including the manifest.
  if (scan.files.overLimit && !target.confirmLargeProject) {
    if (!preview) return yield* fail("size");
    const projectPreview = { ...scan.projectPreview, overLimit: scan.files.overLimit };
    if (scan.direction === "upload") {
      const plan = yield* planProject(deps, scan, report);
      const uploadBytes = yield* estimateUploadBytes(deps, state, scan, plan, report);
      const cloudDeletes = plan.filePlan.cloudDeletes;
      const preparedPreview = {
        ...projectPreview,
        pendingFiles: plan.filePlan.uploads,
        uploadBytes,
        ...(cloudDeletes.files ? { cloudDeletes } : {}),
      };
      const prepared: PreparedProject = {
        previewId: scan.previewId,
        projectId: scan.projectId,
        scan,
        plan,
        inspected: undefined,
        projectPreview: preparedPreview,
      };
      return {
        projectPreview: preparedPreview,
        result: "ok" as const,
        prepared,
        link: undefined,
        continueThreadId: undefined,
      };
    }
    return {
      projectPreview,
      result: "ok" as const,
      link: undefined,
      continueThreadId: undefined,
    };
  }
  const plan = yield* planProject(deps, scan, report);
  const inspected =
    scan.overwrite || plan.filePlan.deletedFiles ? yield* inspectOverwrite(scan, plan) : undefined;
  const previewId = inspected
    ? scan.archive.hash(
        encode([scan.previewId, plan.filePlan.signature, inspected.attachmentSignature]),
      )
    : scan.previewId;
  const cloudDeletes = plan.filePlan.cloudDeletes;
  const projectPreview = {
    ...scan.projectPreview,
    previewId,
    files: plan.filePlan.count,
    bytes: plan.filePlan.bytes,
    conflicts: plan.conflicts,
    pendingFiles: plan.direction === "upload" ? plan.filePlan.uploads : plan.filePlan.downloads,
    ...(plan.filePlan.conflictPaths.length ? { conflictFiles: plan.filePlan.conflictPaths } : {}),
    ...(cloudDeletes.files ? { cloudDeletes } : {}),
    ...(inspected?.impact ? { overwrite: inspected.impact } : {}),
  };
  if (preview) {
    if (scan.direction === "upload") {
      const prepared: PreparedProject = {
        previewId,
        projectId: scan.projectId,
        scan,
        plan,
        inspected,
        projectPreview,
      };
      return {
        projectPreview,
        result: "ok" as const,
        prepared,
        link: undefined,
        continueThreadId: undefined,
      };
    }
    return {
      projectPreview,
      result: "ok" as const,
      link: undefined,
      continueThreadId: undefined,
    };
  }
  if (scan.direction === "upload" && cloudDeletes.files > 0 && !target.confirmCloudDelete)
    return yield* fail("cloudDelete");
  if (target.previewId !== previewId) return yield* fail("conflict");
  if (inspected?.impact && !target.confirmOverwrite) return yield* fail("overwrite");
  return yield* finishProject(deps, scan, plan, inspected, projectPreview, report);
});

export const executePreparedProject = Effect.fn("OssSync.executePrepared")(function* (
  deps: ProjectDeps,
  prepared: PreparedProject,
  target: OssProjectTarget,
  report?: (progress: OssProjectProgress) => void,
) {
  const { scan, plan, inspected, projectPreview } = prepared;
  scan.transfer.setReport(report);
  if (scan.files.overLimit && !target.confirmLargeProject) return yield* fail("size");
  if (plan.filePlan.cloudDeletes.files > 0 && !target.confirmCloudDelete)
    return yield* fail("cloudDelete");
  if (inspected?.impact && !target.confirmOverwrite) return yield* fail("overwrite");
  return yield* finishProject(deps, scan, plan, inspected, projectPreview, report);
});
