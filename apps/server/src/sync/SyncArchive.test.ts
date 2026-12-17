import { describe, expect, it } from "@effect/vitest";
import { OssStoreError } from "./OssStore.ts";
import { createArchive, type ArchiveStore, type Manifest, type SyncNote } from "./SyncArchive.ts";

const syncId = "a".repeat(32);
const key = "b".repeat(64);
const at = "2026-10-01T10:00:00.000Z";
const metadata = { title: "test", files: [], notes: [], updatedAt: at, git: "" };
const history = [{ role: "user", text: "First message", createdAt: at }] as const;

function fixture() {
  const objects = new Map<string, Uint8Array>();
  const store: ArchiveStore = {
    list: async (prefix) =>
      Array.from(objects.keys())
        .filter((p) => p.startsWith(prefix))
        .reverse(),
    get: async (path) => {
      const value = objects.get(path);
      if (!value) throw new OssStoreError({ code: "notFound" });
      return value;
    },
    put: async (path, data) => {
      if (objects.has(path)) throw new OssStoreError({ code: "conflict" });
      objects.set(path, data);
    },
  };
  const archive = createArchive(store, key);
  const append = (title: string, prior?: { path: string; manifest: Manifest }, alias = syncId) =>
    archive.publish(
      alias,
      prior?.path,
      prior?.manifest,
      { ...metadata, title },
      history,
      new Map(),
    );
  return { archive, store, objects, append };
}

describe("SyncArchive", () => {
  it("keeps both concurrent writes addressable when either fork grows", async () => {
    const { archive, append } = fixture();
    const base = await append("shared");
    const [a, b] = await Promise.all([append("device A", base), append("device B", base)]);
    const first = await archive.heads();
    expect(first.size).toBe(2);
    const primary = first.get(syncId) === a.path ? a : b;
    const fork = primary === a ? b : a;
    const resolved = await archive.resolve(fork.path);
    expect(resolved.syncId).not.toBe(syncId);
    expect(resolved.path).toBe(fork.path);
    expect(await archive.resolve(base.path)).toEqual({ syncId, path: primary.path });
    // The clocks and snapshots can coincide. Parentage must still distinguish revisions.
    const [mainNext, forkNext] = await Promise.all([
      append("updated", primary),
      append("updated", fork, resolved.syncId),
    ]);
    expect(forkNext.path).toContain("/" + syncId + "/" + fork.path.slice(-64) + "-");
    const later = await append("updated", forkNext, resolved.syncId);
    expect(await archive.resolve(fork.path)).toEqual({ syncId: resolved.syncId, path: later.path });
    expect(await archive.resolve(primary.path)).toEqual({ syncId, path: mainNext.path });
    const heads = await archive.heads(fork.path);
    expect(Array.from(heads)).toEqual([
      [resolved.syncId, later.path],
      [syncId, mainNext.path],
    ]);
    expect(await archive.messages(await archive.readManifest(later.path))).toEqual(history);
  });

  it("re-resolves a bound revision even after a late competing publish changes its alias", async () => {
    const { archive, append, objects } = fixture();
    const base = await append("base");
    const branches = [await append("left", base), await append("right", base)];
    const [early, late] = branches.sort((a, b) => (a.path < b.path ? 1 : -1));
    if (!early || !late) throw new Error("Missing branches");
    const lateBytes = objects.get(late.path)!;
    objects.delete(late.path);
    expect(await archive.resolve(early.path)).toEqual({ syncId, path: early.path });
    const next = await append("continue early", early);
    objects.set(late.path, lateBytes);
    expect((await archive.heads()).get(syncId)).toBe(late.path);
    const resolved = await archive.resolve(early.path);
    expect(resolved.syncId).not.toBe(syncId);
    expect(resolved.path).toBe(next.path);
    const forkA = await append("fork a", next, resolved.syncId);
    const forkB = await append("fork b", next, resolved.syncId);
    expect((await archive.heads()).size).toBe(3);
    expect((await archive.resolve(forkA.path)).path).toBe(forkA.path);
    expect((await archive.resolve(forkB.path)).path).toBe(forkB.path);
  });

  it("fails closed if the bound revision or a parent is missing", async () => {
    const { archive, append, objects } = fixture();
    const original = await append("base");
    await append("next", original);
    objects.delete(original.path);
    await expect(archive.resolve(original.path)).rejects.toMatchObject({ reason: "notFound" });
    await expect(archive.heads()).rejects.toMatchObject({ reason: "response" });
  });

  it("rejects malformed or duplicate memory IDs without publishing an index", async () => {
    const { archive } = fixture();
    const note: SyncNote = {
      id: syncId,
      scope: "thread",
      status: "active",
      text: "Keep it",
      pinned: false,
    };
    for (const notes of [[{ ...note, id: "__proto__" }], [note, note]]) {
      await expect(
        archive.publish(syncId, undefined, undefined, { ...metadata, notes }, history, new Map()),
      ).rejects.toMatchObject({ reason: "response" });
    }
    expect((await archive.heads()).size).toBe(0);
  });

  it("authenticates the key and ciphertext before exposing history", async () => {
    const { archive, append, store, objects } = fixture();
    const base = await append("private");
    await expect(
      createArchive(store, "c".repeat(64)).readManifest(base.path),
    ).rejects.toMatchObject({ reason: "key" });
    const bytes = objects.get(base.path)!;
    objects.set(base.path, bytes.slice(1));
    await expect(archive.readManifest(base.path)).rejects.toMatchObject({ reason: "key" });
  });
});
