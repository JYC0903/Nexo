import {
  ContextHandoffId,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  EventId,
  isDelegatedAppThread,
  isListedThreadLineage,
  isRuntimeModeAbove,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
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
import { newSyncId, sameAttachments, type SyncMessage } from "./SyncArchive.ts";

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
  readonly messages: ReadonlyArray<SyncMessage>;
  readonly baseCount: number;
  readonly handoffId?: string;
  readonly repair?: NonNullable<ProjectData["threads"][number]["repair"]>;
}

const sameCore = (a: SyncMessage, b: SyncMessage | undefined) =>
  a.role === b?.role && a.text === b.text && a.createdAt === b.createdAt;
const sameMessage = (a: SyncMessage, b: SyncMessage | undefined) =>
  sameCore(a, b) && sameAttachments(a.attachments, b?.attachments);
const importedMessage = (message: SyncMessage) => ({
  role: message.role,
  text: message.text,
  createdAt: message.createdAt,
  ...(message.attachments?.length ? { attachments: message.attachments } : {}),
});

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

  const load = Effect.fn("SyncThreads.load")(function* (threadId: ThreadId, upload = false) {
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
      // A dev server may outlive its turn. Only uploads can snapshot the settled
      // dialogue without replacing the conversation that owns the command.
      shell.pendingBackgroundTasks?.some((task) => !upload || task.kind !== "command") ||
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
    const messages: SyncMessage[] = [];
    const rawMessages: OrchestrationV2ConversationMessage[] = [];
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
        (!m.text.trim() && m.attachments.length === 0) ||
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
      // The old exporter skipped empty-text messages, including attachment-only messages.
      if (
        m.text.trim() &&
        (m.runId === null || m.nodeId === null || m.nodeId === roots.get(m.runId))
      )
        legacyIndices.push(messages.length);
      messageIds.push(m.id);
      rawMessages.push(m);
      messages.push({
        role: m.role,
        text: m.text,
        createdAt: DateTime.formatIso(m.createdAt),
        ...(m.attachments.length ? { attachments: m.attachments } : {}),
      });
    }
    return { thread, runs, messages, rawMessages, legacyIndices, messageIds };
  });

  const read = Effect.fn("SyncThreads.read")(function* (
    threadId: ThreadId,
    direction?: "upload" | "download",
  ) {
    const { thread, messages, legacyIndices } = yield* load(threadId, direction === "upload");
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
      messages: input.messages.map(importedMessage),
    });
  });

  const apply = Effect.fn("SyncThreads.apply")(function* (input: ApplyInput) {
    if (
      input.messages.some(
        (m) =>
          (!m.text.trim() && !m.attachments?.length) || Option.isNone(DateTime.make(m.createdAt)),
      )
    ) {
      return yield* new SyncThreadError({ reason: "Invalid conversation history." });
    }
    let threadId = input.threadId;
    if (threadId === undefined) {
      const result = yield* create(input);
      if (result.created) return result.threadId;
      threadId = result.threadId;
    }

    const sequence = yield* sink.latestSequence({ threadId });
    const { thread, runs, messages, rawMessages, messageIds } = yield* load(threadId);
    // Recheck the complete prefix locally. A retried download after an interrupted
    // bookkeeping write may already have landed, but divergent history is never replaced.
    if (thread.projectId !== input.projectId) return yield* changed();
    const historyMatches =
      messages.length === input.messages.length &&
      messages.every((m, i) => sameMessage(m, input.messages[i]));
    if (historyMatches && thread.title === input.title) return threadId;
    const repair = historyMatches ? undefined : input.repair;
    const inserted = repair ? repair.through - repair.positions.length : 0;
    const inputIndex = (i: number) => repair?.positions[i] ?? i + inserted;
    if (
      !historyMatches &&
      (messages.length !== input.baseCount ||
        (repair &&
          (thread.historyOrigin !== "v1_import" ||
            inserted <= 0 ||
            repair.positions.length > messages.length)) ||
        !messages.every((m, i) => sameCore(m, input.messages[inputIndex(i)])))
    )
      return yield* changed();

    const now = yield* DateTime.now;
    const last = runs.at(-1);
    const events: OrchestrationV2DomainEvent[] = [];
    const items: OrchestrationV2TurnItem[] = [];
    let nextIndex = input.baseCount;
    const append = (message: SyncMessage) => {
      const added = importedMessageEvents({
        prefix: "nexo-sync",
        threadId,
        index: nextIndex++,
        message: importedMessage(message),
      });
      events.push(...added);
      for (const event of added) if (event.type === "turn-item.updated") items.push(event.payload);
    };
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
      const retain = (item: OrchestrationV2TurnItem) => {
        items.push(item);
        events.push({
          id: EventId.make(`nexo-sync:restore:${sequence}:${item.id}`),
          threadId,
          type: "turn-item.updated",
          occurredAt: now,
          payload: item,
        });
      };
      let prior = 0;
      for (let i = 0; i < repair.through; i++) {
        if (repair.positions[prior] === i) retain(imported[prior++]!);
        else append(input.messages[i]!);
      }
      for (const item of imported.slice(prior)) retain(item);
      reflow = imported.length + inserted;
    }
    if (!historyMatches) {
      for (const message of input.messages.slice(input.baseCount + inserted)) append(message);
    }
    // Attachment metadata on already-imported messages can be filled in by a later upload.
    const attachmentUpdates = messages.flatMap((message, i) => {
      const incoming = input.messages[inputIndex(i)];
      if (
        !incoming ||
        !incoming.attachments?.length ||
        sameAttachments(message.attachments, incoming.attachments)
      )
        return [];
      return [{ message, raw: rawMessages[i], incoming, messageId: messageIds[i] }];
    });
    if (attachmentUpdates.length) {
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["user_message", "assistant_message"],
      });
      for (const [i, update] of attachmentUpdates.entries()) {
        if (!update.raw || !update.messageId) return yield* changed();
        const attachments = update.incoming.attachments ?? [];
        events.push({
          id: EventId.make(`nexo-sync:attachment-message:${threadId}:${sequence}:${i}`),
          threadId,
          type: "message.updated",
          occurredAt: now,
          payload: { ...update.raw, attachments, updatedAt: now },
        });
        const item = turnItems.find(
          (candidate) =>
            (candidate.type === "user_message" || candidate.type === "assistant_message") &&
            candidate.messageId === update.messageId,
        );
        if (item?.type === "user_message" || item?.type === "assistant_message") {
          events.push({
            id: EventId.make(`nexo-sync:attachment-item:${threadId}:${sequence}:${i}`),
            threadId,
            type: "turn-item.updated",
            occurredAt: now,
            payload: { ...item, attachments, updatedAt: now },
          });
        }
      }
    }
    // The first run on an imported conversation already consumes its run-less history.
    // A resumed local provider session instead needs the newly arrived suffix once.
    const toProviderThreadId =
      thread.activeProviderThreadId ??
      runs.findLast((run) => run.providerThreadId != null)?.providerThreadId;
    if (items.length > 0 && last && toProviderThreadId) {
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
      payload: { ...thread, title: input.title, updatedAt: now },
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
          id: EventId.make(`nexo-sync:delete:${threadId}:${newSyncId()}`),
          threadId,
          type: "thread.deleted",
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    });
  });

  const replace = Effect.fn("SyncThreads.replace")(function* (
    input: ApplyInput & { readonly threadId: ThreadId },
  ) {
    yield* remove(input.threadId);
    const result = yield* create({
      projectId: input.projectId,
      syncId: input.syncId,
      title: input.title,
      messages: input.messages,
      baseCount: input.baseCount,
      ...(input.handoffId !== undefined ? { handoffId: input.handoffId } : {}),
      ...(input.repair !== undefined ? { repair: input.repair } : {}),
    });
    return result.threadId;
  });

  const list = (projectId: ProjectId) =>
    threads
      .listProjectThreads({ projectId, includeSubagents: false })
      .pipe(Effect.map((entries) => entries.map(({ id }) => id)));
  return { read, apply, remove, replace, list };
});
