import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ChatAttachmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { manageMemory } from "../memory/MemoryStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { OssStoreError } from "./OssStore.ts";
import { projectArchive } from "./ProjectArchive.ts";
import { type ArchiveStore, type SyncMessage } from "./SyncArchive.ts";
import { Context } from "effect";
import { makeEngine } from "./SyncEngine.ts";
import { loadState } from "./SyncStore.ts";
import { SyncThreadError } from "./SyncThreads.ts";
import { readNotes } from "./SyncNotes.ts";

const config = {
  region: "cn-hangzhou",
  endpoint: "",
  bucket: "test-bucket",
  prefix: "test/",
  accessKeyId: "dummy-identifier",
  accessKeySecret: "dummy-credential",
  recoveryKey: "a".repeat(64),
};
const message = (n: number): SyncMessage => ({
  role: n % 2 === 0 ? "user" : "assistant",
  text: "private message " + n,
  createdAt: "2026-01-01T09:00:00.000Z",
});
const layer = NodeServices.layer;

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const objects = new Map<string, Uint8Array>();
  const faults = {
    timeout: false,
    offline: false,
    beforePublish: () => Promise.resolve(),
    beforeFilePut: () => Promise.resolve(),
  };
  const store: ArchiveStore = {
    async get(key) {
      if (faults.offline) throw new OssStoreError({ code: "network" });
      const value = objects.get(key);
      if (!value) throw new OssStoreError({ code: "notFound" });
      return value;
    },
    async list(prefix) {
      if (faults.offline) throw new OssStoreError({ code: "network" });
      return [...objects.keys()].filter((k) => k.startsWith(prefix));
    },
    async put(key, data) {
      if (objects.has(key)) throw new OssStoreError({ code: "conflict" });
      if (key.includes("/文件/")) await faults.beforeFilePut();
      objects.set(key, data);
      if (key.includes("/index/") || key.includes("/项目配置/")) {
        await faults.beforePublish();
        if (faults.timeout) {
          faults.timeout = false;
          throw new OssStoreError({ code: "timeout" });
        }
      }
    },
    async delete(key) {
      objects.delete(key);
    },
  };
  const device = Effect.fn("test.device")(function* (name: string) {
    const workspace = { root: yield* fs.makeTempDirectoryScoped({ prefix: "nexo-sync-" }) };
    const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "nexo-sync-attachments-" });
    const projectId = ProjectId.make(name);
    const threadId = ThreadId.make(name + "-thread");
    const messages: SyncMessage[] = [];
    const branches = new Map<ThreadId, SyncMessage[]>();
    const activity = { busy: false, title: "Draft proposal" };
    const values = new Map<string, Uint8Array>();
    const databaseDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "nexo-sync-db-" });
    const deviceContext = yield* Layer.build(
      Sqlite.layerFromPath(path.join(databaseDirectory, "sync.sqlite")),
    );
    const deviceSql = Context.get(deviceContext, SqlClient.SqlClient);
    const engine = yield* makeEngine({
      sql: deviceSql,
      projects: Effect.sync(() => [
        { id: projectId, title: "Shared", workspaceRoot: workspace.root },
      ]),
      projectRoot: () => Effect.succeed(workspace.root),
      attachmentsDir,
      device: name + "-host",
      secrets: {
        get: (key) =>
          Effect.sync(() =>
            Option.fromNullishOr(values.get(key) ? Uint8Array.from(values.get(key)!) : undefined),
          ),
        set: (key, value) =>
          Effect.sync(() => {
            values.set(key, Uint8Array.from(value));
          }),
        remove: (key) =>
          Effect.sync(() => {
            values.delete(key);
          }),
      },
      store: () => store,
      threads: {
        list: () =>
          Effect.sync(() =>
            [...(messages.length ? [threadId] : []), ...branches.keys()].map((id) => ({
              id,
              title: activity.title,
            })),
          ),
        read: (id) =>
          activity.busy
            ? Effect.fail(new SyncThreadError({ reason: "busy", skipReason: "busy" }))
            : Effect.sync(() => {
                const history = id === threadId ? messages : branches.get(id)!;
                return {
                  projectId,
                  title: "private token: example",
                  messages: history,
                  legacyIndices: history.flatMap((m, i) => (m.role === "user" ? [i] : [])),
                };
              }),
        apply: (input) =>
          Effect.sync(() => {
            assert.equal(input.projectId, projectId);
            const id =
              input.threadId ??
              (messages.length
                ? ThreadId.make(input.syncId + "-" + (input.handoffId ?? "sync-v1"))
                : threadId);
            const history = id === threadId ? messages : (branches.get(id) ?? []);
            if (id !== threadId) branches.set(id, history);
            assert.equal(input.baseCount, history.length);
            if (input.repair) history.splice(0, history.length, ...input.messages);
            else history.push(...input.messages.slice(input.baseCount));
            return id;
          }),
      },
    });
    const target = { threadId, projectId, memory: true, directories: ["report.md"] } as const;
    const projectTarget = { projectId, mode: "auto" as const };
    const preview = Effect.fn("test.preview")(function* (
      direction: "upload" | "download",
      cloudId?: string,
    ) {
      const target = {
        ...projectTarget,
        direction,
        ...(cloudId ? { cloudId } : {}),
      };
      return yield* engine.run({ type: "projectPreview", target });
    });
    const project = Effect.fn("test.project")(function* (
      direction: "upload" | "download" = "upload",
      cloudId?: string,
    ) {
      const target = {
        ...projectTarget,
        direction,
        ...(cloudId ? { cloudId } : {}),
      };
      const { projectPreview } = yield* engine.run({ type: "projectPreview", target });
      return yield* engine.run({
        type: "projectSync",
        target: {
          ...target,
          previewId: projectPreview!.previewId,
          ...(projectPreview?.overwrite ? { confirmOverwrite: true } : {}),
          ...(projectPreview?.cloudDeletes ? { confirmCloudDelete: true } : {}),
        },
      });
    });
    const report = path.join(workspace.root, "report.md");
    return {
      ...engine,
      activity,
      project,
      preview,
      projectTarget,
      target,
      workspace,
      attachmentsDir,
      report,
      messages,
      branches,
      values,
      projectId,
      threadId,
      sql: deviceSql,
      save: engine.run({ type: "save", config }),
    };
  });
  return { a: yield* device("office"), b: yield* device("home"), faults, objects, fs, store };
});

