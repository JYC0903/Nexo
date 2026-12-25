import { expect, it } from "@effect/vitest";
import { OssSyncError, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { manageMemory, submitMemorySuggestion } from "../memory/MemoryStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import type { SyncNote } from "./SyncArchive.ts";
import { applyNotes, planCloudNotes, planNotes, readNotes } from "./SyncNotes.ts";

const project = { projectId: ProjectId.make("alpha") };
const here = { ...project, threadId: ThreadId.make("restored") };
const apply = (sql: SqlClient.SqlClient, plan: ReturnType<typeof planNotes>) =>
  sql.withTransaction(applyNotes(sql, here, plan));
const shared: SyncNote = {
  id: "a".repeat(32),
  scope: "project",
  text: "Review the report",
  pinned: true,
  status: "active",
};
const privateNote: SyncNote = { ...shared, id: "b".repeat(32), scope: "thread", pinned: false };
const base = [shared, privateNote];
const deleted: SyncNote = { ...shared, text: "", pinned: false, status: "deleted" };
const expired: SyncNote = { ...privateNote, status: "expired" };

it.effect("syncs only approved project and selected thread memories", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* manageMemory(sql, {
      ...here,
      action: { type: "settings", capture: true, recall: true },
    });
    for (const scope of ["global", "project", "thread"] as const) {
      yield* manageMemory(sql, {
        ...here,
        action: { type: "create", scope, text: scope, pinned: false },
      });
    }
    yield* manageMemory(sql, {
      ...project,
      threadId: ThreadId.make("other"),
      action: { type: "create", scope: "thread", text: "different thread", pinned: false },
    });
    yield* submitMemorySuggestion(sql, {
      ...here,
      messageId: "source",
      candidates: ["pending proposal"],
    });
    const { items } = yield* manageMemory(sql, { ...here, action: { type: "list" } });
    expect(items).toHaveLength(4);
    expect((yield* readNotes(sql, here)).map((x) => x.text).sort()).toEqual(["project", "thread"]);
    expect(
      planNotes(items, [], [], {})
        .notes.map((x) => x.text)
        .sort(),
    ).toEqual(["project", "thread"]);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect(
  "reuses exactly matching memories when the first import committed before its binding",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const links = yield* apply(sql, planNotes([], [], base, {}));
      const original = yield* readNotes(sql, here);
      expect(original).toHaveLength(2);
      const visible = yield* readNotes(sql, project);
      expect(visible).toHaveLength(1);
      const retry = planNotes(visible, [], base, {});
      expect(retry.changes.map((change) => change.after.scope)).toEqual(["thread"]);
      expect(yield* apply(sql, retry)).toEqual(links);
      expect(yield* readNotes(sql, here)).toEqual(original);

      const different = [
        { ...shared, id: "c".repeat(32), text: "This write must roll back" },
        { ...privateNote, pinned: true },
      ];
      const failure = yield* Effect.flip(apply(sql, planNotes(visible, [], different, {})));
      expect(failure).toMatchObject({ reason: "conflict" });
      expect(yield* readNotes(sql, here)).toEqual(original);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("propagates explicit deletion and expiry without reactivating old entries on retry", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const links = yield* apply(sql, planNotes([], [], base, {}));
    const local = yield* readNotes(sql, here);
    const remote = [deleted, { ...expired, text: "Revised before expiry" }];
    const plan = planNotes(local, base, remote, links);
    const next = yield* apply(sql, plan);
    expect(next).toEqual({ [privateNote.id]: links[privateNote.id] });
    const rows = yield* readNotes(sql, here);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "expired",
      pinned: false,
      text: "Revised before expiry",
    });
    expect(yield* apply(sql, plan)).toEqual(next);
    expect(yield* readNotes(sql, here)).toEqual(rows);
    expect(planNotes(rows, base, remote, links).changes).toEqual([]);
    expect(planNotes([], [], remote, {}).changes).toEqual([]);
    expect(() => planNotes(rows, remote, base, next)).toThrow(OssSyncError);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("publishes text-free tombstones and refuses deletion versus concurrent edits", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const links = yield* apply(sql, planNotes([], [], base, {}));
    const items = yield* readNotes(sql, here);
    const modified = [{ ...shared, text: "Work elsewhere" }, privateNote];
    const edited = items.map((item) =>
      item.scope === "project" ? { ...item, text: "Work here" } : item,
    );
    expect(planNotes(edited, base, base, links).notes[0]).toEqual({ ...shared, text: "Work here" });
    expect(() => planNotes(edited, base, modified, links)).toThrow(OssSyncError);
    expect(() => planNotes(items, [expired], [expired], {})).toThrow(OssSyncError);
    const stale = planNotes(items, base, modified, links);
    for (const { id, revision, scope } of items) {
      yield* manageMemory(sql, {
        ...here,
        action: { type: scope === "project" ? "delete" : "expire", id, revision },
      });
    }
    const local = yield* readNotes(sql, here);
    const fresh = planNotes(local, base, base, links);
    expect(fresh.notes).toEqual([deleted, expired]);
    expect(fresh.changes).toEqual([]);
    expect(() => planNotes(local, base, modified, links)).toThrow(OssSyncError);
    expect(() => planNotes(items, base, [privateNote], links)).toThrow(OssSyncError);
    expect(yield* Effect.flip(apply(sql, stale))).toMatchObject({ reason: "conflict" });
    expect(yield* readNotes(sql, here)).toEqual(local);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("cloud-wins plan replaces local memories and removes local-only ones", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const links = yield* apply(sql, planNotes([], [], base, {}));
    const local = yield* readNotes(sql, here);
    const sharedItem = local.find((item) => item.scope === "project")!;
    yield* manageMemory(sql, {
      ...project,
      action: {
        type: "edit",
        id: sharedItem.id,
        revision: sharedItem.revision,
        text: "Local edit",
        pinned: true,
      },
    });
    yield* manageMemory(sql, {
      ...project,
      action: { type: "create", scope: "project", text: "Local only", pinned: false },
    });
    const current = yield* readNotes(sql, here);
    const remote = [
      { ...shared, text: "Cloud review" },
      { ...privateNote, text: "Cloud thread note" },
    ];
    const plan = planCloudNotes(current, remote, links);
    const next = yield* apply(sql, plan);
    expect(next[shared.id]).toBe(sharedItem.id);
    const rows = yield* readNotes(sql, here);
    expect(rows.map((row) => [row.scope, row.text]).sort()).toEqual([
      ["project", "Cloud review"],
      ["thread", "Cloud thread note"],
    ]);
    expect(planCloudNotes(rows, remote, next).changes).toEqual([]);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
