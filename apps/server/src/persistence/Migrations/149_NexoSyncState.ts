import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE nexo_sync_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      location_json TEXT NOT NULL,
      projects_json TEXT NOT NULL,
      bindings_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});
