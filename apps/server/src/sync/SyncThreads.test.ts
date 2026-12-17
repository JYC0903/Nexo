import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  ProviderThreadId,
  RunId,
  TurnItemId,
  MessageId,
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
  ThreadImportService.layer.pipe(Layer.provide(Layer.merge(runtime, NodeCrypto.layer))),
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
    assert.deepEqual((yield* sync.read(threadId)).messages, [...input.messages]);
    const update = { ...input, threadId, baseCount: 2, messages: [...input.messages, next] };
    assert.equal(yield* sync.apply(update), threadId);
    assert.equal(yield* sync.apply(update), threadId);
    assert.deepEqual((yield* sync.read(threadId)).messages, update.messages);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(projection.thread.historyOrigin, "v1_import");
    assert.deepEqual(projection.thread.modelSelection, modelSelection);
    assert.equal(projection.runs.length, 0);
    assert.equal(projection.turnItems.length, 3);
    assert.equal(projection.contextHandoffs.length, 0);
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
    assert.equal((yield* Effect.flip(sync.read(threadId)))._tag, "SyncThreadError");
    yield* sink.write({ events: [Fixtures.runEvent("completed", "run.updated", run)] });
    assert.equal(yield* sync.apply(update), threadId);
    assert.deepEqual((yield* sync.read(threadId)).messages, [...input.messages]);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(projection.runs.length, 1);
    assert.deepEqual(
      projection.turnItems.map((i) => i.type),
      ["user_message", "dynamic_tool", "assistant_message"],
    );
    assert.equal(projection.contextHandoffs.length, 1);
    const handoff = projection.contextHandoffs[0];
    assert.equal(handoff?.toProviderThreadId, providerThreadId);
    assert.equal(handoff?.history?.messages.length, 1);
    assert.equal(handoff?.history?.messages[0]?.text, input.messages[1].text);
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
