import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProviderThreadId,
  ThreadId,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import {
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
  makeProviderThread,
  makeThread,
  makeRun,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { importedMessageEvents } from "./importedHistory.ts";

it.effect(
  "copies a locked import without a checkpoint and delivers only the prior dialogue on explicit send",
  () =>
    Effect.gen(function* () {
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: "codex-copy" },
        ProviderAdapterRegistry.layerSingle(
          makeCapturingCodexAdapter(captured, {
            response: "ok",
            modelSelection: TEST_MODEL_SELECTION,
          }),
        ),
        { runEffectWorker: false },
      );
      yield* Effect.gen(function* () {
        const api = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const id = ThreadId.make("import:codex:existing");
        const target = ThreadId.make("thread:copy");
        const now = yield* DateTime.now;
        const provider = makeProviderThread(id, ProviderThreadId.make("provider:locked"), now, {
          nativeThreadRef: { strength: "strong", driver: TEST_PROVIDER_DRIVER, nativeId: "locked" },
        });
        const thread = makeThread(id, now, {
          historyOrigin: "v1_import",
          activeProviderThreadId: provider.id,
          createdBy: "system",
          creationSource: "server",
        });
        const failed = makeRun(id, RunId.make("failed"), now, {
          status: "failed",
          startedAt: null,
          providerThreadId: provider.id,
        });
        yield* sink.write({
          events: [
            {
              type: "thread.created",
              id: EventId.make("create-source"),
              threadId: id,
              occurredAt: now,
              payload: thread,
            },
            {
              type: "provider-thread.updated",
              id: EventId.make("provider-source"),
              threadId: id,
              occurredAt: now,
              payload: provider,
            },
            ...(["user", "assistant"] as const).flatMap((role, index) =>
              importedMessageEvents({
                threadId: id,
                index,
                prefix: "test-copy",
                message: {
                  role,
                  text: index === 0 ? "Use the cobalt project." : "Cobalt is saved.",
                  createdAt: DateTime.formatIso(now),
                },
              }),
            ),
            {
              type: "run.updated",
              id: EventId.make("failed"),
              threadId: id,
              runId: failed.id,
              occurredAt: now,
              payload: failed,
            },
            {
              type: "message.updated",
              id: EventId.make("never-sent"),
              threadId: id,
              runId: failed.id,
              occurredAt: now,
              payload: {
                id: failed.userMessageId,
                createdBy: "user",
                creationSource: "web",
                threadId: id,
                runId: failed.id,
                nodeId: null,
                role: "user",
                text: "never-sent",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        const copy = {
          type: "thread.fork",
          sourceThreadId: id,
          targetThreadId: target,
          commandId: CommandId.make("copy"),
          createdBy: "user",
          creationSource: "web",
          sourcePoint: { type: "latest_stable" },
          copyCodexHistory: true,
        } as const;
        yield* api.dispatch(copy);
        yield* api.dispatch(copy);
        const result = yield* api.getThreadProjection(target);
        assert.equal(result.thread.projectId, thread.projectId);
        assert.deepEqual(
          result.messages.map((m) => m.text),
          ["Use the cobalt project.", "Cobalt is saved."],
        );
        assert.isEmpty(result.providerThreads);
        assert.isEmpty(result.runs);
        assert.isEmpty(yield* Ref.get(captured));
        yield* api.dispatch({
          type: "message.dispatch",
          threadId: target,
          commandId: CommandId.make("send-copy"),
          messageId: MessageId.make("send"),
          text: "Continue now.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        const turns = yield* Ref.get(captured);
        assert.lengthOf(turns, 1);
        assert.include(turns[0]!.text, "cobalt project");
        assert.notInclude(turns[0]!.text, "never-sent");
        assert.notEqual(turns[0]!.providerThreadId, provider.id);
        assert.deepEqual(
          (yield* api.getThreadProjection(id)).providerThreads[0]?.nativeThreadRef,
          provider.nativeThreadRef,
        );
      }).pipe(Effect.provide(runtime));
    }),
);
