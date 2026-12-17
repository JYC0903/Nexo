import {
  OssSyncBinding,
  OssSyncConfig,
  OssSyncError,
  type OssSyncInput,
  type OssSyncSnapshot,
  type OssSyncTarget,
  type ProjectId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { isSensitiveMemory } from "../memory/memoryText.ts";
import type { ProjectOperationError } from "../project/ProjectService.ts";
import { OssStoreError } from "./OssStore.ts";
import {
  createArchive,
  historyId,
  sha,
  type ArchiveStore,
  type SyncFile,
  type SyncMessage,
} from "./SyncArchive.ts";
import { scanFiles, restoreFile, gitState } from "./SyncFiles.ts";
import { readNotes, planNotes, applyNotes } from "./SyncNotes.ts";
import type { makeSyncThreads } from "./SyncThreads.ts";

const stateSchema = Schema.Struct({
  config: OssSyncConfig,
  bindings: Schema.Array(
    Schema.Struct({
      ...OssSyncBinding.fields,
      path: Schema.String,
      root: Schema.String,
      links: Schema.Record(Schema.String, Schema.String),
    }),
  ),
});
type State = typeof stateSchema.Type;
const slot = "nexo-oss-sync-v1";
const fail = (reason: OssSyncError["reason"]) => new OssSyncError({ reason });
const isSyncError = Schema.is(OssSyncError);
const isStoreError = Schema.is(OssStoreError);
const decodeState = Schema.decodeEffect(Schema.fromJsonString(stateSchema));
const failure = (error: unknown) =>
  isSyncError(error) ? error : isStoreError(error) ? fail(error.code) : fail("storage");
const io = <T>(task: () => Promise<T>) => Effect.tryPromise({ try: task, catch: failure });
const location = ({ region, bucket, prefix, endpoint }: OssSyncConfig) => ({
  region,
  bucket,
  prefix,
  endpoint,
});
const snapshot = (state?: State): OssSyncSnapshot => ({
  config: state ? location(state.config) : null,
  bindings:
    state?.bindings.map(({ links: _links, path: _path, root: _root, ...rest }) => rest) ?? [],
  cloud: null,
  preview: null,
  result: "ok",
});

function connect(config: OssSyncConfig, state: State | undefined) {
  const saved = state?.config;
  const same = saved && JSON.stringify(location(saved)) === JSON.stringify(location(config));
  if (
    Boolean(config.accessKeyId) !== Boolean(config.accessKeySecret) ||
    (!same && !config.accessKeyId)
  )
    throw fail("config");
  return {
    ...config,
    accessKeyId: config.accessKeyId || saved?.accessKeyId || "",
    accessKeySecret: config.accessKeySecret || saved?.accessKeySecret || "",
    recoveryKey:
      config.recoveryKey ||
      (saved &&
      config.bucket === saved.bucket &&
      config.region === saved.region &&
      config.prefix === saved.prefix
        ? saved.recoveryKey
        : ""),
  };
}
const includesPath = (dirs: readonly string[], name: string) =>
  dirs.some((dir) => dir === name || name.startsWith(dir + "/"));
const prefixOf = (a: readonly SyncMessage[], b: readonly SyncMessage[]) =>
  a.length <= b.length && historyId(a) === historyId(b.slice(0, a.length));
export const makeEngine = Effect.fn("OssSync.make")(function* (deps: {
  secrets: Pick<ServerSecretStore["Service"], "get" | "set" | "remove">;
  sql: SqlClient.SqlClient;
  projectRoot: (projectId: ProjectId) => Effect.Effect<string | undefined, ProjectOperationError>;
  threads: Effect.Success<typeof makeSyncThreads>;
  store: (config: OssSyncConfig) => ArchiveStore;
}) {
  const lock = yield* Semaphore.make(1);
  const load = Effect.fn("OssSync.load")(function* () {
    const value = yield* deps.secrets.get(slot);
    if (Option.isNone(value)) return undefined;
    return yield* decodeState(new TextDecoder().decode(value.value));
  });
  const persist = (state: State) =>
    deps.secrets.set(slot, new TextEncoder().encode(JSON.stringify(state)));
  const sync = Effect.fn("OssSync.transfer")(function* (
    state: State,
    target: OssSyncTarget,
    preview: boolean,
  ) {
    const { projectId, threadId, memory, auto } = target;
    const directories = Array.from(
      new Set(target.directories.map((d) => d.trim().replace(/\/+$/, ""))),
    );
    if (
      directories.some(
        (d) => !d || d.includes("\\") || d.split("/").some((p) => !p || p.startsWith(".")),
      )
    )
      return yield* fail("invalid");
    const binding = state.bindings.find(
      (b) => b.threadId === threadId || b.syncId === target.syncId,
    );
    if (
      binding &&
      (binding.projectId !== projectId ||
        binding.threadId !== threadId ||
        (target.syncId && binding.syncId !== target.syncId))
    )
      return yield* fail("conflict");
    if (!binding && threadId && target.syncId) return yield* fail("invalid");
    const root = yield* deps.projectRoot(projectId);
    if (!root || (binding && binding.root !== root)) return yield* fail("invalid");
    const local = threadId
      ? yield* deps.threads.read(threadId).pipe(Effect.mapError(() => fail("busy")))
      : undefined;
    if ((local && local.projectId !== projectId) || (!local && !target.syncId))
      return yield* fail("invalid");
    const config = state.config;
    const credentials = [config.accessKeyId, config.accessKeySecret, config.recoveryKey];
    const containsCredential = (data: string | Buffer) =>
      credentials.some((key) => data.includes(key));
    const sensitive = (text: string) => isSensitiveMemory(text) || containsCredential(text);
    const archive = yield* Effect.try({
      try: () => createArchive(deps.store(config), config.recoveryKey),
      catch: failure,
    });
    const { entries: heads, resolved } = yield* io(() => archive.discover(binding?.path));
    const selected =
      resolved?.syncId ??
      target.syncId ??
      (threadId ? archive.streamId("thread", projectId, threadId) : undefined);
    if (!selected) return yield* fail("invalid");
    if (state.bindings.some((b) => b !== binding && b.syncId === selected))
      return yield* fail("conflict");
    const path = heads.get(selected);
    if ((binding || target.syncId) && !path) return yield* fail("notFound");
    // Check the key against an existing manifest before writing a new conversation.
    const sample = path ?? heads.values().next().value;
    const verified = sample ? yield* io(() => archive.readManifest(sample)) : undefined;
    const remote = path ? verified : undefined;
    const base =
      binding && binding.path !== path
        ? yield* io(() => archive.readManifest(binding.path))
        : binding
          ? remote
          : undefined;
    const here = local?.messages ?? [];
    const there = remote ? yield* io(() => archive.messages(remote, here)) : [];
    if (!here.length && !there.length) return yield* fail("invalid");
    if (base && (here.length < base.messages || there.length < base.messages))
      return yield* fail("conflict");
    const divergent = !prefixOf(here, there) && !prefixOf(there, here);
    const history = here.length >= there.length || divergent ? here : there;
    const title = local?.title ?? remote?.title ?? "";
    if (sensitive(title) || history.some((m) => sensitive(m.text))) return yield* fail("sensitive");
    const git = yield* io(() => gitState(root));
    if (containsCredential(git)) return yield* fail("sensitive");
    const scope = { projectId, ...(threadId ? { threadId } : {}) };
    const items = memory ? yield* readNotes(deps.sql, scope) : [];
    const plan = memory
      ? yield* Effect.try({
          try: () =>
            planNotes(
              items,
              binding?.memory ? (base?.notes ?? []) : [],
              remote?.notes ?? [],
              binding?.memory ? binding.links : {},
            ),
          catch: failure,
        })
      : undefined;
    const notes = plan?.notes ?? remote?.notes ?? [];
    if (notes.some((note) => sensitive(note.text))) return yield* fail("sensitive");
    const localFiles = directories.length
      ? yield* io(() => scanFiles(root, directories, credentials))
      : [];
    const files = new Map((remote?.files ?? []).map((file) => [file.path, file]));
    const uploads = new Map<string, Uint8Array>();
    const downloads: { file: SyncFile; previous?: string }[] = [];
    let branched = divergent;
    for (const { path: name, data } of localFiles) {
      const blob = archive.id(data);
      const current = files.get(name);
      if (blob === current?.blob) continue;
      const previous =
        binding && includesPath(binding.directories, name)
          ? base?.files.find((f) => f.path === name)
          : undefined;
      if (current && previous?.blob === blob) {
        downloads.push({ file: current, previous: sha(data) });
        continue;
      }
      if (current && current.blob !== previous?.blob) {
        branched = true;
        downloads.push({ file: current });
      }
      files.set(name, { path: name, blob, size: data.length });
      uploads.set(blob, data);
    }
    for (const file of remote?.files ?? []) {
      if (includesPath(directories, file.path) && !localFiles.some((f) => f.path === file.path))
        downloads.push({ file });
    }
    if (Array.from(files.keys()).some(containsCredential)) return yield* fail("sensitive");
    const selectedFiles = Array.from(files.values()).filter((f) =>
      includesPath(directories, f.path),
    );
    const bytes = selectedFiles.reduce((sum, f) => sum + f.size, 0);
    if (
      bytes > 64 * 1024 * 1024 ||
      downloads.reduce((n, d) => n + d.file.size, 0) > 64 * 1024 * 1024
    )
      return yield* fail("size");
    if (preview)
      return {
        ...snapshot(state),
        preview: {
          messages: history.length,
          memories: memory ? notes.filter((n) => n.status === "active").length : 0,
          files: selectedFiles.length,
          bytes,
          gitMismatch: Boolean(remote && (remote.git !== git || git.includes("dirty"))),
        },
      };
    const staged: { path: string; data: Uint8Array; previous?: string }[] = [];
    for (const { file, previous } of downloads) {
      const data = yield* io(() => archive.readFile(file.blob));
      if (data.length !== file.size) return yield* fail("response");
      if (containsCredential(Buffer.from(data.buffer, data.byteOffset, data.byteLength)))
        return yield* fail("sensitive");
      staged.push({ path: file.path, data, ...(previous ? { previous } : {}) });
    }
    const localId =
      threadId && history === here
        ? threadId
        : yield* deps.threads
            .apply({
              ...scope,
              syncId: selected,
              messages: history,
              title,
              baseCount: here.length,
            })
            .pipe(Effect.mapError(() => fail("conflict")));
    for (const file of staged) {
      const result = yield* io(() => restoreFile(root, directories, file, file.previous));
      if (result === "conflict") branched = true;
    }
    const links = plan
      ? yield* deps.sql.withTransaction(
          applyNotes(deps.sql, { projectId, threadId: localId }, plan),
        )
      : {};
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const changed =
      !remote ||
      history.length > there.length ||
      uploads.size > 0 ||
      !Equal.equals(notes, remote.notes);
    // A timed-out branch write may already have succeeded. Look up its stable
    // destination and verify the saved content before issuing any more writes.
    const syncId = branched
      ? archive.streamId("branch", selected, path, projectId, localId, historyId(history), [
          ...files.values(),
        ])
      : selected;
    const priorBranch = branched ? heads.get(syncId) : undefined;
    let nextPath = path;
    if (priorBranch) {
      const saved = yield* io(() => archive.readManifest(priorBranch));
      if (
        !Equal.equals(saved.files, [...files.values()]) ||
        !Equal.equals(saved.notes, notes) ||
        historyId(yield* io(() => archive.messages(saved, history))) !== historyId(history)
      )
        return yield* fail("conflict");
      nextPath = priorBranch;
    } else if (changed || branched) {
      const published = yield* io(() =>
        archive.publish(
          syncId,
          branched ? undefined : path,
          remote,
          { git, title, files: [...files.values()], notes, updatedAt: timestamp },
          history,
          uploads,
        ),
      );
      nextPath = published.path;
    }
    if (!nextPath) return yield* fail("storage");
    const next: State = {
      config,
      bindings: [
        ...state.bindings.filter((b) => b !== binding),
        {
          projectId,
          threadId: localId,
          syncId,
          memory,
          directories,
          auto: branched ? false : auto,
          path: nextPath,
          root,
          links,
          lastSync: timestamp,
          lastError: null,
        },
      ],
    };
    yield* persist(next);
    return {
      ...snapshot(next),
      result: branched
        ? "branched"
        : changed
          ? "uploaded"
          : path !== binding?.path || staged.length
            ? "downloaded"
            : "unchanged",
    } satisfies OssSyncSnapshot;
  });
  const execute = Effect.fn("OssSync.execute")(function* (input: OssSyncInput, automatic = false) {
    if (input.type === "clear") {
      yield* deps.secrets.remove(slot);
      return snapshot();
    }
    const state = yield* load();
    if (input.type === "status") return snapshot(state);
    if ("config" in input) {
      const config = yield* Effect.try({ try: () => connect(input.config, state), catch: failure });
      const store = yield* Effect.try({ try: () => deps.store(config), catch: failure });
      if (input.type === "test") {
        yield* io(() => store.list("nexo-v1/index/"));
        return snapshot(state);
      }
      if (!/^[0-9a-f]{64}$/.test(config.recoveryKey)) return yield* fail("key");
      if (
        state?.bindings.length &&
        (state.config.recoveryKey !== config.recoveryKey ||
          state.config.region !== config.region ||
          state.config.bucket !== config.bucket ||
          state.config.prefix !== config.prefix)
      )
        return yield* fail("conflict");
      const next = { config, bindings: state?.bindings ?? [] };
      yield* persist(next);
      return snapshot(next);
    }
    if (!state) return yield* fail("config");
    if (input.type === "unlink") {
      const next = { ...state, bindings: state.bindings.filter((b) => b.syncId !== input.syncId) };
      yield* persist(next);
      return snapshot(next);
    }
    if ("target" in input) {
      const target = input.target;
      const bound = state.bindings.find(
        (b) => b.syncId === target.syncId || b.threadId === target.threadId,
      );
      if (automatic && (!bound?.auto || bound.lastSync !== (target as OssSyncBinding).lastSync))
        return snapshot(state);
      return yield* sync(state, target, input.type === "preview").pipe(
        Effect.catch((error) => {
          if (!bound || input.type === "preview") return Effect.fail(failure(error));
          return persist({
            ...state,
            bindings: state.bindings.map((b) =>
              b === bound ? { ...b, lastError: failure(error).reason } : b,
            ),
          }).pipe(Effect.andThen(Effect.fail(failure(error))));
        }),
      );
    }
    const cloud = yield* io(async () => {
      const archive = createArchive(deps.store(state.config), state.config.recoveryKey);
      const rows = [];
      for (const [syncId, path] of await archive.heads()) {
        const data = await archive.readManifest(path);
        rows.push({
          syncId,
          title: data.title,
          updatedAt: data.updatedAt,
          messages: data.messages,
          files: data.files.length,
        });
      }
      return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
    return { ...snapshot(state), cloud };
  });
  const run = (input: OssSyncInput, automatic = false) =>
    execute(input, automatic).pipe(Effect.mapError(failure), lock.withPermits(1));
  const tick = Effect.gen(function* () {
    const { bindings } = yield* run({ type: "status" });
    for (const target of bindings) {
      if (target.auto) yield* run({ type: "sync", target }, true).pipe(Effect.ignore);
    }
  });
  return { run, tick };
});
