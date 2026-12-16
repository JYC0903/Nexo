import {
  CodexWriterPreflightError,
  isDelegatedAppThread,
  isListedThreadLineage,
  type CodexWriterPreflightInput,
  type CodexWriterPreflightResult,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionRecords } from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

export class CodexWriterPreflight extends Context.Service<
  CodexWriterPreflight,
  {
    readonly check: (
      input: CodexWriterPreflightInput,
    ) => Effect.Effect<CodexWriterPreflightResult, CodexWriterPreflightError>;
  }
>()("t3/provider/CodexWriterPreflight") {}

interface Lookup {
  readonly getRecords: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionRecords<"providerThreads">, Orchestrator.OrchestratorV2Error>;
  readonly getInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<
    Pick<ProviderInstance, "driverKind" | "enabled" | "continuationIdentity"> | undefined
  >;
}

const unknown = { status: "unknown" } as const;
const available = { status: "available" } as const;
const busy = { status: "busy" } as const;
const homePrefix = "codex:home:";
const nativeUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function complete(result: ProcessRunner.ProcessRunOutput) {
  return (
    !result.timedOut &&
    !result.stdoutTruncated &&
    !result.stderrTruncated &&
    !result.stdoutInvalidUtf8 &&
    !result.stderrInvalidUtf8 &&
    result.stderr === ""
  );
}

// macOS lsof does not report flock as a lock type. Only treat a live Codex
// process with the specific lock open for writing as a potential owner. On
// Linux also require a reported write lock. Neither path takes or breaks a lock.
function writer(stdout: string, platform: NodeJS.Platform) {
  const owners = [];
  for (const record of stdout.split(/(?=^p\d+$)/mu)) {
    const pid = /^p(\d+)$/mu.exec(record)?.[1];
    const parent = /^R(\d+)$/mu.exec(record)?.[1];
    if (!pid || !parent || !/^ccodex$/mu.test(record)) continue;
    const files = record.split(/^f\d+$/mu).slice(1);
    if (
      files.some(
        (file) =>
          /^a[uw]$/mu.test(file) &&
          (/^l[wW]$/mu.test(file) || (platform === "darwin" && /^l *$/mu.test(file))),
      )
    ) {
      owners.push({ pid: Number(pid), parent: Number(parent) });
    }
  }
  return owners.length === 1 ? owners[0] : undefined;
}

// Walk numeric parent IDs only; never collect command lines or environments.
// A vanished owner, reparenting during the probe or an incomplete tree is not
// enough evidence to interrupt a send.
function classify(owner: { pid: number; parent: number }, stdout: string) {
  const parents = new Map<number, number>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line);
    if (match) parents.set(Number(match[1]), Number(match[2]));
  }
  if (parents.get(owner.pid) !== owner.parent) return unknown;
  const seen = new Set<number>();
  let pid: number | undefined = owner.pid;
  while (pid !== undefined && !seen.has(pid)) {
    if (pid === process.pid) return available;
    if (pid === 1) return busy;
    seen.add(pid);
    pid = parents.get(pid);
  }
  return unknown;
}

export const make = Effect.fn("CodexWriterPreflight.make")(function* (lookup: Lookup) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const runner = yield* ProcessRunner.ProcessRunner;

  const probe = Effect.fn("CodexWriterPreflight.probe")(function* (home: string, nativeId: string) {
    const directory = path.join(home, "thread-writer-locks");
    if ((yield* fs.lstat(directory)).type !== "Directory") return unknown;
    const file = path.join(directory, `${nativeId}.lock`);
    const info = yield* fs.lstat(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (info === null) return available;
    if (info.type !== "File") return unknown;

    const lsof = (command: string) =>
      runner.run({
        command,
        args: ["-nP", "-FpcfRal", "--", file],
        timeout: "650 millis",
        maxOutputBytes: 8192,
      });
    const open = yield* platform === "darwin"
      ? lsof("/usr/sbin/lsof")
      : lsof("/usr/bin/lsof").pipe(
          Effect.catchTags({ ProcessSpawnError: () => lsof("/usr/sbin/lsof") }),
        );
    if (!complete(open)) return unknown;
    // Codex leaves the file behind. lsof exits 1 with no output when no FD matches.
    if (open.code === 1 && open.stdout === "") return available;
    if (open.code !== 0) return unknown;
    const owner = writer(open.stdout, platform);
    if (!owner) return unknown;
    const tree = yield* runner.run({
      command: "/bin/ps",
      args: ["-axo", "pid=,ppid="],
      timeout: "300 millis",
      maxOutputBytes: 262144,
    });
    return complete(tree) && tree.code === 0 ? classify(owner, tree.stdout) : unknown;
  });

  const check = Effect.fn("CodexWriterPreflight.check")(function* ({
    threadId,
  }: CodexWriterPreflightInput) {
    if (platform !== "darwin" && platform !== "linux") return unknown;
    const { thread, providerThreads } = yield* lookup.getRecords(threadId).pipe(
      Effect.tapError((cause) => Effect.logDebug("Codex writer lookup failed", cause._tag)),
      Effect.mapError(() => new CodexWriterPreflightError()),
    );
    if (
      thread.id !== threadId ||
      thread.guestShare != null ||
      thread.workflowRun != null ||
      !isListedThreadLineage(thread.lineage) ||
      isDelegatedAppThread(thread) ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.linkOrigin != null
    )
      return unknown;
    const active = providerThreads.find(
      (provider) => provider.id === thread.activeProviderThreadId,
    );
    if (
      !active ||
      active.appThreadId !== threadId ||
      active.ownerNodeId !== null ||
      active.driver !== "codex" ||
      active.providerInstanceId !== thread.providerInstanceId ||
      active.providerInstanceId !== thread.modelSelection.instanceId ||
      active.nativeThreadRef?.driver !== "codex" ||
      active.nativeThreadRef.strength !== "strong"
    )
      return unknown;
    const nativeId = active.nativeThreadRef.nativeId;
    if (!nativeId || nativeId.length !== 36 || !nativeUuid.test(nativeId)) return unknown;
    const instance = yield* lookup.getInstance(active.providerInstanceId);
    if (!instance?.enabled || instance.driverKind !== "codex") return unknown;
    // CodexHomeLayout uses the shared home for direct and auth-overlay instances.
    const key = instance.continuationIdentity.continuationKey;
    if (!key.startsWith(homePrefix)) return unknown;
    const home = key.slice(homePrefix.length);
    if (!path.isAbsolute(home)) return unknown;
    return yield* probe(home, nativeId.toLowerCase()).pipe(Effect.orElseSucceed(() => unknown));
  });
  return CodexWriterPreflight.of({ check });
});

export const layer = Layer.effect(
  CodexWriterPreflight,
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    return yield* make({
      // Read the projection directly: ThreadManagement may lazily import history.
      getRecords: (threadId) => orchestrator.getThreadRecords(threadId, ["providerThreads"]),
      getInstance: instances.getInstance,
    });
  }),
).pipe(Layer.provide(ProcessRunner.layer));
