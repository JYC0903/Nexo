import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const MemoryScope = Schema.Literals(["global", "project", "thread"]);
export type MemoryScope = typeof MemoryScope.Type;

const MemoryText = TrimmedNonEmptyString.check(Schema.isMaxLength(1200));
const MemoryTarget = {
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  revision: NonNegativeInt,
};
const Content = { text: MemoryText, pinned: Schema.Boolean };

export const MemoryItem = Schema.Struct({
  ...MemoryTarget,
  ...Content,
  scope: MemoryScope,
  status: Schema.Literals(["pending", "active", "expired"]),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  sourceThreadId: Schema.NullOr(Schema.String),
  sourceMessageId: Schema.NullOr(Schema.String),
  conflictId: Schema.NullOr(Schema.String),
});
export type MemoryItem = typeof MemoryItem.Type;

// Clients never choose a native session, a candidate's source or its conflict target.
export const MemoryAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("list") }),
  Schema.Struct({
    type: Schema.Literal("settings"),
    capture: Schema.Boolean,
    recall: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("create"), scope: MemoryScope, ...Content }),
  Schema.Struct({ type: Schema.Literal("edit"), ...MemoryTarget, ...Content }),
  Schema.Struct({
    type: Schema.Literal("approve"),
    ...MemoryTarget,
    ...Content,
    replace: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literals(["expire", "delete"]), ...MemoryTarget }),
  Schema.Struct({
    type: Schema.Literal("preview"),
    query: Schema.String.check(Schema.isMaxLength(2000)),
  }),
]);
export type MemoryAction = typeof MemoryAction.Type;

export const MemoryInput = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.optionalKey(ThreadId),
  action: MemoryAction,
});
export type MemoryInput = typeof MemoryInput.Type;

export const MemorySnapshot = Schema.Struct({
  items: Schema.Array(MemoryItem),
  capture: Schema.Boolean,
  recall: Schema.Boolean,
  preview: Schema.Array(Schema.String),
  truncated: Schema.Boolean,
});
export type MemorySnapshot = typeof MemorySnapshot.Type;

export class MemoryError extends Schema.TaggedError<MemoryError>()("MemoryError", {
  reason: Schema.Literals(["invalid", "conflict", "storage", "sensitive", "missing", "limit"]),
}) {
  override get message(): string {
    return `Memory operation failed: ${this.reason}.`;
  }
}
