import {
  OssSyncError,
  type ProjectId,
  type ThreadId,
  type MemoryItem,
  type MemoryAction,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { manageMemory } from "../memory/MemoryStore.ts";
import { newSyncId, type SyncNote } from "./SyncArchive.ts";

type Scope = { projectId: ProjectId; threadId?: ThreadId };
const conflict = () => new OssSyncError({ reason: "conflict" });
const syncable = (item: MemoryItem) => item.status !== "pending" && item.scope !== "global";
const equal = (a: SyncNote | MemoryItem | undefined, b: SyncNote | undefined) =>
  a?.text === b?.text &&
  a?.pinned === b?.pinned &&
  a?.status === b?.status &&
  a?.scope === b?.scope;

export const readNotes = Effect.fn("Sync.readNotes")(function* (
  sql: SqlClient.SqlClient,
  scope: Scope,
) {
  const data = yield* manageMemory(sql, { ...scope, action: { type: "list" } });
  return data.items.filter(syncable);
});

export function planNotes(
  local: readonly MemoryItem[],
  base: readonly SyncNote[],
  remote: readonly SyncNote[],
  links: Readonly<Record<string, string>>,
) {
  const unused = new Map(local.filter(syncable).map((n) => [n.id, n]));
  const linked = new Set(Object.values(links));
  const prior = new Map(base.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const notes: SyncNote[] = [];
  const mapping: Record<string, string> = {};
  const changes: { before: MemoryItem | undefined; after: SyncNote }[] = [];
  for (const incoming of remote) {
    const original = prior.get(incoming.id);
    if (
      !incoming.id ||
      incoming.id in Object.prototype ||
      seen.has(incoming.id) ||
      (original && original.scope !== incoming.scope) ||
      (original?.status === "deleted" && incoming.status !== "deleted") ||
      (original?.status === "expired" && incoming.status === "active") ||
      (incoming.status !== "active" && incoming.pinned) ||
      (incoming.status === "deleted"
        ? incoming.text !== ""
        : !incoming.text || incoming.text !== incoming.text.trim())
    )
      throw conflict();
    seen.add(incoming.id);
    const localId = links[incoming.id];
    const matches = localId
      ? []
      : Array.from(unused.values()).filter(
          (n) => !linked.has(n.id) && n.scope === incoming.scope && n.text === incoming.text,
        );
    const item = localId
      ? unused.get(localId)
      : (matches.find((n) => n.status === incoming.status) ?? matches[0]);
    if (item) {
      if (item.scope !== incoming.scope || (!localId && item.status !== incoming.status))
        throw conflict();
      unused.delete(item.id);
      mapping[incoming.id] = item.id;
    }
    const here: SyncNote | undefined = item
      ? {
          ...incoming,
          text: item.text,
          pinned: item.pinned,
          status: item.status === "expired" ? "expired" : "active",
        }
      : localId && original
        ? { ...original, text: "", status: "deleted", pinned: false }
        : undefined;
    if (here && !equal(here, incoming) && !equal(here, original)) {
      if (!equal(incoming, original)) throw conflict();
      notes.push(here);
      continue;
    }
    notes.push(incoming);
    if (!equal(here, incoming) && (item || incoming.status === "active"))
      changes.push({ before: item, after: incoming });
  }
  // A removal must be explicit. A partial newer manifest can't assign fresh identities
  // to previously linked local memories, which would silently revive remote deletions.
  if (base.some((item) => !seen.has(item.id))) throw conflict();
  for (const item of unused.values()) {
    if (item.status !== "active" || item.scope === "global") continue;
    const id = newSyncId();
    mapping[id] = item.id;
    notes.push({ id, scope: item.scope, status: "active", text: item.text, pinned: item.pinned });
  }
  return { notes, mapping, changes };
}

/** Cloud-wins plan: local memories are replaced with the remote set. */
export function planCloudNotes(
  local: readonly MemoryItem[],
  remote: readonly SyncNote[],
  links: Readonly<Record<string, string>>,
) {
  const unused = new Map(local.filter(syncable).map((n) => [n.id, n]));
  const linked = new Set(Object.values(links));
  const seen = new Set<string>();
  const notes: SyncNote[] = [];
  const mapping: Record<string, string> = {};
  const changes: { before: MemoryItem | undefined; after: SyncNote }[] = [];
  const deletion = (scope: string): SyncNote => ({
    id: "",
    scope: scope as SyncNote["scope"],
    text: "",
    pinned: false,
    status: "deleted",
  });
  for (const incoming of remote) {
    if (
      !incoming.id ||
      incoming.id in Object.prototype ||
      seen.has(incoming.id) ||
      (incoming.status !== "active" && incoming.pinned) ||
      (incoming.status === "deleted"
        ? incoming.text !== ""
        : !incoming.text || incoming.text !== incoming.text.trim())
    )
      throw conflict();
    seen.add(incoming.id);
    const localId = links[incoming.id];
    const matches = localId
      ? []
      : Array.from(unused.values()).filter(
          (n) => !linked.has(n.id) && n.scope === incoming.scope && n.text === incoming.text,
        );
    const item = localId
      ? unused.get(localId)
      : (matches.find((n) => n.status === incoming.status) ?? matches[0]);
    if (item && item.scope !== incoming.scope) throw conflict();
    if (item) {
      unused.delete(item.id);
      mapping[incoming.id] = item.id;
    }
    const here: SyncNote | undefined = item
      ? {
          ...incoming,
          text: item.text,
          pinned: item.pinned,
          status: item.status === "expired" ? "expired" : "active",
        }
      : undefined;
    notes.push(incoming);
    if (here && equal(here, incoming)) continue;
    if (item && item.status === "expired" && incoming.status === "active") {
      changes.push({ before: item, after: deletion(item.scope) });
      delete mapping[incoming.id];
      changes.push({ before: undefined, after: incoming });
    } else if (item && item.status === "expired" && incoming.status === "expired") {
      // An expired local row cannot be edited in place; keep the local tombstone as-is.
    } else if (item) {
      changes.push({ before: item, after: incoming });
    } else if (incoming.status === "active") {
      changes.push({ before: undefined, after: incoming });
    }
  }
  for (const item of unused.values()) {
    changes.push({ before: item, after: deletion(item.scope) });
  }
  return { notes, mapping, changes };
}

export const applyNotes = Effect.fn("Sync.applyNotes")(function* (
  sql: SqlClient.SqlClient,
  scope: Scope,
  plan: ReturnType<typeof planNotes>,
) {
  const mapping = { ...plan.mapping };
  if (!plan.changes.length) return mapping;
  // Before the first binding is saved the planner only knows the project. A retry
  // can now see the previously restored thread and its already-applied memories.
  let items = yield* readNotes(sql, scope);
  const mutate = (action: MemoryAction) =>
    manageMemory(sql, { ...scope, action }, "projectSync").pipe(
      Effect.mapError(
        ({ reason }) =>
          new OssSyncError({
            reason: reason === "limit" ? "size" : reason === "missing" ? "conflict" : reason,
          }),
      ),
      Effect.map(({ items }) => items.filter(syncable)),
    );
  for (const { before, after } of plan.changes) {
    const content = { text: after.text, pinned: after.pinned };
    if (!before) {
      const matches = (n: MemoryItem) =>
        n.scope === after.scope && n.status === "active" && n.text === after.text;
      if (!items.some(matches))
        items = yield* mutate({ type: "create", scope: after.scope, ...content });
      const created = items.find(matches);
      if (
        !created ||
        created.pinned !== after.pinned ||
        Object.values(mapping).includes(created.id)
      )
        return yield* conflict();
      mapping[after.id] = created.id;
      continue;
    }
    const current = items.find((item) => item.id === before.id);
    if (after.status === "deleted") delete mapping[after.id];
    if ((!current && after.status === "deleted") || equal(current, after)) continue;
    if (!current || current.revision !== before.revision || current.scope !== after.scope)
      return yield* conflict();

    const id = before.id;
    let revision = before.revision;
    if (after.status === "active" || (after.status === "expired" && before.text !== after.text)) {
      items = yield* mutate({ type: "edit", id, revision, ...content });
      revision++;
    }
    if (after.status !== "active") {
      items = yield* mutate({
        type: after.status === "deleted" ? "delete" : "expire",
        id,
        revision,
      });
    }
  }
  return mapping;
});
