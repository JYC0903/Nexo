import * as Schema from "effect/Schema";
import { NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";

const field = Schema.String.check(Schema.isMaxLength(512));
const location = { region: field, bucket: field, prefix: field, endpoint: field };
export const OssSyncConfig = Schema.Struct({
  ...location,
  accessKeyId: field,
  accessKeySecret: field,
  recoveryKey: field,
});
export type OssSyncConfig = typeof OssSyncConfig.Type;

const syncId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/));
const options = {
  projectId: ProjectId,
  memory: Schema.Boolean,
  directories: Schema.Array(field).check(Schema.isMaxLength(16)),
  auto: Schema.Boolean,
};
export const OssSyncTarget = Schema.Struct({
  ...options,
  syncId: Schema.optionalKey(syncId),
  threadId: Schema.optionalKey(ThreadId),
});
export type OssSyncTarget = typeof OssSyncTarget.Type;
export const OssSyncInput = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["status", "clear", "list"]) }),
  Schema.Struct({ type: Schema.Literals(["save", "test"]), config: OssSyncConfig }),
  Schema.Struct({ type: Schema.Literals(["preview", "sync"]), target: OssSyncTarget }),
  Schema.Struct({ type: Schema.Literal("unlink"), syncId }),
]);
export type OssSyncInput = typeof OssSyncInput.Type;
export const OssSyncBinding = Schema.Struct({
  ...options,
  threadId: ThreadId,
  syncId,
  lastSync: Schema.String,
  lastError: Schema.NullOr(Schema.String),
});
export type OssSyncBinding = typeof OssSyncBinding.Type;
const counts = { messages: NonNegativeInt, files: NonNegativeInt };
export const OssSyncSnapshot = Schema.Struct({
  config: Schema.NullOr(Schema.Struct(location)),
  bindings: Schema.Array(OssSyncBinding),
  cloud: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        syncId,
        title: Schema.String,
        updatedAt: Schema.String,
        ...counts,
      }),
    ),
  ),
  preview: Schema.NullOr(
    Schema.Struct({
      ...counts,
      memories: NonNegativeInt,
      bytes: NonNegativeInt,
      gitMismatch: Schema.Boolean,
    }),
  ),
  result: Schema.Literals(["ok", "uploaded", "downloaded", "unchanged", "branched"]),
});
export type OssSyncSnapshot = typeof OssSyncSnapshot.Type;
export class OssSyncError extends Schema.TaggedError<OssSyncError>()("OssSyncError", {
  reason: Schema.Literals([
    "config",
    "endpoint",
    "permission",
    "notFound",
    "conflict",
    "size",
    "timeout",
    "network",
    "response",
    "key",
    "sensitive",
    "busy",
    "storage",
    "invalid",
  ]),
}) {}
