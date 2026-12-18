import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId, type OssSyncTarget } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { manageMemory } from "../memory/MemoryStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { OssStoreError } from "./OssStore.ts";
import { type ArchiveStore, type SyncMessage } from "./SyncArchive.ts";
import { makeEngine } from "./SyncEngine.ts";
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
const layer = Layer.merge(NodeServices.layer, Sqlite.layerMemory);

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const objects = new Map<string, Uint8Array>();
  const faults = { timeout: false, offline: false };
  const store: ArchiveStore = {
    async get(key) {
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
      objects.set(key, data);
      if ((key.includes("/index/") || key.includes("/项目配置/")) && faults.timeout) {
        faults.timeout = false;
        throw new OssStoreError({ code: "timeout" });
      }
    },
  };
  const device = Effect.fn("test.device")(function* (name: string) {
    const workspace = { root: yield* fs.makeTempDirectoryScoped({ prefix: "nexo-sync-" }) };
    const projectId = ProjectId.make(name);
    const threadId = ThreadId.make(name + "-thread");
    const messages: SyncMessage[] = [];
    const activity = { busy: false };
    const values = new Map<string, Uint8Array>();
    const engine = yield* makeEngine({
      sql,
      projects: Effect.sync(() => [
        { id: projectId, title: "Shared", workspaceRoot: workspace.root },
      ]),
      projectRoot: () => Effect.succeed(workspace.root),
      secrets: {
        get: (key) => Effect.sync(() => Option.fromNullishOr(values.get(key))),
        set: (key, value) =>
          Effect.sync(() => {
            values.set(key, value);
          }),
        remove: (key) =>
          Effect.sync(() => {
            values.delete(key);
          }),
      },
      store: () => store,
      threads: {
        list: () => Effect.sync(() => (messages.length ? [threadId] : [])),
        read: () =>
          activity.busy
            ? Effect.fail(new SyncThreadError({ reason: "busy" }))
            : Effect.sync(() => ({ projectId, title: "private token: example", messages })),
        apply: (input) =>
          Effect.sync(() => {
            assert.equal(input.projectId, projectId);
            assert.equal(input.baseCount, messages.length);
            messages.push(...input.messages.slice(input.baseCount));
            return threadId;
          }),
      },
    });
    const target = {
      threadId,
      projectId,
      memory: true,
      auto: true,
      directories: ["report.md"],
    } satisfies OssSyncTarget;
    const projectTarget = { projectId, mode: "auto" as const };
    const project = Effect.fn("test.project")(function* (cloudId?: string) {
      const target = { ...projectTarget, ...(cloudId ? { cloudId } : {}) };
      const { projectPreview } = yield* engine.run({ type: "projectPreview", target });
      return yield* engine.run({
        type: "projectSync",
        target: { ...target, previewId: projectPreview!.previewId },
      });
    });
    const report = path.join(workspace.root, "report.md");
    return {
      ...engine,
      activity,
      project,
      projectTarget,
      target,
      workspace,
      report,
      messages,
      save: engine.run({ type: "save", config }),
      sync: engine.run({ type: "sync", target }),
    };
  });
  return { a: yield* device("office"), b: yield* device("home"), faults, objects, sql, fs };
});

