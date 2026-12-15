import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE nexo_memory_settings (
      project_id TEXT PRIMARY KEY NOT NULL,
      capture INTEGER NOT NULL DEFAULT 0 CHECK (capture IN (0, 1)),
      recall INTEGER NOT NULL DEFAULT 0 CHECK (recall IN (0, 1))
    )
  `;
  // Project/thread projections can be rebuilt. Never cascade a rebuild into user-owned records.
  yield* sql`
    CREATE TABLE nexo_memories (
      id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(16)))),
      project_id TEXT,
      thread_id TEXT,
      text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 1200),
      status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'expired')),
      pinned INTEGER NOT NULL CHECK (pinned IN (0, 1)),
      revision INTEGER NOT NULL DEFAULT 1,
      source_thread_id TEXT,
      source_message_id TEXT,
      conflict_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (thread_id IS NULL OR project_id IS NOT NULL),
      CHECK ((source_thread_id IS NULL) = (source_message_id IS NULL)),
      CHECK (source_thread_id IS NULL OR (project_id IS NOT NULL AND thread_id IS NULL)),
      CHECK (status <> 'pending' OR source_message_id IS NOT NULL),
      CHECK (status = 'pending' OR conflict_id IS NULL)
    )
  `;
  yield* sql`CREATE INDEX nexo_memory_scope ON nexo_memories (project_id, thread_id, status)`;
  // Preserve replay protection after a dismissal or deletion without retaining the memory text.
  yield* sql`
    CREATE TABLE nexo_memory_receipts (
      id INTEGER PRIMARY KEY,
      project_id TEXT NOT NULL,
      digest BLOB NOT NULL,
      UNIQUE (project_id, digest)
    )
  `;
  yield* sql`
    CREATE INDEX nexo_memory_receipt_order ON nexo_memory_receipts(project_id, id DESC)
  `;
});
