import {
  MemoryError,
  type MemoryInput,
  MemoryItem,
  type MemorySnapshot,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { findMemoryConflict, isSensitiveMemory } from "./memoryText.ts";

type Selection = Pick<MemoryInput, "projectId" | "threadId">;
type Preferences = Pick<MemorySnapshot, "capture" | "recall">;
interface Capture {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly messageId: string;
  readonly candidates: readonly string[];
}

// The manager and ranking function both see complete scopes; no old pinned item falls off a page.
const PER_SCOPE = 64;
const PENDING = 16;
const RECEIPTS = 4096;
const isMemoryError = Schema.is(MemoryError);
const encodeReceipt = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...MemoryItem.fields, pinned: Schema.BooleanFromBit })),
);
const normalize = (text: string) =>
  text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

function textProblem(text: string, source: "local" | "projectSync" = "local") {
  if (!text || text.length > 1200) return "invalid";
  if (source === "local" && isSensitiveMemory(text)) return "sensitive";
  return undefined;
}

function memoryError(error: unknown) {
  return isMemoryError(error) ? error : new MemoryError({ reason: "storage" });
}

const settings = Effect.fn("MemoryStore.settings")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  const [row] = yield* sql<{ capture: number; recall: number }>`
    SELECT capture, recall FROM nexo_memory_settings WHERE project_id = ${projectId}
  `;
  return { capture: row?.capture === 1, recall: row?.recall === 1 };
});

const visible = Effect.fn("MemoryStore.visible")(function* (
  sql: SqlClient.SqlClient,
  { projectId, threadId }: Selection,
  mode: "manage" | "active" | "candidates" = "manage",
) {
  const rows = yield* sql`
    SELECT id, text, pinned, revision, status,
      CASE WHEN project_id IS NULL THEN 'global' WHEN thread_id IS NULL THEN 'project' ELSE 'thread' END AS scope,
      created_at AS "createdAt", updated_at AS "updatedAt",
      source_thread_id AS "sourceThreadId", source_message_id AS "sourceMessageId", conflict_id AS "conflictId"
    FROM nexo_memories
    WHERE ${
      mode === "candidates"
        ? sql`project_id = ${projectId} AND thread_id IS NULL`
        : sql`(project_id IS NULL
      OR (project_id = ${projectId} AND thread_id IS NULL)
      OR (project_id = ${projectId} AND thread_id = ${threadId ?? null}))`
    }
    ${mode === "active" ? sql`AND status = 'active'` : sql``}
    ORDER BY updated_at DESC, id
    LIMIT ${PER_SCOPE * 3 + 1}
  `;
  if (rows.length > PER_SCOPE * 3) return yield* new MemoryError({ reason: "storage" });
  return yield* decodeRows(rows);
});

function suggestionCapacity(items: readonly MemoryItem[]) {
  const project = items.filter((item) => item.scope === "project");
  const pending = project.filter((item) => item.status === "pending");
  return Math.min(PER_SCOPE - project.length, PENDING - pending.length);
}

function snapshot(preferences: Preferences, items: readonly MemoryItem[]): MemorySnapshot {
  return {
    ...preferences,
    items,
    preview: [],
    truncated: preferences.capture && suggestionCapacity(items) <= 0,
  };
}

const expire = Effect.fn("MemoryStore.expire")(function* (
  sql: SqlClient.SqlClient,
  id: string,
  now: string,
) {
  yield* sql`
    UPDATE nexo_memories SET status = 'expired', pinned = 0, revision = revision + 1, updated_at = ${now}
    WHERE id = ${id}
  `;
});

// Bump a proposal's revision when its target changes, even on an in-place edit. An approval
// issued from an older screen must never retire content the reviewer hasn't seen.
const refreshConflicts = Effect.fn("MemoryStore.refreshConflicts")(function* (
  sql: SqlClient.SqlClient,
  items: readonly MemoryItem[],
  now: string,
  editedId: string | undefined,
) {
  const active = items.filter((item) => item.scope === "project" && item.status === "active");
  const result: MemoryItem[] = [];
  for (const item of items) {
    if (item.status === "pending") {
      const target = findMemoryConflict(item.text, active)?.id ?? null;
      if (target !== item.conflictId || target === editedId) {
        yield* sql`
          UPDATE nexo_memories SET conflict_id = ${target}, revision = revision + 1, updated_at = ${now}
          WHERE id = ${item.id}
        `;
        result.push({ ...item, conflictId: target, revision: item.revision + 1, updatedAt: now });
        continue;
      }
    }
    result.push(item);
  }
  return result;
});

