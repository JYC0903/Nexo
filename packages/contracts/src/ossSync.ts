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
const projectMode = Schema.Literals(["git", "full"]);
const previewId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const OssProjectTarget = Schema.Struct({
  previewId: Schema.optionalKey(previewId),
  projectId: ProjectId,
  cloudId: Schema.optionalKey(syncId),
  mode: Schema.Literals(["auto", "git", "full"]),
});
export type OssProjectTarget = typeof OssProjectTarget.Type;
export const OssProjectBinding = Schema.Struct({
  projectId: ProjectId,
  cloudId: syncId,
  title: Schema.String,
  mode: projectMode,
  lastSync: Schema.String,
});
export type OssProjectBinding = typeof OssProjectBinding.Type;
export const OssSyncInput = Schema.Union([
  Schema.Struct({ type: Schema.Literal("projectList") }),
  Schema.Struct({ type: Schema.Literal("projectUnlink"), projectId: ProjectId }),
  Schema.Struct({
    type: Schema.Literals(["projectPreview", "projectSync"]),
    target: OssProjectTarget,
  }),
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
  projectBindings: Schema.optionalKey(Schema.Array(OssProjectBinding)),
  cloudProjects: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        cloudId: syncId,
        title: Schema.String,
        mode: projectMode,
        updatedAt: Schema.String,
        threads: NonNegativeInt,
        files: NonNegativeInt,
      }),
    ),
  ),
  projectPreview: Schema.optionalKey(
    Schema.Struct({
      previewId,
      mode: projectMode,
      threads: NonNegativeInt,
      files: NonNegativeInt,
      bytes: NonNegativeInt,
      memories: NonNegativeInt,
      skipped: NonNegativeInt,
      conflicts: NonNegativeInt,
    }),
  ),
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
