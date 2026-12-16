import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  GuestShareId,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  makeProviderThread,
  makeThread,
  TEST_PROVIDER_DRIVER,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as CodexWriterPreflight from "./CodexWriterPreflight.ts";

const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const threadId = ThreadId.make("thread:private");
const providerThreadId = ProviderThreadId.make("provider:current");
const nativeId = "12345678-abcd-4123-9876-0123456789ab";
const nativeThreadRef = { driver: TEST_PROVIDER_DRIVER, nativeId, strength: "strong" } as const;
const pid = process.pid + 10;
const parent = pid + 1;
const holder = `p${pid}\nR${parent}\nccodex\nf35\nau\nl \n`;
const tree = `${pid} ${parent}\n${parent} 1\n`;
const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  code: ChildProcessSpawner.ExitCode(code),
  stderr: "",
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const fixture = Effect.fn("CodexWriterPreflightTest.fixture")(function* (
  options: {
    readonly platform?: NodeJS.Platform;
    readonly open?: ProcessRunner.ProcessRunOutput;
    readonly parents?: string;
    readonly thread?: Partial<OrchestrationV2AppThread>;
    readonly active?: Partial<OrchestrationV2ProviderThread>;
    readonly absent?: boolean;
    readonly symlink?: boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "codex home " });
  const directory = path.join(home, "thread-writer-locks");
  const lock = path.join(directory, `${nativeId}.lock`);
  yield* fs.makeDirectory(directory);
  if (options.symlink) yield* fs.symlink(path.join(home, "other"), lock);
  else if (!options.absent) yield* fs.writeFileString(lock, "untouched");
  const calls: Array<ProcessRunner.ProcessRunInput> = [];
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) => {
      calls.push(input);
      return Effect.succeed(
        input.command === "/bin/ps"
          ? output(options.parents ?? tree)
          : (options.open ?? output(holder)),
      );
    },
  });
  const thread = makeThread(threadId, now, {
    activeProviderThreadId: providerThreadId,
    ...options.thread,
  });
  const previous = makeProviderThread(threadId, ProviderThreadId.make("provider:previous"), now, {
    nativeThreadRef: { ...nativeThreadRef, nativeId: "dddddddd-dddd-4444-aaaa-dddddddddddd" },
  });
  const active = makeProviderThread(threadId, providerThreadId, now, {
    nativeThreadRef,
    ...options.active,
  });
  const service = yield* CodexWriterPreflight.make({
    getRecords: (id) => {
      expect(id).toBe(threadId);
      return Effect.succeed({ thread, providerThreads: [previous, active] });
    },
    getInstance: (id) => {
      expect(id).toBe(thread.modelSelection.instanceId);
      return Effect.succeed({
        enabled: true,
        driverKind: TEST_PROVIDER_DRIVER,
        continuationIdentity: {
          driverKind: TEST_PROVIDER_DRIVER,
          continuationKey: `codex:home:${home}`,
        },
      });
    },
  }).pipe(
    Effect.provideService(HostProcess.Platform, options.platform ?? "darwin"),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
  );
  const result = yield* service.check({ threadId });
  return { result, calls, lock };
});

describe("CodexWriterPreflight", () => {
  it.effect("checks only the active native writer and returns no process or home information", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { result, calls, lock } = yield* fixture({ thread: { historyOrigin: "v1_import" } });
      expect(result).toEqual({ status: "busy" });
      expect(calls.map(({ command, args, shell }) => [command, args, shell])).toEqual([
        ["/usr/sbin/lsof", ["-nP", "-FpcfRal", "--", lock], undefined],
        ["/bin/ps", ["-axo", "pid=,ppid="], undefined],
      ]);
      expect(yield* fs.readFileString(lock)).toBe("untouched");
      expect((yield* fixture()).result.status).toBe("busy");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not confuse a Nexo app-server descendant, stale lock or missing lock with another writer",
    () =>
      Effect.gen(function* () {
        const descendant = `${pid} ${parent}\n${parent} ${process.pid}\n`;
        expect((yield* fixture({ parents: descendant })).result.status).toBe("available");
        expect((yield* fixture({ open: output("", 1) })).result.status).toBe("available");
        const absent = yield* fixture({ absent: true });
        expect(absent.result.status).toBe("available");
        expect(absent.calls).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("requires a real write lock on Linux and degrades on inconclusive probes", () =>
    Effect.gen(function* () {
      const linux = yield* fixture({ platform: "linux", open: output(holder.replace("l ", "lW")) });
      expect(linux.result.status).toBe("busy");
      expect(linux.calls[0]?.command).toBe("/usr/bin/lsof");
      expect((yield* fixture({ platform: "linux" })).result.status).toBe("unknown");
      for (const open of [
        output(holder.replace("au", "ar")),
        output(holder.replace("ccodex", "cother")),
        { ...output(holder), timedOut: true },
        { ...output(holder), stdoutTruncated: true },
        { ...output("", 1), stderr: "denied" },
      ]) {
        expect((yield* fixture({ open })).result.status).toBe("unknown");
      }
      expect((yield* fixture({ parents: "" })).result.status).toBe("unknown");
      expect((yield* fixture({ parents: `${pid} 1\n` })).result.status).toBe("unknown");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never probes unsupported hosts, links, non-private threads or untrusted references",
    () =>
      Effect.gen(function* () {
        const cases: Array<Parameters<typeof fixture>[0]> = [
          { platform: "win32" },
          ...((yield* HostProcess.Platform) === "win32" ? [] : [{ symlink: true }]),
          { thread: { deletedAt: now } },
          { thread: { providerInstanceId: ProviderInstanceId.make("another") } },
          { thread: { activeProviderThreadId: null } },
          {
            thread: {
              lineage: {
                relationshipToParent: null,
                rootThreadId: threadId,
                parentThreadId: null,
                sideChat: true,
              },
            },
          },
          {
            thread: {
              workflowRun: {
                environmentId: EnvironmentId.make("env"),
                runId: "run",
                workflow: "workflow",
                step: "step",
              },
            },
          },
          {
            thread: {
              guestShare: {
                id: GuestShareId.make("share"),
                host: "guest.example.test",
                createdAt: "2026-12-01T00:00:00Z",
                expiresAt: "2026-12-02T00:00:00Z",
                guestName: null,
                messages: [],
              },
            },
          },
          { active: { providerInstanceId: ProviderInstanceId.make("another") } },
          { active: { appThreadId: ThreadId.make("thread:another") } },
          { active: { nativeThreadRef: { ...nativeThreadRef, nativeId: "../../other" } } },
          { active: { nativeThreadRef: null } },
        ];
        for (const options of cases) {
          const { result, calls } = yield* fixture(options);
          expect(result.status).toBe("unknown");
          expect(calls).toEqual([]);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
