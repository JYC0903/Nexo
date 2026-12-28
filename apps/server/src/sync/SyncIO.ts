import { OssSyncError, type OssSyncConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isSensitiveMemory } from "../memory/memoryText.ts";
import { OssStoreError } from "./OssStore.ts";

export function syncLabel(value: string, config: OssSyncConfig) {
  const sensitive =
    [config.accessKeyId, config.accessKeySecret, config.recoveryKey].some(
      (secret) => secret && value.includes(secret),
    ) || isSensitiveMemory(value);
  return sensitive ? "" : value.slice(0, 512);
}

export const fail = (reason: OssSyncError["reason"]) => new OssSyncError({ reason });
const isSyncError = Schema.is(OssSyncError);
const isStoreError = Schema.is(OssStoreError);
export const failure = (error: unknown) =>
  isSyncError(error) ? error : isStoreError(error) ? fail(error.code) : fail("storage");
export const io = <T>(task: () => Promise<T>) =>
  Effect.tryPromise({
    try: task,
    catch: (error) => (isStoreError(error) ? error : failure(error)),
  }).pipe(
    Effect.tapError((error) =>
      error._tag === "OssStoreError" && error.operation
        ? Effect.annotateCurrentSpan({
            "oss.operation": error.operation,
            "oss.error": error.code,
            ...(error.status !== undefined && { "oss.status": error.status }),
            ...(error.transport && { "oss.transport": error.transport }),
            ...(error.verification && { "oss.verification": error.verification }),
          })
        : Effect.void,
    ),
    Effect.mapError(failure),
  );
