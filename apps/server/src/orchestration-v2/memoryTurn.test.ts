import { assert, it } from "@effect/vitest";
import {
  CommandId,
  GuestShareId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import { TEST_MODEL_SELECTION, makeProviderThread } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { manageMemory } from "../memory/MemoryStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { withTurnMemory } from "./memoryTurn.ts";

it.effect(
  "recalls approved notes across threads at the provider boundary, never in the timeline or automation",
  () =>
    Effect.gen(function* () {
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const db = SqlitePersistence.layerMemory;
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: "memory-turn" },
        ProviderAdapterRegistry.layerSingle(
          makeCapturingCodexAdapter(captured, {
            response: "ok",
            modelSelection: TEST_MODEL_SELECTION,
          }),
        ),
        { databaseLayer: db, runEffectWorker: false },
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("project:memory");
        const send = Effect.fn("test.memoryTurn.send")(function* (
          name: string,
          text: string,
          mode: "direct" | "scheduled" | "shared" = "direct",
        ) {
          const threadId = ThreadId.make(`thread:${name}`);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${name}`),
            threadId,
            projectId,
            title: name,
            modelSelection: TEST_MODEL_SELECTION,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          if (mode === "shared") {
            yield* orchestrator.dispatch({
              type: "thread.guest-share.open",
              commandId: CommandId.make("guest-share"),
              threadId,
              shareId: GuestShareId.make("guest:memory"),
              host: "env.t3.test",
              expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 })),
            });
          }
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`send:${name}`),
            threadId,
            messageId: MessageId.make(`message:${name}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            ...(mode === "scheduled" ? { scheduledTaskId: ScheduledTaskId.make("automatic") } : {}),
          });
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(projection.messages.find((m) => m.role === "user")?.text, text);
          const turns = (yield* Ref.get(captured)).filter((turn) => turn.threadId === threadId);
          assert.lengthOf(turns, 1);
          return turns[0]!.text;
        });
        const list = manageMemory(sql, { projectId, action: { type: "list" } });
        const raw = "Remember: all builds use Vite.";
        assert.equal(yield* send("disabled", raw), raw);
        assert.isEmpty((yield* list).items);
        yield* manageMemory(sql, {
          projectId,
          action: { type: "settings", capture: true, recall: true },
        });
        assert.equal(yield* send("author", raw), raw);
        const [item] = (yield* list).items;
        assert.isDefined(item);
        assert.equal(item.status, "pending");
        assert.equal(item.sourceMessageId, "message:author");
        const prompt = "How do builds work?";
        assert.notInclude(yield* send("before", prompt), item.text);
        yield* manageMemory(sql, {
          projectId,
          action: {
            type: "approve",
            id: item.id,
            revision: item.revision,
            text: item.text,
            pinned: false,
          },
        });
        const delivered = yield* send("after", prompt);
        assert.lengthOf(delivered.split(item.text), 2);
        assert.isTrue(delivered.endsWith(`User message:\n${prompt}`));
        const after = yield* orchestrator.getThreadProjection(ThreadId.make("thread:after"));
        assert.notInclude(JSON.stringify(after), item.text);
        const scheduled = yield* send("scheduled", "Remember: all builds use Parcel.", "scheduled");
        assert.notInclude(scheduled, item.text);
        assert.notInclude(scheduled, "t3_memory_suggest");
        const sharedText = "Remember: all builds use Node.";
        assert.equal(yield* send("shared", sharedText, "shared"), sharedText);
        assert.lengthOf((yield* list).items, 1);
        assert.equal(yield* send("command", "/build builds"), "/build builds");
      }).pipe(Effect.provide(Layer.merge(db, runtime)));
    }),
);

it.effect(
  "leaves mandatory context intact when native handoff or model usage exhausts the budget",
  () =>
    Effect.gen(function* () {
      const input = {
        memory: "saved preference",
        userText: "What is next?",
        context: "unseen history",
        tokenCap: 1024,
        attachments: [],
        injectedBytes: 0,
        providerThread: makeProviderThread(
          ThreadId.make("thread"),
          ProviderThreadId.make("provider"),
          yield* DateTime.now,
        ),
      };
      assert.include(withTurnMemory(input), input.memory);
      assert.equal(withTurnMemory({ ...input, injectedBytes: 4096 }), input.context);
      assert.equal(
        withTurnMemory({
          ...input,
          providerThread: {
            ...input.providerThread,
            contextUsage: { maxTokens: 32_000, usedTokens: 31_900 },
          },
        }),
        input.context,
      );
    }),
);