const manage = Effect.fn("MemoryStore.manage")(function* (
  sql: SqlClient.SqlClient,
  input: MemoryInput,
  source: "local" | "projectSync",
) {
  const { projectId, threadId, action } = input;
  if (action.type === "settings") {
    yield* sql`
      INSERT INTO nexo_memory_settings (project_id, capture, recall)
      VALUES (${projectId}, ${Number(action.capture)}, ${Number(action.recall)})
      ON CONFLICT(project_id) DO UPDATE SET capture = excluded.capture, recall = excluded.recall
    `;
  }
  const preferences = yield* settings(sql, projectId);
  const items = yield* visible(sql, input);
  if (action.type === "list" || action.type === "preview" || action.type === "settings") {
    return snapshot(preferences, items);
  }
  const existing = "id" in action ? items.find((item) => item.id === action.id) : undefined;
  const scope = action.type === "create" ? action.scope : existing?.scope;
  if (!scope) return yield* new MemoryError({ reason: "missing" });
  if ("id" in action && existing?.revision !== action.revision) {
    return yield* new MemoryError({ reason: "conflict" });
  }
  const now = DateTime.formatIso(yield* DateTime.now);
  if (action.type === "delete") {
    yield* sql`DELETE FROM nexo_memories WHERE id = ${action.id}`;
  } else if (action.type === "expire") {
    if (existing?.status !== "active") return yield* new MemoryError({ reason: "invalid" });
    yield* expire(sql, action.id, now);
  } else if ("text" in action) {
    const text = action.text.trim();
    // Only previously confirmed project/thread notes can be restored by sync.
    const imported = source === "projectSync" && scope !== "global" && action.type !== "approve";
    const reason = textProblem(text, imported ? "projectSync" : "local");
    if (reason) return yield* new MemoryError({ reason });
    if (scope === "thread" && !threadId) return yield* new MemoryError({ reason: "invalid" });
    const normalized = normalize(text);
    const sameScope = items.filter((item) => item.scope === scope);
    if (
      sameScope.some(
        (item) =>
          item.id !== existing?.id &&
          item.status !== "expired" &&
          normalize(item.text) === normalized,
      )
    ) {
      return yield* new MemoryError({ reason: "conflict" });
    }
    if (action.type === "create") {
      if (sameScope.length >= PER_SCOPE) return yield* new MemoryError({ reason: "limit" });
      yield* sql`
        INSERT INTO nexo_memories (project_id, thread_id, text, status, pinned, created_at, updated_at)
        VALUES (${scope === "global" ? null : projectId}, ${scope === "thread" ? (threadId ?? null) : null},
                ${text}, 'active', ${Number(action.pinned)}, ${now}, ${now})
      `;
    } else {
      if (action.type === "approve") {
        if (existing?.status !== "pending") return yield* new MemoryError({ reason: "invalid" });
        const target = findMemoryConflict(
          text,
          sameScope.filter((item) => item.status === "active"),
        );
        if (target) {
          if (!action.replace || existing.conflictId !== target.id) {
            return yield* new MemoryError({ reason: "conflict" });
          }
          yield* expire(sql, target.id, now);
        }
      } else if (existing?.status !== "active") {
        return yield* new MemoryError({ reason: "invalid" });
      }
      yield* sql`
        UPDATE nexo_memories SET text = ${text}, pinned = ${Number(action.pinned)}, status = 'active',
          revision = revision + 1, conflict_id = NULL, updated_at = ${now}
        WHERE id = ${action.id}
      `;
    }
  }
  const updated = yield* visible(sql, input);
  const projectChanged =
    scope === "project" &&
    (action.type === "create" || action.type === "approve" || existing?.status === "active");
  return snapshot(
    preferences,
    projectChanged ? yield* refreshConflicts(sql, updated, now, existing?.id) : updated,
  );
});

