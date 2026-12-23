import {
  NonNegativeInt,
  OssSyncConfig,
  OssSyncError,
  OssProjectBinding,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";

const STATE_VERSION = 1;
const legacySlot = "nexo-oss-sync-v1";
const credentialsSlot = "nexo-oss-sync-credentials";

export const projectLink = Schema.Struct({
  ...OssProjectBinding.fields,
  root: Schema.String,
  sourceRoots: Schema.optionalKey(Schema.Array(Schema.String)),
  revision: Schema.String,
  links: Schema.Record(Schema.String, Schema.String),
  conversations: Schema.Record(
    Schema.String,
    Schema.Struct({
      threadId: ThreadId,
      messages: NonNegativeInt,
      links: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      memoryRevision: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type ProjectLink = typeof projectLink.Type;

export const legacyBinding = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  syncId: Schema.String,
  memory: Schema.Boolean,
  directories: Schema.Array(Schema.String),
  auto: Schema.Boolean,
  path: Schema.String,
  root: Schema.String,
  links: Schema.Record(Schema.String, Schema.String),
  lastSync: Schema.String,
  lastError: Schema.NullOr(Schema.String),
});
export type LegacyBinding = typeof legacyBinding.Type;

export type SyncState = {
  config: OssSyncConfig;
  projects: ProjectLink[];
  bindings: LegacyBinding[];
};

const location = Schema.Struct({
  region: Schema.String,
  bucket: Schema.String,
  prefix: Schema.String,
  endpoint: Schema.String,
});
const credentials = Schema.Struct({
  accessKeyId: Schema.String,
  accessKeySecret: Schema.String,
  recoveryKey: Schema.String,
});
const legacyState = Schema.Struct({
  config: OssSyncConfig,
  projects: Schema.optionalKey(Schema.Array(projectLink)),
  bindings: Schema.Array(legacyBinding),
});
const encodeLocation = Schema.encodeSync(Schema.fromJsonString(location));
const encodeProjects = Schema.encodeSync(Schema.fromJsonString(Schema.Array(projectLink)));
const encodeBindings = Schema.encodeSync(Schema.fromJsonString(Schema.Array(legacyBinding)));
const encodeCredentials = Schema.encodeSync(Schema.fromJsonString(credentials));
const decodeLocation = Schema.decodeUnknownOption(Schema.fromJsonString(location));
const decodeProjects = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(projectLink)));
const decodeBindings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(legacyBinding)),
);
const decodeCredentials = Schema.decodeUnknownOption(Schema.fromJsonString(credentials));
const decodeLegacyState = Schema.decodeUnknownOption(Schema.fromJsonString(legacyState));
const isSyncError = Schema.is(OssSyncError);
const encode = (value: string) => new TextEncoder().encode(value);
const storage = () => new OssSyncError({ reason: "storage" });
const mapError = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.mapError((error) => (isSyncError(error) ? error : storage())));

type Secrets = Pick<ServerSecretStore["Service"], "get" | "set" | "remove">;

// Reading chat links must not load storage credentials or migrate legacy settings.
export const readProjectRoots = Effect.fn("SyncStore.readProjectRoots")(function* (
  sql: SqlClient.SqlClient,
) {
  const [row] = yield* mapError(sql<{ readonly projects_json: string }>`
    SELECT projects_json FROM nexo_sync_state WHERE id = 1 AND version = ${STATE_VERSION}
  `);
  if (!row) return [];
  const projects = decodeProjects(row.projects_json);
  if (Option.isNone(projects)) return yield* storage();
  return projects.value.flatMap(({ projectId, root, sourceRoots }) =>
    sourceRoots?.length ? [{ projectId, root, sourceRoots }] : [],
  );
});

export const loadState = Effect.fn("SyncStore.load")(function* (
  sql: SqlClient.SqlClient,
  secrets: Secrets,
): Effect.fn.Return<SyncState | undefined, OssSyncError> {
  return yield* mapError(
    Effect.gen(function* () {
      const rows = yield* sql<{
        readonly version: number;
        readonly location_json: string;
        readonly projects_json: string;
        readonly bindings_json: string;
      }>`
        SELECT version, location_json, projects_json, bindings_json
        FROM nexo_sync_state WHERE id = 1
      `;
      const savedCredentials = yield* secrets.get(credentialsSlot);
      if (rows[0]) {
        const row = rows[0];
        if (row.version !== STATE_VERSION) return yield* storage();
        const loc = decodeLocation(row.location_json);
        const projects = decodeProjects(row.projects_json);
        const bindings = decodeBindings(row.bindings_json);
        if (Option.isNone(loc) || Option.isNone(projects) || Option.isNone(bindings))
          return yield* storage();
        const cred = Option.isSome(savedCredentials)
          ? decodeCredentials(new TextDecoder().decode(savedCredentials.value))
          : Option.none();
        if (Option.isSome(savedCredentials) && Option.isNone(cred)) return yield* storage();
        return {
          config: {
            ...loc.value,
            ...(Option.isSome(cred)
              ? cred.value
              : { accessKeyId: "", accessKeySecret: "", recoveryKey: "" }),
          },
          projects: [...projects.value],
          bindings: [...bindings.value],
        };
      }
      const legacy = yield* secrets.get(legacySlot);
      if (Option.isNone(legacy)) return undefined;
      const decoded = decodeLegacyState(new TextDecoder().decode(legacy.value));
      if (Option.isNone(decoded)) return yield* storage();
      const state: SyncState = {
        config: decoded.value.config,
        projects: [...(decoded.value.projects ?? [])],
        bindings: [...decoded.value.bindings],
      };
      yield* saveState(sql, secrets, state);
      yield* secrets.remove(legacySlot);
      return state;
    }),
  );
});

export const saveState = Effect.fn("SyncStore.save")(function* (
  sql: SqlClient.SqlClient,
  secrets: Secrets,
  state: SyncState,
): Effect.fn.Return<void, OssSyncError> {
  yield* mapError(
    Effect.gen(function* () {
      const { region, bucket, prefix, endpoint, accessKeyId, accessKeySecret, recoveryKey } =
        state.config;
      yield* secrets.set(
        credentialsSlot,
        encode(encodeCredentials({ accessKeyId, accessKeySecret, recoveryKey })),
      );
      const loc = encodeLocation({ region, bucket, prefix, endpoint });
      const projects = encodeProjects(state.projects);
      const bindings = encodeBindings(state.bindings);
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO nexo_sync_state (id, version, location_json, projects_json, bindings_json, updated_at)
        VALUES (1, ${STATE_VERSION}, ${loc}, ${projects}, ${bindings}, ${now})
        ON CONFLICT (id) DO UPDATE SET
          version = excluded.version,
          location_json = excluded.location_json,
          projects_json = excluded.projects_json,
          bindings_json = excluded.bindings_json,
          updated_at = excluded.updated_at
      `;
    }),
  );
});

export const clearState = Effect.fn("SyncStore.clear")(function* (
  sql: SqlClient.SqlClient,
  secrets: Secrets,
): Effect.fn.Return<void, OssSyncError> {
  yield* mapError(
    Effect.gen(function* () {
      yield* sql`DELETE FROM nexo_sync_state WHERE id = 1`;
      yield* secrets.remove(credentialsSlot);
      yield* secrets.remove(legacySlot);
    }),
  );
});
