import { OssSyncError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OssStoreError } from "./OssStore.ts";

export const fail = (reason: OssSyncError["reason"]) => new OssSyncError({ reason });
const isSyncError = Schema.is(OssSyncError);
const isStoreError = Schema.is(OssStoreError);
export const failure = (error: unknown) =>
  isSyncError(error) ? error : isStoreError(error) ? fail(error.code) : fail("storage");
export const io = <T>(task: () => Promise<T>) => Effect.tryPromise({ try: task, catch: failure });