export const manageMemory = Effect.fn("MemoryStore.manageMemory")(function (
  sql: SqlClient.SqlClient,
  input: MemoryInput,
  source: "local" | "projectSync" = "local",
) {
  const tx = sql.withTransaction(manage(sql, input, source));
  return (
    input.action.type === "list" || input.action.type === "preview"
      ? NodeSqliteClient.readOnly(tx)
      : tx
  ).pipe(Effect.mapError(memoryError));
});

const capture = Effect.fn("MemoryStore.capture")(function* (
  sql: SqlClient.SqlClient,
  input: Capture,
) {
  const { projectId, threadId, messageId } = input;
  if (!(yield* settings(sql, projectId)).capture) return "disabled" as const;
  const items = yield* visible(sql, input, "candidates");
  let capacity = suggestionCapacity(items);
  if (capacity <= 0) return "full" as const;
  const known = new Set(items.map((item) => normalize(item.text)));
  const active = items.filter((item) => item.status === "active");
  const now = DateTime.formatIso(yield* DateTime.now);
  for (const candidate of input.candidates.slice(0, 8)) {
    if (capacity <= 0) break;
    const text = candidate.trim();
    if (textProblem(text)) continue;
    const key = normalize(text);
    const replay = new TextEncoder().encode(
      yield* encodeReceipt([projectId, threadId, messageId, key]),
    );
    const digest = yield* Effect.tryPromise({
      try: () => crypto.subtle.digest("SHA-256", replay),
      catch: memoryError,
    });
    const inserted = yield* sql`
      INSERT INTO nexo_memory_receipts (project_id, digest) VALUES (${projectId}, ${new Uint8Array(digest)})
      ON CONFLICT DO NOTHING RETURNING 1
    `;
    if (!inserted.length || known.has(key)) continue;
    const conflict = findMemoryConflict(text, active);
    yield* sql`
      INSERT INTO nexo_memories (project_id, text, pinned, status, created_at, updated_at,
        source_thread_id, source_message_id, conflict_id)
      VALUES (${projectId}, ${text}, 0, 'pending', ${now}, ${now}, ${threadId}, ${messageId}, ${conflict?.id ?? null})
    `;
    known.add(key);
    capacity--;
  }
  yield* sql`
    DELETE FROM nexo_memory_receipts WHERE project_id = ${projectId} AND id <= (
      SELECT id FROM nexo_memory_receipts WHERE project_id = ${projectId}
      ORDER BY id DESC LIMIT 1 OFFSET ${RECEIPTS}
    )
  `;
  return "submitted" as const;
});

export const submitMemorySuggestion = Effect.fn("MemoryStore.submitMemorySuggestion")(function (
  sql: SqlClient.SqlClient,
  input: Capture,
) {
  return sql.withTransaction(capture(sql, input)).pipe(Effect.mapError(memoryError));
});

// Common turn-start path is one indexed preferences read; disabled projects load no private data.
export const captureMemory = Effect.fn("MemoryStore.captureMemory")(function* (
  sql: SqlClient.SqlClient,
  input: Capture,
) {
  const preferences = yield* settings(sql, input.projectId).pipe(NodeSqliteClient.readOnly);
  if (!preferences.capture && !preferences.recall) return snapshot(preferences, []);
  if (preferences.capture && input.candidates.length > 0) {
    yield* submitMemorySuggestion(sql, input);
  }
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const current = yield* settings(sql, input.projectId);
        const items = current.recall ? yield* visible(sql, input, "active") : [];
        const [counts] = current.capture
          ? yield* sql<{ total: number; pending: number }>`
          SELECT count(*) AS total, count(*) FILTER (WHERE status = 'pending') AS pending
          FROM nexo_memories WHERE project_id = ${input.projectId} AND thread_id IS NULL
        `
          : [];
        const truncated =
          counts !== undefined && (counts.total >= PER_SCOPE || counts.pending >= PENDING);
        return { ...current, items, preview: [], truncated } satisfies MemorySnapshot;
      }),
    )
    .pipe(NodeSqliteClient.readOnly);
}, Effect.mapError(memoryError));