it.effect(
  "round-trips long history, scoped memory and selected files without re-uploading unchanged pages",
  () =>
    Effect.gen(function* () {
      const { a, b, objects, fs, sql } = yield* setup;
      const tested = yield* a.run({ type: "test", config });
      assert.equal(tested.config, null);
      const saved = yield* a.save;
      for (const value of [config.accessKeyId, config.accessKeySecret, config.recoveryKey])
        assert.notInclude(JSON.stringify(saved), value);
      yield* b.save;
      a.messages.push(...Array.from({ length: 2001 }, (_, i) => message(i)));
      a.messages[0] = { ...message(0), text: "token: " + "example".repeat(8) };
      a.messages[1] = { ...message(1), text: config.accessKeySecret };
      yield* fs.writeFileString(a.report, "quarterly report");
      yield* manageMemory(sql, {
        projectId: a.target.projectId,
        action: { type: "create", scope: "project", text: "Prefer weekly reports", pinned: true },
      });
      const preview = yield* a.run({ type: "preview", target: a.target });
      assert.deepEqual(preview.preview, {
        messages: 2001,
        memories: 1,
        files: 1,
        bytes: 16,
        gitMismatch: false,
      });
      assert.equal(objects.size, 0);
      const first = yield* a.sync;
      assert.equal(first.result, "uploaded");
      const syncId = first.bindings[0]!.syncId;
      assert.equal(objects.size, 65);
      for (const [key, data] of objects) {
        assert.notMatch(
          key + Buffer.from(data).toString(),
          /private|quarterly|weekly|report.md|office|dummy-credential|example/,
        );
      }
      const list = yield* b.run({ type: "list" });
      assert.equal(list.cloud?.[0]?.title, "private token: example");
      assert.equal(list.cloud?.[0]?.syncId, syncId);
      const pull = yield* b.run({
        type: "sync",
        target: {
          projectId: b.target.projectId,
          syncId,
          memory: true,
          directories: ["report.md"],
          auto: true,
        },
      });
      assert.equal(pull.result, "downloaded");
      assert.deepEqual(a.messages, b.messages);
      assert.equal(yield* fs.readFileString(b.report), "quarterly report");
      assert.equal((yield* readNotes(sql, b.target))[0]?.text, "Prefer weekly reports");
      b.messages.push(message(2001));
      yield* fs.writeFileString(b.report, "updated");
      yield* b.tick;
      assert.equal(objects.size, 68);
      yield* a.tick;
      assert.deepEqual(a.messages, b.messages);
      assert.equal(yield* fs.readFileString(a.report), "updated");
      assert.equal((yield* a.sync).result, "unchanged");
      assert.equal(objects.size, 68);
      a.messages.pop();
      assert.equal((yield* Effect.flip(a.sync)).reason, "conflict");
      assert.equal(a.messages.length, 2001);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "recovers an uncertain publish, rejects the wrong key, and keeps divergent histories",
  () =>
    Effect.gen(function* () {
      const { a, b, objects, faults } = yield* setup;
      yield* a.save;
      a.messages.push(message(0));
      faults.timeout = true;
      assert.equal((yield* Effect.flip(a.sync)).reason, "timeout");
      const saved = yield* a.sync;
      assert.equal(objects.size, 2);
      const syncId = saved.bindings[0]!.syncId;
      yield* b.run({ type: "save", config: { ...config, recoveryKey: "b".repeat(64) } });
      assert.equal((yield* Effect.flip(b.run({ type: "list" }))).reason, "key");
      yield* b.save;
      yield* b.run({
        type: "sync",
        target: {
          projectId: b.target.projectId,
          syncId,
          memory: true,
          auto: true,
          directories: [],
        },
      });
      faults.offline = true;
      a.messages.push(message(1));
      yield* a.tick;
      assert.equal((yield* a.run({ type: "status" })).bindings[0]?.lastError, "network");
      faults.offline = false;
      yield* a.tick;
      b.messages.push(message(2));
      faults.timeout = true;
      assert.equal((yield* Effect.flip(b.sync)).reason, "timeout");
      const branch = yield* b.sync;
      assert.equal(branch.result, "branched");
      assert.equal(branch.bindings[0]?.auto, false);
      assert.notEqual(branch.bindings[0]?.syncId, syncId);
      assert.equal((yield* a.run({ type: "list" })).cloud?.length, 2);
      assert.deepEqual(a.messages, [message(0), message(1)]);
      assert.deepEqual(b.messages, [message(0), message(2)]);
      yield* a.run({ type: "clear" });
      assert.equal((yield* a.run({ type: "status" })).config, null);
      assert.equal((yield* b.run({ type: "list" })).cloud?.length, 2);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "blocks sync credentials in selected files and automatic sync after a workspace move",
  () =>
    Effect.gen(function* () {
      const { a, b, objects, fs } = yield* setup;
      yield* a.save;
      a.messages.push(message(0));
      yield* fs.writeFileString(a.report, config.recoveryKey);
      assert.equal((yield* Effect.flip(a.sync)).reason, "sensitive");
      assert.equal(objects.size, 0);
      yield* fs.writeFileString(a.report, "safe");
      yield* a.sync;
      a.workspace.root = b.workspace.root;
      yield* a.tick;
      assert.equal((yield* a.run({ type: "status" })).bindings[0]?.lastError, "invalid");
      assert.isFalse(yield* fs.exists(b.report));
    }).pipe(Effect.provide(layer)),
);

it.effect("branches a conflicting document and preserves both versions locally", () =>
  Effect.gen(function* () {
    const { a, b, fs } = yield* setup;
    const path = yield* Path.Path;
    yield* a.save;
    yield* b.save;
    a.messages.push(message(0));
    yield* fs.writeFileString(a.report, "base");
    const syncId = (yield* a.sync).bindings[0]!.syncId;
    yield* b.run({
      type: "sync",
      target: {
        projectId: b.target.projectId,
        syncId,
        memory: false,
        directories: ["report.md"],
        auto: true,
      },
    });
    yield* fs.writeFileString(a.report, "office revision");
    yield* fs.writeFileString(b.report, "home revision");
    yield* a.sync;
    const result = yield* b.sync;
    assert.equal(result.result, "branched");
    assert.equal(result.bindings[0]?.auto, false);
    assert.equal(yield* fs.readFileString(b.report), "home revision");
    const copies = (yield* fs.readDirectory(b.workspace.root)).filter((name) =>
      name.includes(".nexo-conflict-"),
    );
    assert.equal(copies.length, 1);
    assert.equal(
      yield* fs.readFileString(path.join(b.workspace.root, copies[0]!)),
      "office revision",
    );
    assert.equal((yield* a.run({ type: "list" })).cloud?.length, 2);
    assert.equal((yield* b.sync).result, "unchanged");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "previews, links once across different roots and exchanges only changed project resources",
  () =>
    Effect.gen(function* () {
      const { a, b, objects, fs, sql } = yield* setup;
      const path = yield* Path.Path;
      yield* a.save;
      yield* b.save;
      yield* fs.makeDirectory(path.join(a.workspace.root, "空目录"));
      yield* fs.writeFileString(a.report, "quarterly report");
      a.messages.push(...Array.from({ length: 33 }, (_, i) => message(i)));
      yield* manageMemory(sql, {
        projectId: a.target.projectId,
        action: { type: "create", scope: "project", text: "Prefer weekly reports", pinned: true },
      });
      const { projectPreview } = yield* a.run({ type: "projectPreview", target: a.projectTarget });
      assert.deepEqual(projectPreview, {
        previewId: projectPreview!.previewId,
        files: 1,
        bytes: 16,
        threads: 1,
        skipped: 0,
        memories: 1,
        conflicts: 0,
        mode: "full",
      });
      assert.equal(objects.size, 0);
      yield* fs.writeFileString(path.join(a.workspace.root, "新资料.bin"), "more");
      assert.equal(
        (yield* Effect.flip(
          a.run({
            type: "projectSync",
            target: { ...a.projectTarget, previewId: projectPreview!.previewId },
          }),
        )).reason,
        "conflict",
      );
      assert.equal(objects.size, 0);
      const first = yield* a.project();
      assert.equal(first.result, "uploaded");
      const id = first.projectBindings![0]!.cloudId;
      assert.equal(objects.size, 6);
      assert.isTrue(
        [...objects.keys()].some((k) => k.startsWith("Shared--" + id + "/文件/新资料.bin/")),
      );
      for (const [key, data] of objects)
        assert.notMatch(key + Buffer.from(data).toString(), /private|weekly|quarterly|office/);
      assert.equal((yield* a.project()).result, "unchanged");
      const list = yield* b.run({ type: "projectList" });
      assert.equal(list.cloudProjects?.[0]?.cloudId, id);
      yield* fs.writeFileString(path.join(b.workspace.root, "local.txt"), "local only");
      assert.equal((yield* b.project(id)).result, "downloaded");
      assert.equal(objects.size, 6);
      assert.deepEqual(a.messages, b.messages);
      assert.equal(yield* fs.readFileString(b.report), "quarterly report");
      assert.isTrue(yield* fs.exists(path.join(b.workspace.root, "空目录")));
      assert.equal((yield* readNotes(sql, b.target))[0]?.text, "Prefer weekly reports");
      b.messages.push(message(33));
      yield* fs.writeFileString(b.report, "updated");
      assert.equal((yield* b.project()).result, "uploaded");
      assert.equal(objects.size, 10);
      assert.equal((yield* a.project()).result, "downloaded");
      assert.deepEqual(a.messages, b.messages);
      assert.equal(yield* fs.readFileString(a.report), "updated");
      assert.equal((yield* a.project()).result, "unchanged");
      assert.equal(objects.size, 10);
      a.messages.pop();
      assert.equal((yield* Effect.flip(a.project())).reason, "conflict");
      assert.equal(a.messages.length, 33);
    }).pipe(Effect.provide(layer)),
);

it.effect("preserves conflicting files and refuses incompatible file types before import", () =>
  Effect.gen(function* () {
    const { a, b, fs } = yield* setup;
    yield* a.save;
    yield* b.save;
    a.messages.push(message(0));
    yield* fs.writeFileString(a.report, "base");
    const id = (yield* a.project()).projectBindings![0]!.cloudId;
    yield* fs.makeDirectory(b.report);
    assert.equal((yield* Effect.flip(b.project(id))).reason, "conflict");
    assert.equal(b.messages.length, 0);
    yield* fs.remove(b.report);
    yield* b.project(id);
    yield* fs.writeFileString(a.report, "office");
    yield* fs.writeFileString(b.report, "home");
    yield* a.project();
    assert.equal((yield* b.project()).projectPreview?.conflicts, 1);
    assert.equal(yield* fs.readFileString(b.report), "home");
    const copy = (yield* fs.readDirectory(b.workspace.root)).find((n) =>
      n.includes(".nexo-conflict-"),
    );
    assert.equal(
      yield* fs.readFileString((yield* Path.Path).join(b.workspace.root, copy!)),
      "office",
    );
    assert.equal((yield* b.project()).result, "unchanged");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps same-named projects independent, including legacy thread bindings and unlink",
  () =>
    Effect.gen(function* () {
      const { a, b, fs, objects } = yield* setup;
      yield* a.save;
      a.messages.push(message(0));
      yield* fs.writeFileString(a.report, "sample");
      const legacy = (yield* a.sync).bindings[0]!;
      const first = yield* a.project();
      assert.equal(first.bindings[0]?.syncId, legacy.syncId);
      const id = first.projectBindings![0]!.cloudId;
      yield* b.save;
      assert.notEqual((yield* b.project()).projectBindings![0]!.cloudId, id);
      assert.equal((yield* b.run({ type: "projectList" })).cloudProjects?.length, 2);
      yield* a.tick;
      assert.equal((yield* a.save).projectBindings?.[0]?.cloudId, id);
      const before = objects.size;
      const cleared = yield* a.run({ type: "projectUnlink", projectId: a.target.projectId });
      assert.equal(cleared.projectBindings?.length, 0);
      assert.equal(cleared.bindings[0]?.syncId, legacy.syncId);
      assert.equal((yield* a.project(id)).result, "downloaded");
      assert.equal(objects.size, before);
      assert.equal(a.messages.length, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "rejects credential files and recovers an uncertain project publish through explicit linking",
  () =>
    Effect.gen(function* () {
      const { a, b, fs, faults, objects } = yield* setup;
      yield* a.save;
      yield* fs.writeFileString(a.report, config.recoveryKey);
      assert.equal((yield* Effect.flip(a.project())).reason, "sensitive");
      assert.equal(objects.size, 0);
      yield* fs.writeFileString(a.report, "safe");
      faults.timeout = true;
      assert.equal((yield* Effect.flip(a.project())).reason, "timeout");
      const size = objects.size;
      assert.equal((yield* Effect.flip(a.project())).reason, "conflict");
      const id = (yield* a.run({ type: "projectList" })).cloudProjects![0]!.cloudId;
      yield* a.project(id);
      assert.equal(objects.size, size);
      yield* b.run({ type: "save", config: { ...config, recoveryKey: "b".repeat(64) } });
      assert.equal((yield* Effect.flip(b.project())).reason, "key");
      b.messages.push(message(0));
      assert.equal((yield* Effect.flip(b.sync)).reason, "key");
      assert.equal(objects.size, size);
    }).pipe(Effect.provide(layer)),
);

it.effect("catches up a skipped busy thread without accepting divergent edits", () =>
  Effect.gen(function* () {
    const { a, b, objects } = yield* setup;
    yield* a.save;
    yield* b.save;
    a.messages.push(message(0));
    const id = (yield* a.project()).projectBindings![0]!.cloudId;
    yield* b.project(id);
    b.activity.busy = true;
    a.messages.push(message(1));
    yield* a.project();
    assert.equal((yield* b.project()).projectPreview?.skipped, 1);
    assert.equal(b.messages.length, 1);
    b.activity.busy = false;
    assert.equal((yield* b.project()).result, "downloaded");
    assert.deepEqual(a.messages, b.messages);
    b.messages.push(message(2));
    a.messages.push(message(3));
    yield* a.project();
    const before = objects.size;
    assert.equal((yield* Effect.flip(b.project())).reason, "conflict");
    assert.equal(objects.size, before);
    assert.deepEqual(b.messages.at(-1), message(2));
  }).pipe(Effect.provide(layer)),
);