it.effect(
  "estimates only missing objects for large uploads, with no writes before confirmation",
  () =>
    Effect.gen(function* () {
      const { a, objects, fs, store } = yield* setup;
      const path = yield* Path.Path;
      yield* a.save;
      const limit = 512 * 1024 ** 2;
      const file = path.join(a.workspace.root, "blocks.bin");
      yield* fs.writeFileString(file, "");
      yield* fs.truncate(file, limit);
      assert.isUndefined((yield* a.preview("upload")).projectPreview?.overLimit);
      yield* fs.truncate(file, limit + 1);
      a.messages.push(message(0));
      const preview = (yield* a.preview("upload")).projectPreview!;
      assert.deepEqual(preview.overLimit, { bytes: { actual: limit + 1, limit } });
      // The 64 identical 8 MiB blocks only need one upload.
      assert.equal(preview.pendingFiles, 1);
      assert.isAbove(preview.uploadBytes!, 8 * 1024 ** 2);
      assert.isBelow(preview.uploadBytes!, 9 * 1024 ** 2);
      assert.equal(objects.size, 0);
      const target = {
        ...a.projectTarget,
        direction: "upload" as const,
        previewId: preview.previewId,
      };
      assert.equal((yield* Effect.flip(a.run({ type: "projectSync", target }))).reason, "size");
      const confirmed = { ...target, confirmLargeProject: true as const };
      const stored = () => [...objects.values()].reduce((sum, data) => sum + data.byteLength, 0);
      const upload = (previewId: string) =>
        a.run({ type: "projectSync", target: { ...confirmed, previewId } });
      yield* upload(preview.previewId);
      assert.equal(stored(), preview.uploadBytes);
      const before = stored();
      const unchanged = (yield* a.preview("upload")).projectPreview!;
      assert.equal(unchanged.uploadBytes, 0);
      assert.equal(unchanged.pendingFiles, 0);
      yield* fs.truncate(file, limit + 2);
      const id = ChatAttachmentId.make("office-thread-0b7b69e7-a1ae-4851-b578-db7106ffc64f");
      yield* fs.writeFileString(path.join(a.attachmentsDir, `${id}.png`), "image");
      a.messages.push({
        ...message(1),
        attachments: [{ type: "image", id, name: "shot.png", mimeType: "image/png", sizeBytes: 5 }],
      });
      yield* manageMemory(a.sql, {
        projectId: a.projectId,
        action: { type: "create", scope: "project", text: "Weekly reports", pinned: true },
      });
      const folder = path.join(a.workspace.root, "reports");
      const lastFile = path.join(folder, "last.txt");
      yield* fs.makeDirectory(folder);
      yield* fs.writeFileString(lastFile, "last");
      const incremental = (yield* a.preview("upload")).projectPreview!;
      assert.equal(incremental.pendingFiles, 2);
      assert.isBelow(incremental.uploadBytes!, 16 * 1024);
      assert.equal(stored(), before);
      yield* upload(incremental.previewId);
      assert.equal(stored() - before, incremental.uploadBytes);

      yield* fs.remove(lastFile);
      const existing = new Set(objects.keys());
      const deletion = (yield* a.preview("upload")).projectPreview!;
      assert.equal(deletion.pendingFiles, 0);
      assert.deepEqual(deletion.cloudDeletes, { files: 1, bytes: 4 });
      assert.isAbove(deletion.uploadBytes!, 0);
      assert.equal((yield* Effect.flip(upload(deletion.previewId))).reason, "cloudDelete");
      assert.deepEqual(new Set(objects.keys()), existing);
      const confirmedDeletion = yield* a.run({
        type: "projectSync",
        target: { ...confirmed, previewId: deletion.previewId, confirmCloudDelete: true },
      });
      const added = [...objects].filter(([key]) => !existing.has(key));
      assert.lengthOf(added, 1);
      assert.equal(added[0]![1].byteLength, deletion.uploadBytes);
      const archive = projectArchive(store, config.recoveryKey);
      const cloudId = confirmedDeletion.projectBindings![0]!.cloudId;
      const { data } = yield* Effect.promise(() => archive.load(cloudId));
      assert.deepEqual(data.emptyDirectories, ["reports"]);
      assert.deepEqual(
        data.files.map((entry) => entry.path),
        ["blocks.bin"],
      );
      assert.equal((yield* a.preview("upload")).projectPreview?.uploadBytes, 0);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "previews, links once across different roots and exchanges only changed project resources",
  () =>
    Effect.gen(function* () {
      const { a, b, objects, fs } = yield* setup;
      const path = yield* Path.Path;
      yield* a.save;
      yield* b.save;
      yield* fs.makeDirectory(path.join(a.workspace.root, "空目录"));
      yield* fs.writeFileString(a.report, "quarterly report");
      a.messages.push(...Array.from({ length: 33 }, (_, i) => message(i)));
      yield* manageMemory(a.sql, {
        projectId: a.projectId,
        action: { type: "create", scope: "project", text: "Prefer weekly reports", pinned: true },
      });
      const { projectPreview } = yield* a.preview("upload");
      assert.deepEqual(projectPreview, {
        previewId: projectPreview!.previewId,
        files: 1,
        bytes: 16,
        threads: 1,
        skipped: 0,
        memories: 1,
        conflicts: 0,
        pendingFiles: 1,
        gitMismatch: false,
        mode: "full",
      });
      assert.equal(objects.size, 0);
      yield* fs.writeFileString(path.join(a.workspace.root, "新资料.bin"), "more");
      const first = yield* a.project("upload");
      assert.equal(first.result, "uploaded");
      assert.equal(first.projectBindings![0]!.sourceDevice, "office-host");
      const id = first.projectBindings![0]!.cloudId;
      assert.equal(objects.size, 6);
      assert.isTrue(
        [...objects.keys()].some((k) => k.startsWith("Shared--" + id + "/文件/新资料.bin/")),
      );
      for (const [key, data] of objects) {
        assert.notMatch(key + Buffer.from(data).toString(), /private|weekly|quarterly|office/);
        assert.notInclude(key + Buffer.from(data).toString(), a.workspace.root);
      }
      assert.equal((yield* a.project("upload")).result, "unchanged");
      const list = yield* b.run({ type: "projectList" });
      assert.equal(list.cloudProjects?.[0]?.cloudId, id);
      assert.equal(list.cloudProjects?.[0]?.sourceDevice, "office-host");
      yield* fs.writeFileString(path.join(b.workspace.root, "local.txt"), "local only");
      yield* fs.writeFileString(path.join(b.workspace.root, ".env"), "excluded");
      const initial = (yield* b.preview("download", id)).projectPreview!;
      assert.equal(initial.overwrite?.deletedFiles, 1);
      assert.deepEqual(initial.overwrite?.filePaths, ["local.txt"]);
      const target = {
        ...b.projectTarget,
        direction: "download" as const,
        cloudId: id,
        previewId: initial.previewId,
      };
      assert.equal(
        (yield* Effect.flip(b.run({ type: "projectSync", target }))).reason,
        "overwrite",
      );
      assert.isTrue(yield* fs.exists(path.join(b.workspace.root, "local.txt")));
      yield* fs.writeFileString(path.join(b.workspace.root, "local.txt"), "edited since preview");
      assert.equal(
        (yield* Effect.flip(
          b.run({ type: "projectSync", target: { ...target, confirmOverwrite: true } }),
        )).reason,
        "conflict",
      );
      assert.equal(
        yield* fs.readFileString(path.join(b.workspace.root, "local.txt")),
        "edited since preview",
      );
      const fetched = yield* b.project("download", id);
      assert.isFalse(yield* fs.exists(path.join(b.workspace.root, "local.txt")));
      assert.equal(yield* fs.readFileString(path.join(b.workspace.root, ".env")), "excluded");
      assert.equal(fetched.result, "downloaded");
      assert.equal(fetched.projectBindings![0]!.sourceDevice, "office-host");
      assert.notInclude(JSON.stringify(fetched), a.workspace.root);
      assert.deepEqual((yield* b.run({ type: "projectRoots" })).projectRoots, [
        { projectId: b.projectId, root: b.workspace.root, sourceRoots: [a.workspace.root] },
      ]);
      assert.equal(objects.size, 6);
      assert.deepEqual(a.messages, b.messages);
      assert.equal(yield* fs.readFileString(b.report), "quarterly report");
      assert.isTrue(yield* fs.exists(path.join(b.workspace.root, "空目录")));
      assert.equal(
        (yield* readNotes(b.sql, { projectId: b.projectId, threadId: b.threadId }))[0]?.text,
        "Prefer weekly reports",
      );
      b.messages.push(message(33));
      yield* fs.writeFileString(b.report, "updated");
      assert.equal((yield* b.project("upload")).result, "uploaded");
      assert.equal(objects.size, 9);
      assert.equal((yield* a.project("download")).result, "downloaded");
      assert.deepEqual(a.messages, b.messages);
      assert.equal(yield* fs.readFileString(a.report), "updated");
      assert.deepEqual((yield* a.run({ type: "projectRoots" })).projectRoots, [
        { projectId: a.projectId, root: a.workspace.root, sourceRoots: [b.workspace.root] },
      ]);
      assert.deepEqual((yield* b.run({ type: "projectRoots" })).projectRoots?.[0]?.sourceRoots, [
        a.workspace.root,
      ]);
      assert.equal((yield* a.project("download")).result, "unchanged");
      assert.equal(objects.size, 9);
      a.messages.pop();
      assert.equal((yield* a.project("download")).result, "downloaded");
      assert.equal(a.messages.length, 34);
      assert.deepEqual(a.messages.at(-1), message(33));
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps local-only conversations and their notes across fetches until the next upload",
  () =>
    Effect.gen(function* () {
      const { a, b, fs, objects } = yield* setup;
      yield* a.save;
      yield* b.save;
      yield* fs.writeFileString(a.report, "first");
      const id = (yield* a.project("upload")).projectBindings![0]!.cloudId;
      b.messages.push(message(0), message(1));
      const scope = { projectId: b.projectId, threadId: b.threadId };
      yield* manageMemory(b.sql, {
        ...scope,
        action: { type: "create", scope: "thread", text: "Local draft", pinned: true },
      });
      yield* b.project("download", id);
      yield* fs.writeFileString(a.report, "second");
      yield* a.project("upload");
      const before = objects.size;
      assert.equal((yield* Effect.flip(b.preview("upload"))).reason, "remoteChanges");
      yield* b.run({ type: "projectList" });
      const preview = (yield* b.preview("download")).projectPreview!;
      assert.deepEqual(preview.overwrite?.filePaths, ["report.md"]);
      assert.deepEqual(preview.overwrite?.threadChanges, []);
      assert.equal(preview.overwrite?.memories, 0);
      assert.equal(preview.threads, 0);
      assert.equal((yield* b.project("download")).result, "downloaded");
      assert.equal((yield* b.project("download")).result, "unchanged");
      assert.equal(yield* fs.readFileString(b.report), "second");
      assert.deepEqual(b.messages, [message(0), message(1)]);
      assert.equal((yield* readNotes(b.sql, scope))[0]?.text, "Local draft");
      assert.equal(objects.size, before);
      assert.equal((yield* b.project("upload")).result, "uploaded");
      yield* a.project("download");
      assert.deepEqual(a.messages, b.messages);
      assert.equal(
        (yield* readNotes(a.sql, { projectId: a.projectId, threadId: a.threadId }))[0]?.text,
        "Local draft",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("does not truncate a local continuation when the cloud still has the older prefix", () =>
  Effect.gen(function* () {
    const { a, b } = yield* setup;
    yield* a.save;
    yield* b.save;
    a.messages.push(message(0));
    const id = (yield* a.project("upload")).projectBindings![0]!.cloudId;
    yield* b.project("download", id);
    b.messages.push(message(1), message(2));
    assert.isUndefined((yield* b.preview("download")).projectPreview?.overwrite);
    assert.equal((yield* b.project("download")).result, "unchanged");
    assert.deepEqual(b.messages, [message(0), message(1), message(2)]);
    assert.equal((yield* b.project("upload")).result, "uploaded");
    yield* a.project("download");
    assert.deepEqual(a.messages, b.messages);
  }).pipe(Effect.provide(layer)),
);

it.effect("fetching deletes local-only files and keeps a copy only for conflicting edits", () =>
  Effect.gen(function* () {
    const { a, b, objects, fs } = yield* setup;
    const path = yield* Path.Path;
    yield* a.save;
    yield* b.save;
    a.messages.push(message(0));
    yield* fs.writeFileString(a.report, "cloud v1");
    const first = yield* a.project("upload");
    const id = first.projectBindings![0]!.cloudId;
    yield* b.project("download", id);
    assert.equal(yield* fs.readFileString(b.report), "cloud v1");
    yield* fs.writeFileString(b.report, "local edit");
    yield* fs.writeFileString(path.join(b.workspace.root, "local-only.txt"), "local only");
    yield* fs.writeFileString(a.report, "cloud v2");
    yield* a.project("upload");
    const before = objects.size;
    const preview = (yield* b.preview("download")).projectPreview!;
    assert.equal(preview.overwrite?.files, 2);
    assert.equal(preview.overwrite?.deletedFiles, 1);
    assert.deepEqual(preview.overwrite?.filePaths, ["local-only.txt", "report.md"]);
    assert.equal(
      (yield* Effect.flip(
        b.run({
          type: "projectSync",
          target: {
            ...b.projectTarget,
            direction: "download",
            previewId: preview.previewId,
          },
        }),
      )).reason,
      "overwrite",
    );
    assert.equal(yield* fs.readFileString(b.report), "local edit");
    const fetched = yield* b.project("download");
    assert.equal(fetched.result, "downloaded");
    assert.equal(fetched.projectPreview?.conflicts, 1);
    assert.deepEqual(fetched.projectPreview?.conflictFiles, ["report.md"]);
    assert.equal(yield* fs.readFileString(b.report), "cloud v2");
    assert.isFalse(yield* fs.exists(path.join(b.workspace.root, "local-only.txt")));
    const copies = (yield* fs.readDirectory(b.workspace.root)).filter((name) =>
      name.includes(".nexo-conflict-"),
    );
    const contents = yield* Effect.forEach(copies, (name) =>
      fs.readFileString(path.join(b.workspace.root, name)),
    );
    assert.deepEqual(contents, ["local edit"]);
    yield* fs.writeFileString(path.join(b.workspace.root, "extra.txt"), "new");
    assert.equal((yield* b.project("download")).result, "downloaded");
    assert.isFalse(yield* fs.exists(path.join(b.workspace.root, "extra.txt")));
    assert.equal((yield* b.project("download")).result, "unchanged");
    assert.equal(objects.size, before);
  }).pipe(Effect.provide(layer)),
);

it.effect("uploads the confirmed preview plan without rechecking local changes", () =>
  Effect.gen(function* () {
    const { a, objects, fs } = yield* setup;
    const path = yield* Path.Path;
    yield* a.save;
    yield* fs.writeFileString(a.report, "first");
    const preview = (yield* a.preview("upload")).projectPreview!;
    assert.equal(preview.pendingFiles, 1);
    yield* fs.writeFileString(path.join(a.workspace.root, "late.txt"), "late");
    const uploaded = yield* a.run({
      type: "projectSync",
      target: {
        ...a.projectTarget,
        direction: "upload",
        previewId: preview.previewId,
      },
    });
    assert.equal(uploaded.result, "uploaded");
    assert.isFalse([...objects.keys()].some((key) => key.includes("/文件/late.txt/")));
    assert.equal((yield* a.preview("upload")).projectPreview?.pendingFiles, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "uploading deletes cloud-only files and their chunks, and the other device removes them on fetch",
  () =>
    Effect.gen(function* () {
      const { a, b, objects, fs } = yield* setup;
      const path = yield* Path.Path;
      yield* a.save;
      yield* b.save;
      a.messages.push(message(0));
      const removed = path.join(a.workspace.root, "extra.txt");
      yield* fs.writeFileString(a.report, "keep");
      yield* fs.writeFileString(removed, "delete me");
      const first = yield* a.project("upload");
      const id = first.projectBindings![0]!.cloudId;
      yield* b.project("download", id);
      assert.equal(yield* fs.readFileString(path.join(b.workspace.root, "extra.txt")), "delete me");
      const chunk = [...objects.keys()].find((key) => key.includes("/文件/extra.txt/"));
      assert.isDefined(chunk);
      yield* fs.remove(removed);
      const preview = (yield* a.preview("upload")).projectPreview!;
      assert.deepEqual(preview.cloudDeletes, { files: 1, bytes: Buffer.byteLength("delete me") });
      assert.equal(preview.pendingFiles, 0);
      assert.isTrue(objects.has(chunk!));
      const target = {
        ...a.projectTarget,
        direction: "upload" as const,
        previewId: preview.previewId,
      };
      assert.equal(
        (yield* Effect.flip(a.run({ type: "projectSync", target }))).reason,
        "cloudDelete",
      );
      assert.isTrue(objects.has(chunk!));
      const uploaded = yield* a.run({
        type: "projectSync",
        target: { ...target, confirmCloudDelete: true },
      });
      assert.equal(uploaded.result, "uploaded");
      assert.isFalse(objects.has(chunk!));
      assert.isTrue([...objects.keys()].some((key) => key.includes("/文件/report.md/")));
      const fetched = yield* b.project("download");
      assert.equal(fetched.result, "downloaded");
      assert.isFalse(yield* fs.exists(path.join(b.workspace.root, "extra.txt")));
      assert.equal(yield* fs.readFileString(b.report), "keep");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "refuses incompatible file types and preserves conflicting local files on first import",
  () =>
    Effect.gen(function* () {
      const { a, b, fs } = yield* setup;
      const path = yield* Path.Path;
      yield* a.save;
      yield* b.save;
      a.messages.push(message(0));
      yield* fs.writeFileString(a.report, "base");
      const id = (yield* a.project("upload")).projectBindings![0]!.cloudId;
      yield* fs.makeDirectory(b.report);
      assert.equal((yield* Effect.flip(b.project("download", id))).reason, "conflict");
      assert.equal(b.messages.length, 0);
      yield* fs.remove(b.report);
      yield* fs.writeFileString(b.report, "home");
      assert.equal((yield* b.project("download", id)).projectPreview?.conflicts, 1);
      assert.equal(yield* fs.readFileString(b.report), "home");
      const copy = (yield* fs.readDirectory(b.workspace.root)).find((n) =>
        n.includes(".nexo-conflict-"),
      );
      assert.equal(yield* fs.readFileString(path.join(b.workspace.root, copy!)), "base");
      const fetched = yield* b.project("download");
      assert.equal(fetched.result, "downloaded");
      assert.equal(fetched.projectPreview?.conflicts, 1);
      assert.deepEqual(fetched.projectPreview?.conflictFiles, ["report.md"]);
      assert.equal(yield* fs.readFileString(b.report), "base");
      const copies = (yield* fs.readDirectory(b.workspace.root)).filter((n) =>
        n.includes(".nexo-conflict-"),
      );
      const contents = yield* Effect.forEach(copies, (name) =>
        fs.readFileString(path.join(b.workspace.root, name)),
      );
      assert.include(contents, "home");
      assert.include(contents, "base");
    }).pipe(Effect.provide(layer)),
);

it.effect("keeps same-named projects independent and supports unlinking and re-linking", () =>
  Effect.gen(function* () {
    const { a, b, fs, objects } = yield* setup;
    yield* a.save;
    a.messages.push(message(0));
    yield* fs.writeFileString(a.report, "sample");
    const first = yield* a.project("upload");
    const id = first.projectBindings![0]!.cloudId;
    yield* b.save;
    assert.notEqual((yield* b.project("upload")).projectBindings![0]!.cloudId, id);
    assert.equal((yield* b.run({ type: "projectList" })).cloudProjects?.length, 2);
    assert.equal((yield* a.save).projectBindings?.[0]?.cloudId, id);
    const before = objects.size;
    const cleared = yield* a.run({ type: "projectUnlink", projectId: a.projectId });
    assert.equal(cleared.projectBindings?.length, 0);
    assert.equal((yield* a.project("download", id)).result, "downloaded");
    assert.equal(objects.size, before);
    assert.equal(a.messages.length, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "replaces escaped rollout references once and restores the original bytes on another device",
  () =>
    Effect.gen(function* () {
      const { a, b, fs, objects } = yield* setup;
      yield* a.save;
      yield* b.save;
      const original = [1, 2, 3]
        .map(
          (n) =>
            "记录 rollout-2026-12-24T12-00-00-019a5f00-0000-7000-8000-00000000000" + n + ".jsonl\n",
        )
        .join("");
      const escaped = original.replaceAll("-019a", "\\-019a");
      yield* fs.writeFileString(a.report, escaped);
      const id = (yield* a.project("upload")).projectBindings![0]!.cloudId;
      yield* b.project("download", id);
      assert.equal(yield* fs.readFileString(b.report), escaped);
      yield* fs.writeFileString(a.report, original);
      const preview = (yield* a.preview("upload")).projectPreview!;
      assert.equal(preview.pendingFiles, 1);
      assert.equal(preview.bytes, Buffer.byteLength(original));
      assert.equal((yield* a.project("upload")).result, "uploaded");
      const count = objects.size;
      yield* b.project("download");
      assert.equal(yield* fs.readFileString(b.report), original);
      assert.equal((yield* a.project("upload")).result, "unchanged");
      assert.equal(objects.size, count);
    }).pipe(Effect.provide(layer)),
);

it.effect("drains bounded uploads before failure and resumes only missing chunks", () =>
  Effect.gen(function* () {
    const { a, b, fs, objects, store } = yield* setup;
    const path = yield* Path.Path;
    yield* a.save;
    yield* b.save;
    for (let i = 0; i < 5; i++)
      yield* fs.writeFileString(path.join(a.workspace.root, i + ".txt"), "file " + i);
    const data = Buffer.alloc(8 * 1024 * 1024 + 1, 42);
    yield* fs.writeFile(path.join(a.workspace.root, "2.bin"), data);
    const put = store.put;
    const attempts: string[] = [];
    let active = 0;
    let peak = 0;
    store.put = async (key, data) => {
      if (!key.includes("/文件/")) return put(key, data);
      const attempt = attempts.push(key);
      active++;
      peak = Math.max(active, peak);
      try {
        if (attempt === 4) throw new OssStoreError({ code: "network" });
        await put(key, data);
      } finally {
        active--;
      }
    };
    assert.equal((yield* Effect.flip(a.project("upload"))).reason, "network");
    assert.equal(peak, 4);
    assert.equal(active, 0);
    assert.equal(objects.size, 3);
    assert.isTrue([...objects.keys()].every((key) => key.includes("/文件/")));
    const result = yield* a.project("upload");
    assert.equal(result.result, "uploaded");
    assert.equal(attempts.length, 8);
    assert.equal(new Set(attempts).size, 7);
    assert.equal(active, 0);
    yield* b.project("download", result.projectBindings![0]!.cloudId);
    assert.isTrue(data.equals(yield* fs.readFile(path.join(b.workspace.root, "2.bin"))));
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "round-trips credential-like files on first and repeat fetch while verifying recovery keys",
  () =>
    Effect.gen(function* () {
      const { a, b, fs, faults, objects } = yield* setup;
      yield* a.save;
      yield* fs.writeFileString(a.report, "token: " + config.recoveryKey);
      faults.timeout = true;
      const first = yield* a.project("upload");
      assert.equal(first.result, "uploaded");
      assert.lengthOf(first.projectBindings!, 1);
      const size = objects.size;
      assert.equal((yield* a.project("upload")).result, "unchanged");
      assert.equal(objects.size, size);
      yield* b.run({ type: "save", config: { ...config, recoveryKey: "b".repeat(64) } });
      assert.equal((yield* Effect.flip(b.project("upload"))).reason, "key");
      assert.equal(objects.size, size);
      yield* b.save;
      const id = first.projectBindings![0]!.cloudId;
      assert.equal((yield* b.project("download", id)).result, "downloaded");
      assert.equal(yield* fs.readFileString(b.report), "token: " + config.recoveryKey);
      assert.equal((yield* b.project("download")).result, "unchanged");
      const path = yield* Path.Path;
      const filename = config.accessKeyId + ".txt";
      yield* fs.writeFileString(path.join(a.workspace.root, filename), config.accessKeySecret);
      yield* fs.writeFileString(a.report, "cloud version");
      yield* a.project("upload");
      yield* fs.writeFileString(b.report, "token: local example");
      assert.equal((yield* b.preview("download")).projectPreview?.overwrite?.files, 1);
      assert.equal((yield* b.project("download")).result, "downloaded");
      assert.equal(yield* fs.readFileString(b.report), "cloud version");
      assert.equal(
        yield* fs.readFileString(path.join(b.workspace.root, filename)),
        config.accessKeySecret,
      );
      assert.equal((yield* b.project("download")).result, "unchanged");
    }).pipe(Effect.provide(layer)),
);

it.effect("restores confirmed project and thread notes without changing local capture rules", () =>
  Effect.gen(function* () {
    const { a, b } = yield* setup;
    yield* a.save;
    yield* b.save;
    a.messages.push(message(0));
    const text = "token: synthetic example";
    for (const scope of ["project", "thread"] as const) {
      yield* manageMemory(a.sql, {
        projectId: a.projectId,
        threadId: a.threadId,
        action: { type: "create", scope, text: "Prior note", pinned: false },
      });
    }
    // Simulate previously confirmed notes imported from an older database.
    yield* a.sql`UPDATE nexo_memories SET text = ${text} WHERE project_id = ${a.projectId}`;
    const id = (yield* a.project("upload")).projectBindings![0]!.cloudId;
    yield* b.project("download", id);
    const notes = yield* readNotes(b.sql, { projectId: b.projectId, threadId: b.threadId });
    assert.deepEqual(notes.map((note) => note.scope).sort(), ["project", "thread"]);
    assert.isTrue(notes.every((note) => note.text === text));
    assert.equal((yield* b.project("download")).result, "unchanged");
    const rejected = yield* Effect.flip(
      manageMemory(b.sql, {
        projectId: b.projectId,
        action: { type: "create", scope: "project", text: "token: new example", pinned: false },
      }),
    );
    assert.equal(rejected.reason, "sensitive");
  }).pipe(Effect.provide(layer)),
);

it.effect("does not count a deleted binding or re-import it when syncing a replacement", () =>
  Effect.gen(function* () {
    const { a, b } = yield* setup;
    yield* a.save;
    yield* b.save;
    a.messages.push(message(0));
    const cloudId = (yield* a.project()).projectBindings![0]!.cloudId;
    a.messages.length = 0;
    a.branches.set(ThreadId.make("restored"), [message(0), message(1)]);
    for (const direction of ["upload", "download", "upload"] as const) {
      const result = yield* a.project(direction);
      assert.equal(result.projectPreview?.threads, 1);
      assert.equal(result.projectPreview?.skipped, 0);
      assert.equal(result.lastResult?.skipped, 0);
      assert.isUndefined(result.projectBindings?.[0]?.skippedThreads);
      assert.isEmpty(a.messages);
      assert.equal(a.branches.size, 1);
    }
    yield* b.project("download", cloudId);
    assert.deepEqual([b.messages, ...b.branches.values()].map((m) => m.length).sort(), [1, 2]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "reports actual skip reasons through preview, history and binding, clears them on retry",
  () =>
    Effect.gen(function* () {
      const { a } = yield* setup;
      yield* a.save;
      a.messages.push(message(0));
      yield* a.project();
      a.activity.busy = true;
      const expected = [{ threadId: a.threadId, title: "Draft proposal", reason: "busy" as const }];
      assert.deepEqual((yield* a.preview("upload")).projectPreview?.skippedThreads, expected);
      const result = yield* a.project();
      assert.equal(result.projectPreview?.skipped, 1);
      assert.deepEqual(result.projectPreview?.skippedThreads, expected);
      assert.deepEqual(result.lastResult?.skippedThreads, expected);
      assert.deepEqual(
        (yield* a.run({ type: "status" })).projectBindings?.[0]?.skippedThreads,
        expected,
      );
      a.activity.title = "Do not show " + config.accessKeySecret;
      assert.deepEqual((yield* a.preview("download")).projectPreview?.skippedThreads, [
        { threadId: a.threadId, title: "", reason: "busy" },
      ]);
      a.activity.busy = false;
      a.activity.title = "Empty draft";
      a.branches.set(ThreadId.make("empty"), []);
      assert.deepEqual((yield* a.preview("upload")).projectPreview?.skippedThreads, [
        { threadId: ThreadId.make("empty"), title: "Empty draft", reason: "empty" },
      ]);
      a.branches.clear();
      const retried = yield* a.project();
      assert.equal(retried.projectPreview?.skipped, 0);
      assert.isUndefined(retried.projectBindings?.[0]?.skippedThreads);
      assert.isUndefined(retried.lastResult?.skippedThreads);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps both histories when a skipped busy thread diverges and reuses the imported branch",
  () =>
    Effect.gen(function* () {
      const { a, b, objects } = yield* setup;
      yield* a.save;
      yield* b.save;
      a.messages.push(message(0));
      const id = (yield* a.project("upload")).projectBindings![0]!.cloudId;
      yield* b.project("download", id);
      b.activity.busy = true;
      a.messages.push(message(1));
      yield* manageMemory(a.sql, {
        projectId: a.projectId,
        threadId: a.threadId,
        action: { type: "create", scope: "thread", text: "Cloud branch", pinned: true },
      });
      yield* a.project("upload");
      assert.equal((yield* b.project("download")).projectPreview?.skipped, 1);
      assert.equal(b.messages.length, 1);
      b.activity.busy = false;
      const afterSkip = objects.size;
      assert.equal((yield* Effect.flip(b.preview("upload"))).reason, "remoteChanges");
      b.messages.push(message(3));
      yield* manageMemory(b.sql, {
        projectId: b.projectId,
        threadId: b.threadId,
        action: { type: "create", scope: "thread", text: "Local branch", pinned: true },
      });
      assert.equal((yield* Effect.flip(b.project("upload"))).reason, "remoteChanges");
      assert.deepEqual(b.messages, [message(0), message(3)]);
      assert.equal(objects.size, afterSkip);
      const preview = (yield* b.preview("download")).projectPreview!;
      assert.isUndefined(preview.overwrite);
      const target = {
        ...b.projectTarget,
        direction: "download" as const,
        previewId: preview.previewId,
      };
      b.messages.push(message(4));
      assert.equal(
        (yield* Effect.flip(
          b.run({ type: "projectSync", target: { ...target, confirmOverwrite: true } }),
        )).reason,
        "conflict",
      );
      assert.deepEqual(b.messages, [message(0), message(3), message(4)]);
      const received = yield* b.project("download");
      assert.equal(received.result, "downloaded");
      const cloudBranch = received.continueThreadId!;
      assert.notEqual(cloudBranch, b.threadId);
      assert.deepEqual(b.messages, [message(0), message(3), message(4)]);
      assert.deepEqual(b.branches.get(cloudBranch), a.messages);
      assert.equal((yield* b.project("download")).result, "unchanged");
      assert.equal(b.branches.size, 1);
      const branchNotes = (threadId: ThreadId) =>
        readNotes(b.sql, { projectId: b.projectId, threadId }).pipe(
          Effect.map((items) => items.map((item) => item.text)),
        );
      assert.deepEqual(yield* branchNotes(b.threadId), ["Local branch"]);
      assert.deepEqual(yield* branchNotes(cloudBranch), ["Cloud branch"]);
      b.branches.get(cloudBranch)!.push(message(2));
      yield* b.project("upload");
      const before = objects.size;
      assert.equal((yield* Effect.flip(a.project("upload"))).reason, "remoteChanges");
      const fetched = yield* a.project("download");
      assert.equal(fetched.result, "downloaded");
      assert.deepEqual(a.messages, b.branches.get(cloudBranch));
      assert.deepEqual([...a.branches.values()], [b.messages]);
      assert.equal(objects.size, before);
      assert.equal((yield* a.project("download")).result, "unchanged");
      assert.equal(a.branches.size, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect("reports live progress and records the last error after an uncertain publish", () =>
  Effect.gen(function* () {
    const { a, b, objects, faults, fs } = yield* setup;
    yield* a.save;
    yield* b.save;
    a.messages.push(message(0));
    const first = (yield* a.project("upload")).projectBindings![0]!;
    yield* b.project("download", first.cloudId);
    const before = objects.size;
    yield* fs.writeFileString(a.report, "safe");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    faults.beforePublish = () => {
      started.resolve();
      return release.promise;
    };
    const running = yield* Effect.forkChild(a.project("upload"));
    yield* Effect.promise(() => started.promise);
    const live = yield* a.run({ type: "projectProgress" });
    assert.equal(live.progress?.projectId, first.projectId);
    assert.equal(live.progress?.phase, "publish");
    assert.deepEqual(live.progress?.recent, ["report.md"]);
    assert.isNull(live.projectBindings?.[0]?.lastError);
    assert.notInclude(JSON.stringify(live), a.workspace.root);
    assert.notInclude(JSON.stringify(live), config.recoveryKey);
    assert.isUndefined((yield* a.run({ type: "status" })).progress);
    release.resolve();
    yield* Fiber.join(running);
    const complete = yield* a.run({ type: "projectProgress" });
    assert.isUndefined(complete.progress);
    assert.equal(complete.projectBindings?.[0]?.threads, 1);
    assert.equal(complete.lastResult?.result, "uploaded");
    assert.equal(complete.lastResult?.projectId, first.projectId);
    assert.equal(complete.lastResult?.direction, "upload");
    assert.equal(complete.lastResult?.title, "Shared");
    const after = objects.size;
    assert.isAbove(after, before);

    a.messages.push(message(2));
    faults.timeout = true;
    faults.beforePublish = async () => {
      faults.offline = true;
    };
    assert.equal((yield* Effect.flip(a.project("upload"))).reason, "timeout");
    faults.offline = false;
    const failed = yield* a.run({ type: "status" });
    assert.equal(failed.projectBindings?.[0]?.lastError, "timeout");
    assert.equal((yield* a.project("upload")).result, "unchanged");
    assert.isNull((yield* a.run({ type: "status" })).projectBindings?.[0]?.lastError);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "reports byte progress and keeps the upload running after its request is interrupted",
  () =>
    Effect.gen(function* () {
      const { a, faults, fs } = yield* setup;
      yield* a.save;
      yield* fs.writeFileString(a.report, "hello world");
      const preview = (yield* a.preview("upload")).projectPreview!;
      const target = {
        ...a.projectTarget,
        direction: "upload" as const,
        previewId: preview.previewId,
      };
      const fileStarted = Promise.withResolvers<void>();
      const fileRelease = Promise.withResolvers<void>();
      faults.beforeFilePut = () => {
        fileStarted.resolve();
        return fileRelease.promise;
      };
      const running = yield* Effect.forkChild(a.run({ type: "projectSync", target }));
      yield* Effect.promise(() => fileStarted.promise);
      const during = yield* a.run({ type: "projectProgress" });
      assert.equal(during.progress?.phase, "upload");
      assert.equal(during.progress?.totalBytes, 11);
      assert.equal(during.progress?.action, "sync");
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      faults.beforePublish = () => {
        started.resolve();
        return release.promise;
      };
      fileRelease.resolve();
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(running);
      release.resolve();
      const finished = yield* a.stream.pipe(
        Stream.filter((live) => live.progress === null && live.lastResult?.result === "uploaded"),
        Stream.take(1),
        Stream.runHead,
        Effect.timeout("5 seconds"),
      );
      assert.isTrue(Option.isSome(finished));
      const final = yield* a.run({ type: "projectProgress" });
      assert.equal(final.lastResult?.result, "uploaded");
      assert.equal(final.projectBindings?.[0]?.threads, 0);
      assert.equal(final.projectBindings?.[0]?.files, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "repairs a legacy user-only project on both machines without accepting divergent edits",
  () =>
    Effect.gen(function* () {
      const { a, b, objects } = yield* setup;
      yield* a.save;
      yield* b.save;
      a.messages.push(message(0), message(2));
      const id = (yield* a.project("upload")).projectBindings![0]!.cloudId;
      yield* b.project("download", id);
      a.messages.splice(1, 0, message(1));
      a.messages.push(message(3));
      assert.equal((yield* a.project("upload")).result, "uploaded");
      assert.equal((yield* b.project("download")).result, "downloaded");
      assert.deepEqual(b.messages, a.messages);
      const after = objects.size;
      assert.equal((yield* b.project("download")).result, "unchanged");
      assert.equal(objects.size, after);
      b.messages[2] = { ...message(2), text: "different question" };
      assert.equal((yield* b.project("download")).result, "downloaded");
      assert.equal(b.messages[2]?.text, "different question");
      assert.deepEqual([...b.branches.values()], [a.messages]);
      assert.equal((yield* b.project("upload")).result, "uploaded");
      const settled = objects.size;
      assert.equal((yield* b.project("download")).result, "unchanged");
      assert.equal(objects.size, settled);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps synced memories scoped to the corresponding local conversation on each machine",
  () =>
    Effect.gen(function* () {
      const { a, b, objects } = yield* setup;
      yield* a.save;
      yield* b.save;
      a.messages.push(message(0), message(1));
      yield* manageMemory(a.sql, {
        projectId: a.projectId,
        threadId: a.threadId,
        action: { type: "create", scope: "thread", text: "Weekly digest", pinned: true },
      });
      const sent = yield* a.project("upload");
      assert.equal(sent.projectPreview?.memories, 1);
      yield* b.project("download", sent.projectBindings![0]!.cloudId);
      const [note] = yield* readNotes(b.sql, { projectId: b.projectId, threadId: b.threadId });
      assert.equal(note?.scope, "thread");
      assert.equal(note?.text, "Weekly digest");
      assert.isEmpty(yield* readNotes(b.sql, { projectId: b.projectId }));
      yield* manageMemory(b.sql, {
        projectId: b.projectId,
        threadId: b.threadId,
        action: {
          type: "edit",
          id: note!.id,
          revision: note!.revision,
          text: "Monthly digest",
          pinned: false,
        },
      });
      yield* b.project("upload");
      a.activity.busy = true;
      assert.equal((yield* a.project("download")).projectPreview?.skipped, 1);
      assert.equal(
        (yield* readNotes(a.sql, { projectId: a.projectId, threadId: a.threadId }))[0]?.text,
        "Weekly digest",
      );
      a.activity.busy = false;
      yield* a.project("download");
      const back = yield* readNotes(a.sql, { projectId: a.projectId, threadId: a.threadId });
      assert.lengthOf(back, 1);
      assert.equal(back[0]?.text, "Monthly digest");
      assert.isFalse(back[0]?.pinned);
      const after = objects.size;
      assert.equal((yield* a.project("download")).result, "unchanged");
      assert.equal(objects.size, after);
    }).pipe(Effect.provide(layer)),
);

it.effect("relays turns and repairs in one direction and reports no changes on repeat", () =>
  Effect.gen(function* () {
    const { a, b, objects } = yield* setup;
    yield* a.save;
    yield* b.save;
    a.messages.push(message(0), message(2));
    const id = (yield* a.project("upload")).projectBindings![0]!.cloudId;
    yield* b.project("download", id);
    a.messages.splice(1, 0, message(1));
    a.messages.push(message(3));
    yield* a.project("upload");
    yield* b.project("download");
    assert.deepEqual(
      b.messages,
      Array.from({ length: 4 }, (_, i) => message(i)),
    );
    b.messages.push(message(4), message(5));
    yield* b.project("upload");
    yield* a.project("download");
    assert.deepEqual(
      a.messages,
      Array.from({ length: 6 }, (_, i) => message(i)),
    );
    const count = objects.size;
    assert.equal((yield* a.project("upload")).result, "unchanged");
    assert.equal((yield* b.project("download")).result, "unchanged");
    assert.equal(objects.size, count);
  }).pipe(Effect.provide(layer)),
);

it.effect("syncs chat attachments unencrypted and restores them on the other device", () =>
  Effect.gen(function* () {
    const { a, b, fs, objects } = yield* setup;
    const path = yield* Path.Path;
    yield* a.save;
    yield* b.save;
    const attachmentId = ChatAttachmentId.make(
      "office-thread-0b7b69e7-a1ae-4851-b578-db7106ffc64f",
    );
    const bytes = "unencrypted attachment bytes " + config.accessKeyId;
    yield* fs.writeFileString(path.join(a.attachmentsDir, `${attachmentId}.png`), bytes);
    a.messages.push({
      ...message(0),
      attachments: [
        {
          type: "image",
          id: attachmentId,
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: Buffer.byteLength(bytes),
        },
      ],
    });
    a.messages.push(message(1), message(2));
    const sent = yield* a.project("upload");
    const id = sent.projectBindings![0]!.cloudId;
    assert.isTrue(
      [...objects].some(
        ([key, data]) => key.includes("/附件/") && Buffer.from(data).toString() === bytes,
      ),
    );
    yield* b.project("download", id);
    assert.deepEqual(b.messages, a.messages);
    assert.equal(
      yield* fs.readFileString(path.join(b.attachmentsDir, `${attachmentId}.png`)),
      bytes,
    );
    b.messages[0] = message(0);
    const impact = (yield* b.preview("download")).projectPreview?.overwrite;
    assert.isTrue(impact?.preservesLocalThreads);
    assert.equal(impact?.threadChanges[0]?.messages, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("migrates legacy secret state to SQLite without keeping credentials in state", () =>
  Effect.gen(function* () {
    const { a } = yield* setup;
    const legacy = { config, projects: [], bindings: [] };
    a.values.set("nexo-oss-sync-v1", new TextEncoder().encode(JSON.stringify(legacy)));
    const status = yield* a.run({ type: "status" });
    assert.equal(status.config?.bucket, config.bucket);
    assert.isUndefined(a.values.get("nexo-oss-sync-v1"));
    assert.isDefined(a.values.get("nexo-oss-sync-credentials"));
    const rows = yield* a.sql<{
      readonly location_json: string;
      readonly projects_json: string;
      readonly bindings_json: string;
    }>`SELECT location_json, projects_json, bindings_json FROM nexo_sync_state WHERE id = 1`;
    assert.equal(rows.length, 1);
    assert.notInclude(JSON.stringify(rows), config.accessKeySecret);
    assert.notInclude(JSON.stringify(rows), config.recoveryKey);
    assert.equal((yield* a.run({ type: "clear" })).config, null);
    assert.isUndefined(a.values.get("nexo-oss-sync-credentials"));
    assert.isUndefined(
      yield* loadState(a.sql, {
        get: (key) => Effect.sync(() => Option.fromNullishOr(a.values.get(key))),
        set: () => Effect.void,
        remove: () => Effect.void,
      }),
    );
  }).pipe(Effect.provide(layer)),
);
