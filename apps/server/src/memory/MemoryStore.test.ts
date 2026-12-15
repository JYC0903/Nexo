import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type MemoryAction,
  type MemoryItem,
  type MemoryScope,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { captureMemory, manageMemory, submitMemorySuggestion } from "./MemoryStore.ts";

const here = { projectId: ProjectId.make("alpha"), threadId: ThreadId.make("a1") };
const sibling = { ...here, threadId: ThreadId.make("a2") };
const other = { projectId: ProjectId.make("beta"), threadId: ThreadId.make("b1") };
const message = { ...here, messageId: "source-1", candidates: ["Remote: Gitee"] };
const enable = { type: "settings", capture: true, recall: true } as const;
const list = { type: "list" } as const;

function create(scope: MemoryScope, text: string): MemoryAction {
  return { type: "create", scope, text, pinned: true };
}
function target({ id, revision }: MemoryItem) {
  return { id, revision };
}

it.effect("keeps opt-ins, scope isolation and dismissal receipts across a real SQLite reopen", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "nexo-memory-" });
    const db = path.join(dir, "memory.sqlite");

    const { project, thread } = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.equal(yield* submitMemorySuggestion(sql, message), "disabled");
      yield* manageMemory(sql, { ...here, action: create("global", "Prefer concise replies") });
      yield* manageMemory(sql, { ...here, action: create("project", "Database: SQLite") });
      const { items } = yield* manageMemory(sql, {
        ...here,
        action: create("thread", "Testing a draft"),
      });
      assert.deepEqual((yield* captureMemory(sql, message)).items, []);
      yield* manageMemory(sql, { ...here, action: enable });
      assert.equal(yield* submitMemorySuggestion(sql, message), "submitted");
      const inbox = yield* manageMemory(sql, { ...here, action: list });
      const candidate = inbox.items.find((item) => item.status === "pending")!;
      yield* manageMemory(sql, { ...here, action: { type: "delete", ...target(candidate) } });
      return {
        project: items.find((item) => item.scope === "project")!,
        thread: items.find((item) => item.scope === "thread")!,
      };
    }).pipe(Effect.provide(Sqlite.layerFromPath(db)));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const next = yield* captureMemory(sql, message);
      assert.isTrue(next.capture && next.recall);
      assert.sameMembers(
        next.items.map((item) => item.scope),
        ["global", "project", "thread"],
      );
      assert.isTrue(next.items.every((item) => item.pinned));
      assert.lengthOf((yield* manageMemory(sql, { ...here, action: list })).items, 3);
      const siblingTurn = yield* captureMemory(sql, { ...message, ...sibling, candidates: [] });
      assert.sameMembers(
        siblingTurn.items.map((item) => item.scope),
        ["global", "project"],
      );
      const elsewhere = yield* manageMemory(sql, { ...other, action: list });
      assert.isFalse(elsewhere.capture || elsewhere.recall);
      assert.deepEqual(
        elsewhere.items.map((item) => item.scope),
        ["global"],
      );
      assert.deepEqual((yield* captureMemory(sql, { ...message, ...other })).items, []);

      for (const [selection, item] of [
        [sibling, thread],
        [other, project],
      ] as const) {
        const failure = yield* Effect.flip(
          manageMemory(sql, { ...selection, action: { type: "delete", ...target(item) } }),
        );
        assert.equal(failure.reason, "missing");
      }
      const noThread = yield* Effect.flip(
        manageMemory(sql, {
          projectId: here.projectId,
          action: create("thread", "Not a project note"),
        }),
      );
      assert.equal(noThread.reason, "invalid");
      const expired = yield* manageMemory(sql, {
        ...here,
        action: { type: "expire", ...target(thread) },
      });
      assert.equal(expired.items.find((item) => item.id === thread.id)?.status, "expired");
      assert.sameMembers(
        (yield* captureMemory(sql, message)).items.map((item) => item.scope),
        ["global", "project"],
      );
    }).pipe(Effect.provide(Sqlite.layerFromPath(db)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "makes conflict approval explicit, stale-safe and atomic with expiry of exactly the reviewed target",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* manageMemory(sql, { ...here, action: enable });
      const settings = yield* manageMemory(sql, {
        ...here,
        action: create("project", "Remote: GitHub"),
      });
      const prior = settings.items[0]!;
      yield* captureMemory(sql, message);
      const first = yield* manageMemory(sql, { ...sibling, action: list });
      const draft = first.items.find((item) => item.status === "pending")!;
      assert.equal(draft.conflictId, prior.id);
      assert.equal(draft.sourceThreadId, here.threadId);
      assert.equal(draft.sourceMessageId, message.messageId);
      const approve = {
        type: "approve",
        ...target(draft),
        text: draft.text,
        pinned: true,
      } as const;
      const unconfirmed = yield* Effect.flip(manageMemory(sql, { ...here, action: approve }));
      assert.equal(unconfirmed.reason, "conflict");
      const edited = yield* manageMemory(sql, {
        ...here,
        action: { type: "edit", ...target(prior), text: "Remote: GitLab", pinned: false },
      });
      const stale = yield* Effect.flip(
        manageMemory(sql, { ...here, action: { ...approve, replace: true } }),
      );
      assert.equal(stale.reason, "conflict");
      const newer = edited.items.find((item) => item.id === draft.id)!;
      const replace = { ...approve, ...target(newer), replace: true };
      yield* sql`
        CREATE TRIGGER fail_approval BEFORE UPDATE ON nexo_memories
        WHEN OLD.status = 'pending' AND NEW.status = 'active'
        BEGIN SELECT RAISE(ABORT, 'forced failure'); END
      `;
      const failed = yield* Effect.flip(manageMemory(sql, { ...here, action: replace }));
      assert.equal(failed.reason, "storage");
      assert.sameDeepMembers(
        [...(yield* manageMemory(sql, { ...here, action: list })).items],
        [...edited.items],
      );
      yield* sql`DROP TRIGGER fail_approval`;
      const replaced = yield* manageMemory(sql, { ...here, action: replace });
      assert.equal(replaced.items.find((item) => item.id === prior.id)?.status, "expired");
      const current = replaced.items.find((item) => item.id === draft.id)!;
      assert.isNull(current.conflictId);
      assert.equal(current.sourceMessageId, message.messageId);
      assert.deepEqual((yield* captureMemory(sql, message)).items, [current]);
      yield* manageMemory(sql, { ...here, action: { type: "delete", ...target(current) } });
      assert.isEmpty((yield* captureMemory(sql, message)).items);
      assert.lengthOf((yield* manageMemory(sql, { ...here, action: list })).items, 1);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect(
  "deduplicates captures per source and text, keeps same-turn additions, and never retains sensitive candidates",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* manageMemory(sql, { ...here, action: { ...enable, recall: false } });
      const sensitive = "password=fixture";
      const blocked = yield* Effect.flip(
        manageMemory(sql, { ...here, action: create("global", sensitive) }),
      );
      assert.equal(blocked.reason, "sensitive");
      const hidden = yield* captureMemory(sql, {
        ...message,
        candidates: [sensitive, "Remote: Gitee", "remote:  GITEE", "a".repeat(1201)],
      });
      assert.isFalse(hidden.recall);
      assert.isEmpty(hidden.items);
      yield* submitMemorySuggestion(sql, { ...message, candidates: ["Runtime: Node"] });
      const pending = yield* manageMemory(sql, { ...here, action: list });
      assert.sameMembers(
        pending.items.map((item) => item.text),
        ["Remote: Gitee", "Runtime: Node"],
      );
      const approved = yield* manageMemory(sql, {
        ...here,
        action: {
          type: "approve",
          ...target(pending.items.find((item) => item.text === "Remote: Gitee")!),
          pinned: false,
          text: "Reviewed manually",
        },
      });
      assert.equal(
        approved.items.find((item) => item.status === "active")?.text,
        "Reviewed manually",
      );
      assert.isEmpty((yield* captureMemory(sql, message)).items);
      assert.lengthOf((yield* manageMemory(sql, { ...here, action: list })).items, 2);
      const rows = yield* sql`SELECT length(digest) AS size FROM nexo_memory_receipts`;
      assert.deepEqual(rows, [{ size: 32 }, { size: 32 }]);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect(
  "bounds suggestions across concurrent senders without evicting an active project memory",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* manageMemory(sql, { ...here, action: enable });
      yield* manageMemory(sql, { ...here, action: create("project", "Preserve the build system") });
      const results = yield* Effect.forEach(
        Array.from({ length: 17 }, (_, i) => String(i)),
        (messageId) =>
          submitMemorySuggestion(sql, {
            ...message,
            messageId,
            candidates: ["Proposal " + messageId],
          }),
        { concurrency: "unbounded" },
      );
      assert.lengthOf(
        results.filter((result) => result === "full"),
        1,
      );
      const current = yield* captureMemory(sql, { ...message, candidates: [] });
      assert.isTrue(current.truncated);
      assert.deepEqual(
        current.items.map((item) => item.text),
        ["Preserve the build system"],
      );
      const inbox = yield* manageMemory(sql, { ...here, action: list });
      assert.isTrue(inbox.truncated);
      const dropped = inbox.items.find((item) => item.status === "pending")!;
      yield* manageMemory(sql, { ...here, action: { type: "delete", ...target(dropped) } });
      assert.equal(yield* submitMemorySuggestion(sql, message), "submitted");
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);
