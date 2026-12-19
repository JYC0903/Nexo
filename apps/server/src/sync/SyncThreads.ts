import {
  ContextHandoffId,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  EventId,
  isDelegatedAppThread,
  isListedThreadLineage,
  isRuntimeModeAbove,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpImportedMessage,
  type ProjectId,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { importedMessageEvents } from "../orchestration-v2/importedHistory.ts";
import * as ThreadImport from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ProjectData } from "./ProjectArchive.ts";

export class SyncThreadError extends Schema.TaggedError<SyncThreadError>()("SyncThreadError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

interface ApplyInput {
  readonly projectId: ProjectId;
  readonly threadId?: ThreadId;
  readonly syncId: string;
  readonly title: string;
  readonly messages: ReadonlyArray<OrchestratorMcpImportedMessage>;
  readonly baseCount: number;
  readonly handoffId?: string;
  readonly repair?: NonNullable<ProjectData["threads"][number]["repair"]>;
}

const changed = () => new SyncThreadError({ reason: "The conversation changed. Sync again." });

export const makeSyncThreads = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const imports = yield* ThreadImport.ThreadImportService;
  const projects = yield* ProjectStore.make;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const sink = yield* EventSink.EventSinkV2;
  const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2.pipe(
    Effect.provide(TurnItemPositionStore.layer),
  );
  const handoffs = yield* ContextHandoffService.ContextHandoffServiceV2.pipe(
    Effect.provide(ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer))),
  );

  const load = Effect.fn("SyncThreads.load")(function* (threadId: ThreadId) {
    const records = yield* threads.getThreadRecords(
      threadId,
      ["messages", "runs", "runtimeRequests", "nodes"],
      {
        messageRoles: ["user", "assistant"],
      },
    );
    const { thread, runs, nodes } = records;
    if (
      thread.archivedAt != null ||
      thread.deletedAt != null ||
      thread.linkOrigin != null ||
      thread.guestShare != null ||
      thread.workflowRun != null ||
      isDelegatedAppThread(thread) ||
      !isListedThreadLineage(thread.lineage) ||
      (thread.handoff != null && thread.handoff.state !== "failed")
    )
      return yield* new SyncThreadError({ reason: "This conversation is not available for sync." });

    const shell = yield* threads.getThreadShell(threadId);
    if (
      !shell ||
      shell.pendingBackgroundTasks?.length ||
      shell.runningSubagentCount ||
      (yield* threads.getWorkspaceMoveBlocker(records)) !== null
    ) {
      return yield* new SyncThreadError({
        reason: "Wait for the conversation to finish before syncing.",
      });
    }
    const roots = new Map(
      runs
        .filter(
          (run) =>
            run.status !== "rolled_back" &&
            run.delegatedTaskId === undefined &&
            !(run.status === "cancelled" && run.startedAt === null),
        )
        .map((run) => [run.id, run.rootNodeId]),
    );
    // Assistant messages live on child nodes of the run's root; compare by root ownership.
    const nodeRoots = new Map(nodes.map((node) => [node.id, node.rootNodeId]));
    // Only root dialogue crosses machines. In particular do not serialize provider state,
    // tool calls, reasoning, files, other users' messages, or synthetic automation prompts.
    const messages: OrchestratorMcpImportedMessage[] = [];
    const legacyIndices: number[] = [];
    const messageIds: string[] = [];
    for (const m of records.messages) {
      if (
        m.streaming ||
        m.role === "system" ||
        m.notification ||
        m.workflowScript ||
        m.scheduledTaskId ||
        m.context?.guest ||
        m.linkedSender ||
        m.senderThreadId ||
        m.delegatedCompletion ||
        m.idleCompaction ||
        !m.text.trim() ||
        (m.role === "user" && m.createdBy !== "user")
      )
        continue;
      if (
        m.runId === null
          ? m.nodeId !== null
          : !roots.has(m.runId) ||
            (m.nodeId !== null &&
              m.nodeId !== roots.get(m.runId) &&
              nodeRoots.get(m.nodeId) !== roots.get(m.runId))
      )
        continue;
      if (m.runId === null || m.nodeId === null || m.nodeId === roots.get(m.runId))
        legacyIndices.push(messages.length);
      messageIds.push(m.id);
      messages.push({ role: m.role, text: m.text, createdAt: DateTime.formatIso(m.createdAt) });
    }
    return { thread, runs, messages, legacyIndices, messageIds };
  });

  const read = Effect.fn("SyncThreads.read")(function* (threadId: ThreadId) {
    const { thread, messages, legacyIndices } = yield* load(threadId);
    return { title: thread.title, projectId: thread.projectId, messages, legacyIndices };
  });

  const create = Effect.fn("SyncThreads.create")(function* (input: ApplyInput) {
    const project = yield* projects.get(input.projectId);
    if (Option.isNone(project) || project.value.archivedAt != null) {
      return yield* new SyncThreadError({
        reason: "Choose a local project for this conversation.",
      });
    }
    const settings = resolveProjectSettings(
      yield* settingsService.getSettings,
      input.projectId,
      project.value,
    ).settings;
    const ceiling = settingsService.managedPolicy?.limits?.maxRuntimeMode;
    const provider = (yield* registry.getProviders).find(
      (p) =>
        p.enabled &&
        p.installed &&
        p.models.length > 0 &&
        resolveProjectProviderInstanceEnabled(settings, input.projectId, p.instanceId),
    );
    // Remote data must never select a local executable, model, checkout, or permissions.
    return yield* imports.importThread({
      source: {
        environmentId: EnvironmentId.make("nexo-sync"),
        threadId: ThreadId.make(input.syncId),
        handoffId: input.handoffId ?? "sync-v1",
      },
      projectId: input.projectId,
      title: input.title,
      modelSelection: settings.defaultModelSelection ?? {
        instanceId: provider?.instanceId ?? ProviderInstanceId.make("codex"),
        model:
          (provider?.models.find((m) => m.isDefault) ?? provider?.models[0])?.slug ?? DEFAULT_MODEL,
      },
      runtimeMode:
        ceiling && isRuntimeModeAbove(settings.defaultRuntimeMode, ceiling)
          ? ceiling
          : settings.defaultRuntimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      linkOrigin: undefined,
      messages: input.messages,
    });
  });

  const apply = Effect.fn("SyncThreads.apply")(function* (input: ApplyInput) {
    if (input.messages.some((m) => !m.text.trim() || Option.isNone(DateTime.make(m.createdAt)))) {
      return yield* new SyncThreadError({ reason: "Invalid conversation history." });
    }
    let threadId = input.threadId;
    if (threadId === undefined) {
      const result = yield* create(input);
      if (result.created) return result.threadId;
      threadId = result.threadId;
    }

    const sequence = yield* sink.latestSequence({ threadId });
    const { thread, runs, messages, messageIds } = yield* load(threadId);
    // Recheck the complete prefix locally. A retried download after an interrupted
    // bookkeeping write may already have landed, but divergent history is never replaced.
    if (thread.projectId !== input.projectId) return yield* changed();
    const matches = (m: OrchestratorMcpImportedMessage, i: number) => {
      const other = input.messages[i];
      return m.role === other?.role && m.text === other.text && m.createdAt === other.createdAt;
    };
    if (messages.length === input.messages.length && messages.every(matches)) return threadId;
    const { repair } = input;
    const inserted = repair ? repair.through - repair.positions.length : 0;
    if (
      messages.length !== input.baseCount ||
      (repair &&
        (thread.historyOrigin !== "v1_import" ||
          inserted <= 0 ||
          repair.positions.length > messages.length)) ||
      !messages.every((m, i) => matches(m, repair?.positions[i] ?? i + inserted))
    )
      return yield* changed();

    const now = yield* DateTime.now;
    const last = runs.at(-1);
    const events: OrchestrationV2DomainEvent[] = [];
    let nextIndex = input.baseCount;
    const append = (message: OrchestratorMcpImportedMessage) =>
      events.push(
        ...importedMessageEvents({
          prefix: "nexo-sync",
          threadId,
          index: nextIndex++,
          message,
        }),
      );
    let reflow = 0;
    if (repair) {
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["user_message", "assistant_message"],
      });
      const native = turnItems.findIndex((item) => item.runId !== null);
      const imported = native < 0 ? turnItems : turnItems.slice(0, native);
      if (
        imported.length < repair.positions.length ||
        imported.some(
          (item, i) =>
            (item.type !== "user_message" && item.type !== "assistant_message") ||
            item.messageId !== messageIds[i],
        )
      )
        return yield* changed();

      // Keep the imported ids. Move only the run-less prefix within its original
      // range, interleaving the missing replies ahead of any native runs.
      const retain = (item: OrchestrationV2TurnItem) =>
        events.push({
          id: EventId.make(`nexo-sync:restore:${sequence}:${item.id}`),
          threadId,
          type: "turn-item.updated",
          occurredAt: now,
          payload: item,
        });
      let prior = 0;
      for (let i = 0; i < repair.through; i++) {
        if (repair.positions[prior] === i) retain(imported[prior++]!);
        else append(input.messages[i]!);
      }
      for (const item of imported.slice(prior)) retain(item);
      reflow = imported.length + inserted;
    }
    for (const message of input.messages.slice(input.baseCount + inserted)) append(message);
    const items = events.flatMap((e) => (e.type === "turn-item.updated" ? [e.payload] : []));
    // The first run on an imported conversation already consumes its run-less history.
    // A resumed local provider session instead needs the newly arrived suffix once.
    const toProviderThreadId =
      thread.activeProviderThreadId ??
      runs.findLast((run) => run.providerThreadId != null)?.providerThreadId;
    if (last && toProviderThreadId) {
      const handoff = yield* handoffs.prepareLegacyImport({
        threadId,
        targetRunId: IdAllocator.derive.run({ threadId, ordinal: last.ordinal + 1 }),
        toProviderThreadId,
        toProviderInstanceId: thread.providerInstanceId,
        items,
        createdAt: now,
      });
      const id = ContextHandoffId.make(`nexo-sync:${handoff.id}`);
      events.push({
        id: EventId.make(`event:${id}`),
        threadId,
        type: "context-handoff.updated",
        occurredAt: now,
        payload: { ...handoff, id, coveredRunOrdinals: { from: last.ordinal, to: last.ordinal } },
      });
    }
    events.push({
      id: EventId.make(`nexo-sync:metadata:${threadId}:${sequence}`),
      threadId,
      type: "thread.metadata-updated",
      occurredAt: now,
      payload: { ...thread, updatedAt: now },
    });
    const written = yield* sink.write({
      events,
      onlyIf: Effect.gen(function* () {
        if ((yield* sink.latestSequence({ threadId })) !== sequence) return false;
        // Reserve positions within the same transaction as the events. The default
        // run-less slot (zero) would render this suffix before every local turn.
        for (const [index, item] of items.entries()) {
          yield* positions.allocate({
            threadId,
            turnItemId: item.id,
            runId: null,
            runOrdinal: index < reflow ? 0 : (last?.ordinal ?? 0),
            moveToEnd: index < reflow,
          });
        }
        return true;
      }).pipe(Effect.orDie),
    });
    if (written.length === 0) return yield* changed();
    return threadId;
  });

  const remove = Effect.fn("SyncThreads.remove")(function* (threadId: ThreadId) {
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    if (thread.deletedAt !== null) return;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`nexo-sync:delete:${threadId}`),
          threadId,
          type: "thread.deleted",
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    });
  });

  const list = (projectId: ProjectId) =>
    threads
      .listProjectThreads({ projectId, includeSubagents: false })
      .pipe(Effect.map((entries) => entries.map(({ id }) => id)));
  return { read, apply, remove, list };
});
