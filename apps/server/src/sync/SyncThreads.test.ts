import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  ChatAttachmentId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  ProviderThreadId,
  RunId,
  TurnItemId,
  MessageId,
  NodeId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Fixtures from "../../testkit/PersistenceFixtures.ts";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { syncProject } from "./ProjectSync.ts";
import { projectArchive } from "./ProjectArchive.ts";
import { projectTransfer } from "./ProjectTransfer.ts";
import { planHistory } from "./ProjectHistory.ts";
import type { ArchiveStore, SyncMessage } from "./SyncArchive.ts";
import { makeSyncThreads } from "./SyncThreads.ts";

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const input = {
  projectId: ProjectId.make("project:local"),
  title: "Investigate login",
  syncId: "s-laptop",
  baseCount: 0,
  messages: [
    { role: "user", text: "Why does login fail?", createdAt: "2026-10-01T09:00:00.000Z" },
    { role: "assistant", text: "The cookie expired.", createdAt: "2026-10-01T09:01:00.000Z" },
  ],
} as const;
const next = {
  role: "user",
  text: "How to fix it?",
  createdAt: "2026-10-01T09:02:00.000Z",
} as const;
const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Sync must not start a provider"),
};
const runtime = ProviderReplayHarness.layerWithRegistry(
  { name: "sync-threads" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  {
    databaseLayer: SqlitePersistence.layerMemory,
    runEffectWorker: false,
    settings: {
      providerInstances: { [adapter.instanceId]: { driver: adapter.driver, enabled: true } },
    },
  },
);
const layer = Layer.mergeAll(
  runtime,
  SqlitePersistence.layerMemory,
  NodeCrypto.layer,
  ProviderRegistry.layerEmpty,
  ServerSettings.layerTest({ defaultModelSelection: modelSelection }),
  ThreadImportService.layer.pipe(
    Layer.provide(
      Layer.merge(runtime, IdAllocator.layer).pipe(Layer.provideMerge(NodeCrypto.layer)),
    ),
  ),
);

const setup = Effect.gen(function* () {
  const projects = yield* ProjectStore.make;
  const at = input.messages[0].createdAt;
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: input.projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    sequence: 1,
    eventId: EventId.make("project-created"),
    type: "project.created",
    payload: {
      projectId: input.projectId,
      title: "Local project",
      workspaceRoot: "/local",
      defaultModelSelection: modelSelection,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  return yield* makeSyncThreads;
});

it.effect("imports and appends text exactly once without running the model", () =>
  Effect.gen(function* () {
    const sync = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* sync.apply(input);
    assert.equal(yield* sync.apply(input), threadId);
    assert.deepEqual(
      (yield* sync.list(input.projectId)).map(({ id }) => id),
      [threadId],
    );
    assert.deepEqual((yield* sync.read(threadId)).messages, [...input.messages]);
    const update = {
      ...input,
      threadId,
      title: "Login fix",
      baseCount: 2,
      messages: [...input.messages, next],
    };
    assert.equal(yield* sync.apply(update), threadId);
    assert.equal(yield* sync.apply(update), threadId);
    assert.deepEqual((yield* sync.read(threadId)).messages, update.messages);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(projection.thread.title, update.title);
    assert.equal(projection.thread.historyOrigin, "v1_import");
    assert.deepEqual(projection.thread.modelSelection, modelSelection);
    assert.equal(projection.runs.length, 0);
    assert.equal(projection.turnItems.length, 3);
    assert.equal(projection.contextHandoffs.length, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("imports attachment references and fills them into an existing import", () =>
  Effect.gen(function* () {
    const sync = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* sync.apply(input);
    const attachment = {
      type: "image" as const,
      id: ChatAttachmentId.make("s-thread-0b7b69e7-a1ae-4851-b578-db7106ffc64f"),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 128,
    };
    const withAttachment = [{ ...input.messages[0], attachments: [attachment] }, input.messages[1]];
    assert.equal(
      yield* sync.apply({ ...input, threadId, baseCount: 2, messages: withAttachment }),
      threadId,
    );
    assert.deepEqual((yield* sync.read(threadId)).messages, withAttachment);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(projection.messages[0]?.attachments, [attachment]);
    assert.deepEqual(
      projection.turnItems[0]?.type === "user_message" ? projection.turnItems[0].attachments : [],
      [attachment],
    );
    const fresh = yield* sync.apply({
      ...input,
      projectId: input.projectId,
      syncId: "s-fresh",
      messages: withAttachment,
    });
    const freshProjection = yield* projections.getThreadProjection(fresh);
    assert.deepEqual(freshProjection.messages[0]?.attachments, [attachment]);
    assert.deepEqual(
      freshProjection.turnItems[0]?.type === "user_message"
        ? freshProjection.turnItems[0].attachments
        : [],
      [attachment],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "refuses stale prefixes, wrong projects and invalid timestamps without editing history",
  () =>
    Effect.gen(function* () {
      const sync = yield* setup;
      const threadId = yield* sync.apply(input);
      const update = { ...input, threadId, baseCount: 2, messages: [...input.messages, next] };
      for (const bad of [
        { ...update, baseCount: 1 },
        { ...update, projectId: ProjectId.make("another-project") },
        {
          ...update,
          messages: [{ ...input.messages[0], text: "Changed" }, input.messages[1], next],
        },
        { ...update, messages: [...input.messages, { ...next, createdAt: "not a date" }] },
      ])
        assert.equal((yield* Effect.flip(sync.apply(bad)))._tag, "SyncThreadError");
      assert.deepEqual((yield* sync.read(threadId)).messages, [...input.messages]);
    }).pipe(Effect.provide(layer)),
);

it.effect("blocks active threads and hands off only the new suffix to the next native turn", () =>
  Effect.gen(function* () {
    const sync = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("native");
    const now = DateTime.makeUnsafe(input.messages[0].createdAt);
    const providerThreadId = ProviderThreadId.make("native-provider");
    const thread = Fixtures.makeThread(threadId, now, {
      projectId: input.projectId,
      activeProviderThreadId: providerThreadId,
    });
    const run = Fixtures.makeRun(threadId, RunId.make("run:1"), now, { providerThreadId });
    const message = Fixtures.makeMessage(threadId, run.userMessageId, now, {
      runId: run.id,
      role: "user",
      text: input.messages[0].text,
    });
    const system = Fixtures.makeMessage(threadId, MessageId.make("system"), now, {
      runId: run.id,
      role: "system",
      text: "DO NOT SYNC",
    });
    const tool = Fixtures.makeDynamicToolItem(threadId, TurnItemId.make("tool"), now, {
      runId: run.id,
    });
    yield* sink.write({
      events: [
        Fixtures.threadCreatedEvent("create", thread),
        Fixtures.runEvent("starting", "run.created", {
          ...run,
          status: "running",
          completedAt: null,
        }),
        Fixtures.messageUpdatedEvent("message", message),
        Fixtures.messageUpdatedEvent("system", system),
        Fixtures.turnItemUpdatedEvent("prompt", {
          ...tool,
          id: TurnItemId.make("prompt"),
          type: "user_message",
          messageId: message.id,
          inputIntent: "turn_start",
          createdBy: "user",
          creationSource: "web",
          text: message.text,
          attachments: [],
        }),
        Fixtures.turnItemUpdatedEvent("tool", tool),
      ],
    });
    const update = { ...input, threadId, baseCount: 1 };
    assert.equal((yield* Effect.flip(sync.apply(update)))._tag, "SyncThreadError");
    const busy = yield* Effect.flip(sync.read(threadId, "upload"));
    assert.equal(busy._tag === "SyncThreadError" && busy.skipReason, "busy");
    const command = {
      ...tool,
      id: TurnItemId.make("server"),
      type: "command_execution" as const,
      status: "running" as const,
      completedAt: null,
      input: "start-dev-server",
      output: "listening",
      completionWake: "always" as const,
    };
    yield* sink.write({
      events: [
        Fixtures.turnItemUpdatedEvent("server-started", command),
        Fixtures.runEvent("completed", "run.updated", run),
      ],
    });
    assert.deepEqual((yield* sync.read(threadId, "upload")).messages, [input.messages[0]]);
    const background = yield* Effect.flip(sync.read(threadId, "download"));
    assert.equal(background._tag === "SyncThreadError" && background.skipReason, "background");
    assert.equal((yield* Effect.flip(sync.apply(update)))._tag, "SyncThreadError");
    yield* sink.write({
      events: [
        Fixtures.turnItemUpdatedEvent("server-stopped", {
          ...command,
          status: "completed",
          completedAt: now,
        }),
      ],
    });
    assert.equal(yield* sync.apply(update), threadId);
    assert.deepEqual((yield* sync.read(threadId)).messages, [...input.messages]);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(projection.runs.length, 1);
    assert.deepEqual(
      projection.turnItems.map((i) => i.type),
      ["user_message", "dynamic_tool", "command_execution", "assistant_message"],
    );
    assert.equal(projection.contextHandoffs.length, 1);
    const handoff = projection.contextHandoffs[0];
    assert.equal(handoff?.toProviderThreadId, providerThreadId);
    assert.equal(handoff?.history?.messages.length, 1);
    assert.equal(handoff?.history?.messages[0]?.text, input.messages[1].text);
  }).pipe(Effect.provide(layer)),
);

it.effect("reads assistant replies stored on child nodes of the root run", () =>
  Effect.gen(function* () {
    const sync = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("native-answer");
    const startedAt = DateTime.makeUnsafe(input.messages[0].createdAt);
    const answeredAt = DateTime.makeUnsafe(input.messages[1].createdAt);
    const rootNodeId = NodeId.make("node:root");
    const answerNodeId = NodeId.make("node:answer");
    const thread = Fixtures.makeThread(threadId, startedAt, { projectId: input.projectId });
    const run = Fixtures.makeRun(threadId, RunId.make("run:answer"), startedAt, { rootNodeId });
    const user = Fixtures.makeMessage(threadId, run.userMessageId, startedAt, {
      runId: run.id,
      nodeId: rootNodeId,
      role: "user",
      text: input.messages[0].text,
    });
    const answer = Fixtures.makeMessage(threadId, MessageId.make("answer"), answeredAt, {
      runId: run.id,
      nodeId: answerNodeId,
      role: "assistant",
      text: input.messages[1].text,
    });
    yield* sink.write({
      events: [
        Fixtures.threadCreatedEvent("create", thread),
        Fixtures.nodeUpdatedEvent(
          "root",
          Fixtures.makeNode(threadId, rootNodeId, startedAt, {
            runId: run.id,
            kind: "root_turn",
            status: "completed",
          }),
        ),
        Fixtures.nodeUpdatedEvent(
          "answer-node",
          Fixtures.makeNode(threadId, answerNodeId, answeredAt, {
            runId: run.id,
            parentNodeId: rootNodeId,
            rootNodeId,
            kind: "assistant_message",
            status: "completed",
          }),
        ),
        Fixtures.runEvent("completed", "run.created", run),
        Fixtures.messageUpdatedEvent("user", user),
        Fixtures.messageUpdatedEvent("answer", answer),
      ],
    });
    const transcript = yield* sync.read(threadId);
    assert.deepEqual(transcript.messages, [...input.messages]);
    assert.deepEqual(transcript.legacyIndices, [0]);
  }).pipe(Effect.provide(layer)),
);

it.effect("repairs a root-only import in place without losing a native continuation", () =>
  Effect.gen(function* () {
    const sync = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sparse = [input.messages[0], next];
    const fixed = [...input.messages, next, { ...input.messages[1], text: "Refresh the cookie." }];
    const repair = planHistory(fixed, sparse, 2, [0, 2])?.publishRepair;
    assert.deepEqual(repair, { positions: [0, 2], through: 4 });
    const threadId = yield* sync.apply({ ...input, messages: sparse });
    const before = yield* projections.getThreadProjection(threadId);
    const now = DateTime.makeUnsafe("2026-10-01T09:04:00.000Z");
    const run = Fixtures.makeRun(threadId, RunId.make("run:home"), now, {
      providerThreadId: ProviderThreadId.make("home-provider"),
    });
    const message = Fixtures.makeMessage(threadId, run.userMessageId, now, {
      runId: run.id,
      role: "user",
      text: "Continue here",
    });
    yield* sink.write({
      events: [
        Fixtures.runEvent("home", "run.created", run),
        Fixtures.messageUpdatedEvent("home-message", message),
        Fixtures.turnItemUpdatedEvent("home-item", {
          ...Fixtures.makeDynamicToolItem(threadId, TurnItemId.make("home"), now, {
            runId: run.id,
          }),
          type: "user_message",
          messageId: message.id,
          inputIntent: "turn_start",
          createdBy: "user",
          creationSource: "web",
          text: message.text,
          attachments: [],
        }),
      ],
    });
    const local = yield* sync.read(threadId);
    assert.equal(
      planHistory(local.messages, [...fixed, next], 2, local.legacyIndices, repair),
      undefined,
    );
    const plan = planHistory(local.messages, fixed, 2, local.legacyIndices, repair);
    assert.isDefined(plan?.applyRepair);
    const update = {
      ...input,
      threadId,
      baseCount: 3,
      messages: plan!.messages,
      repair: plan!.applyRepair!,
    };
    assert.equal(yield* sync.apply(update), threadId);
    assert.equal(yield* sync.apply(update), threadId);
    const after = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      after.turnItems.map((item) => item.type),
      ["user_message", "assistant_message", "user_message", "assistant_message", "user_message"],
    );
    assert.equal(after.turnItems[0]?.id, before.turnItems[0]?.id);
    assert.equal(after.turnItems[2]?.id, before.turnItems[1]?.id);
    assert.equal(after.turnItems[4]?.runId, run.id);
    assert.deepEqual((yield* sync.read(threadId)).messages, [...fixed, local.messages[2]]);
    assert.equal(after.contextHandoffs.length, 1);
    assert.deepEqual(
      after.contextHandoffs[0]?.history?.messages.map((m) => m.text),
      fixed.map((m) => m.text),
    );
    assert.deepEqual(
      (yield* sync.list(input.projectId)).map(({ id }) => id),
      [threadId],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("preserves more than 2,000 imported messages in the local event store", () =>
  Effect.gen(function* () {
    const sync = yield* setup;
    const messages = Array.from({ length: 2001 }, (_, i) => ({
      ...input.messages[i % 2 === 0 ? 0 : 1],
      text: `Message ${i}`,
      createdAt: input.messages[0].createdAt,
    }));
    const threadId = yield* sync.apply({ ...input, messages });
    const history = yield* sync.read(threadId);
    assert.equal(history.messages.length, messages.length);
    assert.deepEqual(
      history.messages.map((m) => m.text),
      messages.map((m) => m.text),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "imports multiple encrypted conversations into the event store once, even after losing the local mapping",
  () =>
    Effect.gen(function* () {
      const threads = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "nexo-project-" });
      const { projectId } = input;
      const config = {
        bucket: "test-bucket",
        region: "cn-hangzhou",
        endpoint: "",
        prefix: "test/",
        accessKeyId: "dummy-identifier",
        accessKeySecret: "dummy-credential",
        recoveryKey: "b".repeat(64),
      };
      const objects = new Map<string, Uint8Array>();
      const store: ArchiveStore = {
        list: async (prefix) => [...objects.keys()].filter((key) => key.startsWith(prefix)),
        get: async (key) => objects.get(key)!,
        put: async (key, bytes) => {
          objects.set(key, bytes);
        },
      };
      const deps = {
        sql: yield* SqlClient.SqlClient,
        device: "home-host",
        store: () => store,
        projects: Effect.succeed([{ id: projectId, workspaceRoot, title: "Home" }]),
        threads,
      };
      const cloudId = "2".repeat(32);
      const title = "Office";
      const archive = projectArchive(store, config.recoveryKey);
      const transfer = projectTransfer(archive, cloudId, title);
      yield* Effect.promise(async () =>
        archive.publish({
          id: cloudId,
          title,
          updatedAt: input.messages[0].createdAt,
          mode: "full",
          threads: [
            await transfer.writeThread("3".repeat(32), "First", input.messages),
            await transfer.writeThread("4".repeat(32), "Second", [...input.messages, next]),
          ],
          memory: await transfer.writeNotes(Buffer.from("[]")),
          files: [],
          emptyDirectories: [],
        }),
      );
      const state = { config, bindings: [], projects: [] };
      const target = { projectId, cloudId, mode: "auto" as const, direction: "download" as const };
      const link = Effect.gen(function* () {
        const preview = yield* syncProject(deps, state, target, true);
        assert.equal(preview.projectPreview.threads, 2);
        return yield* syncProject(
          deps,
          state,
          { ...target, previewId: preview.projectPreview.previewId },
          false,
        );
      });
      yield* link;
      const retry = yield* link;
      const linked = { ...state, projects: [retry.link!] };
      const preview = yield* syncProject(deps, linked, target, true);
      const result = yield* syncProject(
        deps,
        linked,
        { ...target, previewId: preview.projectPreview.previewId },
        false,
      );
      assert.equal(result.result, "unchanged");
      const ids = (yield* threads.list(projectId)).map(({ id }) => id);
      assert.equal(ids.length, 2);
      const synced = yield* Effect.forEach(ids, (id) => threads.read(id));
      assert.deepEqual(synced.map((t) => t.messages.length).sort(), [2, 3]);
      assert.equal(objects.size, 4);

      // Re-uploading a pre-sourceRoot manifest upgrades just the manifest, even without new turns.
      const upload = { ...target, direction: "upload" as const };
      const upgrade = yield* syncProject(deps, linked, upload, true);
      const upgraded = yield* syncProject(
        deps,
        linked,
        { ...upload, previewId: upgrade.projectPreview.previewId },
        false,
      );
      assert.equal(upgraded.result, "uploaded");
      assert.equal(
        (yield* Effect.promise(() => archive.load(cloudId))).data.sourceRoot,
        workspaceRoot,
      );
      assert.equal(objects.size, 5);

      const head = yield* Effect.promise(() => archive.load(cloudId));
      const renamed = yield* Effect.promise(() =>
        archive.publish(
          {
            ...head.data,
            threads: head.data.threads.map((row) =>
              row.title === "First" ? { ...row, title: "Renamed first" } : row,
            ),
          },
          head.revision,
        ),
      );
      // Older clients could save the revision without applying a title-only change.
      const stale = {
        ...state,
        projects: [{ ...upgraded.link!, revision: renamed.revision }],
      };
      const fetchRename = Effect.gen(function* () {
        const preview = yield* syncProject(deps, stale, target, true);
        const overwrite = "overwrite" in preview.projectPreview && preview.projectPreview.overwrite;
        if (overwrite) {
          assert.deepEqual(overwrite.threadChanges, [
            { title: "First", action: "rename", messages: 0 },
          ]);
        }
        return yield* syncProject(
          deps,
          stale,
          {
            ...target,
            previewId: preview.projectPreview.previewId,
            ...(overwrite ? { confirmOverwrite: true } : {}),
          },
          false,
        );
      });
      assert.equal((yield* fetchRename).result, "downloaded");
      assert.deepEqual(
        (yield* threads.list(projectId)).map(({ id }) => id),
        ids,
      );
      assert.deepEqual(
        yield* Effect.forEach(ids, (id) => threads.read(id)),
        synced.map((thread) =>
          thread.title === "First" ? { ...thread, title: "Renamed first" } : thread,
        ),
      );
      assert.equal((yield* fetchRename).result, "unchanged");

      // A later manifest diverges on the first conversation and omits the second.
      const cloud = [input.messages[0], { ...input.messages[1], text: "Cloud branch" }];
      yield* Effect.promise(async () =>
        archive.publish(
          {
            ...head.data,
            threads: [await transfer.writeThread("3".repeat(32), "Renamed first", cloud)],
          },
          renamed.revision,
        ),
      );
      const forked = yield* fetchRename;
      assert.isDefined(forked.continueThreadId);
      assert.notInclude(ids, forked.continueThreadId);
      // Retry as if the import succeeded but the updated link was not saved.
      assert.equal((yield* fetchRename).continueThreadId, forked.continueThreadId);
      assert.lengthOf(yield* threads.list(projectId), 3);
      assert.deepEqual((yield* threads.read(forked.continueThreadId!)).messages, cloud);
      for (const [i, id] of ids.entries())
        assert.deepEqual((yield* threads.read(id)).messages, synced[i]!.messages);
      const reconnected = { ...state, projects: [forked.link!] };
      const check = yield* syncProject(deps, reconnected, upload, true);
      yield* syncProject(
        deps,
        reconnected,
        { ...upload, previewId: check.projectPreview.previewId },
        false,
      );
      const published = (yield* Effect.promise(() => archive.load(cloudId))).data.threads;
      assert.lengthOf(published, 3);
      assert.includeMembers(
        published.map((row) => row.id),
        ["3".repeat(32), "4".repeat(32)],
      );
    }).pipe(Effect.provide(Layer.merge(layer, NodeFileSystem.layer))),
);

it.effect(
  "imports a cloud fork under a stable handoff without deleting the original conversation",
  () =>
    Effect.gen(function* () {
      const sync = yield* setup;
      const threadId = yield* sync.apply(input);
      const cloud: SyncMessage[] = [
        input.messages[0],
        {
          role: "assistant",
          text: "The server expired the session.",
          createdAt: "2026-10-01T09:03:00.000Z",
        },
      ];
      const branch = { ...input, handoffId: "sync-fork-local", messages: cloud };
      const imported = yield* sync.apply(branch);
      assert.notEqual(imported, threadId);
      assert.equal(yield* sync.apply(branch), imported);
      assert.deepEqual((yield* sync.read(threadId)).messages, [...input.messages]);
      assert.deepEqual((yield* sync.read(imported)).messages, cloud);
      assert.sameMembers(
        (yield* sync.list(input.projectId)).map(({ id }) => id),
        [threadId, imported],
      );
    }).pipe(Effect.provide(layer)),
);
