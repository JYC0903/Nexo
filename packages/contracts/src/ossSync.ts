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
const projectMode = Schema.Literals(["git", "full"]);
const previewId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const exceededLimit = Schema.Struct({ actual: NonNegativeInt, limit: NonNegativeInt });
export const OssProjectTarget = Schema.Struct({
  previewId: Schema.optionalKey(previewId),
  confirmLargeProject: Schema.optionalKey(Schema.Literal(true)),
  confirmOverwrite: Schema.optionalKey(Schema.Literal(true)),
  confirmCloudDelete: Schema.optionalKey(Schema.Literal(true)),
  projectId: ProjectId,
  cloudId: Schema.optionalKey(syncId),
  mode: Schema.Literals(["auto", "git", "full"]),
  direction: Schema.Literals(["upload", "download"]),
});
export type OssProjectTarget = typeof OssProjectTarget.Type;
export const OssSkippedThread = Schema.Struct({
  threadId: ThreadId,
  title: field,
  reason: Schema.Literals([
    "busy",
    "background",
    "subagent",
    "checkpoint",
    "shared",
    "workflow",
    "handoff",
    "empty",
    "unavailable",
  ]),
});
export type OssSkippedThread = typeof OssSkippedThread.Type;
const skippedThreads = Schema.optionalKey(Schema.Array(OssSkippedThread));
export const OssProjectBinding = Schema.Struct({
  projectId: ProjectId,
  cloudId: syncId,
  title: Schema.String,
  mode: projectMode,
  lastSync: Schema.String,
  lastError: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sourceDevice: Schema.optionalKey(Schema.String),
  git: Schema.optionalKey(Schema.String),
  threads: Schema.optionalKey(NonNegativeInt),
  files: Schema.optionalKey(NonNegativeInt),
  skipped: Schema.optionalKey(NonNegativeInt),
  skippedThreads,
  conflicts: Schema.optionalKey(NonNegativeInt),
});
export type OssProjectBinding = typeof OssProjectBinding.Type;
export const OssProjectProgress = Schema.Struct({
  projectId: ProjectId,
  phase: Schema.Literals(["scan", "threads", "upload", "download", "publish"]),
  current: NonNegativeInt,
  total: NonNegativeInt,
  item: Schema.String,
  recent: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(12))),
  title: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(Schema.Literals(["upload", "download"])),
  action: Schema.optionalKey(Schema.Literals(["preview", "sync"])),
  bytes: Schema.optionalKey(NonNegativeInt),
  transferredBytes: Schema.optionalKey(NonNegativeInt),
  totalBytes: Schema.optionalKey(NonNegativeInt),
  bytesPerSecond: Schema.optionalKey(NonNegativeInt),
});
export type OssProjectProgress = typeof OssProjectProgress.Type;
export const OssSyncTaskResult = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  direction: Schema.Literals(["upload", "download"]),
  result: Schema.Literals(["uploaded", "downloaded", "unchanged", "failed"]),
  reason: Schema.optionalKey(Schema.String),
  skipped: Schema.optionalKey(NonNegativeInt),
  skippedThreads,
  finishedAt: Schema.String,
  continueThreadId: Schema.optionalKey(ThreadId),
});
export type OssSyncTaskResult = typeof OssSyncTaskResult.Type;
export const OssSyncLive = Schema.Struct({
  progress: Schema.NullOr(OssProjectProgress),
  lastResult: Schema.NullOr(OssSyncTaskResult),
  recentResults: Schema.optionalKey(Schema.Array(OssSyncTaskResult)),
});
export type OssSyncLive = typeof OssSyncLive.Type;
export const OssSyncSubscribeInput = Schema.Struct({});
export type OssSyncSubscribeInput = typeof OssSyncSubscribeInput.Type;
export const OssSyncInput = Schema.Union([
  Schema.Struct({ type: Schema.Literal("projectRoots") }),
  Schema.Struct({ type: Schema.Literal("projectList") }),
  Schema.Struct({ type: Schema.Literal("projectProgress") }),
  Schema.Struct({ type: Schema.Literal("projectUnlink"), projectId: ProjectId }),
  Schema.Struct({
    type: Schema.Literals(["projectPreview", "projectSync"]),
    target: OssProjectTarget,
  }),
  Schema.Struct({ type: Schema.Literals(["status", "clear"]) }),
  Schema.Struct({ type: Schema.Literals(["save", "test"]), config: OssSyncConfig }),
]);
export type OssSyncInput = typeof OssSyncInput.Type;
export const OssSyncSnapshot = Schema.Struct({
  projectRoots: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        projectId: ProjectId,
        root: Schema.String,
        sourceRoots: Schema.Array(Schema.String),
      }),
    ),
  ),
  progress: Schema.optionalKey(OssProjectProgress),
  lastResult: Schema.optionalKey(Schema.NullOr(OssSyncTaskResult)),
  continueThreadId: Schema.optionalKey(ThreadId),
  projectBindings: Schema.optionalKey(Schema.Array(OssProjectBinding)),
  cloudProjects: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        cloudId: syncId,
        title: Schema.String,
        mode: projectMode,
        updatedAt: Schema.String,
        hasUpdates: Schema.optionalKey(Schema.Boolean),
        sourceDevice: Schema.optionalKey(Schema.String),
        git: Schema.optionalKey(Schema.String),
        threads: NonNegativeInt,
        files: NonNegativeInt,
      }),
    ),
  ),
  projectPreview: Schema.optionalKey(
    Schema.Struct({
      previewId,
      uploadBytes: Schema.optionalKey(NonNegativeInt),
      overLimit: Schema.optionalKey(
        Schema.Struct({
          files: Schema.optionalKey(exceededLimit),
          bytes: Schema.optionalKey(exceededLimit),
          entries: Schema.optionalKey(exceededLimit),
        }),
      ),
      mode: projectMode,
      threads: NonNegativeInt,
      files: NonNegativeInt,
      bytes: NonNegativeInt,
      memories: NonNegativeInt,
      skipped: NonNegativeInt,
      skippedThreads,
      conflicts: NonNegativeInt,
      pendingFiles: NonNegativeInt,
      gitMismatch: Schema.Boolean,
      conflictFiles: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(32))),
      cloudDeletes: Schema.optionalKey(
        Schema.Struct({
          files: NonNegativeInt,
          bytes: NonNegativeInt,
        }),
      ),
      overwrite: Schema.optionalKey(
        Schema.Struct({
          threads: NonNegativeInt,
          // With this guarantee, "replace" only updates attachment references on existing messages.
          preservesLocalThreads: Schema.optionalKey(Schema.Literal(true)),
          threadChanges: Schema.Array(
            Schema.Struct({
              title: Schema.String,
              action: Schema.Literals(["replace", "remove", "rename"]),
              messages: NonNegativeInt,
            }),
          ).check(Schema.isMaxLength(12)),
          files: NonNegativeInt,
          // Deletions are included in files and appear first in the bounded path preview.
          deletedFiles: Schema.optionalKey(NonNegativeInt),
          filePaths: Schema.Array(Schema.String).check(Schema.isMaxLength(12)),
          memories: NonNegativeInt,
        }),
      ),
    }),
  ),
  config: Schema.NullOr(Schema.Struct(location)),
  result: Schema.Literals(["ok", "uploaded", "downloaded", "unchanged"]),
});
export type OssSyncSnapshot = typeof OssSyncSnapshot.Type;
export class OssSyncError extends Schema.TaggedError<OssSyncError>()("OssSyncError", {
  reason: Schema.Literals([
    "config",
    "endpoint",
    "permission",
    "notFound",
    "conflict",
    "localChanges",
    "overwrite",
    "cloudDelete",
    "remoteChanges",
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
