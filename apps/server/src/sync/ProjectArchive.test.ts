import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { createOssStore, OssStoreError } from "./OssStore.ts";
import { projectArchive, type ProjectData } from "./ProjectArchive.ts";
import { type ArchiveStore, createArchive, sha } from "./SyncArchive.ts";

const id = "1".repeat(32);
const otherId = "2".repeat(32);
const key = "a".repeat(64);
const title = "图书 + 制作";
const document = "报告/预算表.xlsx";
const sample = Buffer.from("private value");
const at = "2026-12-17T03:00:00.000Z";

function fixture() {
  const objects = new Map<string, Uint8Array>();
  const store: ArchiveStore = {
    list: async (prefix) =>
      Array.from(objects.keys())
        .filter((k) => k.startsWith(prefix))
        .reverse(),
    get: async (path) => {
      const data = objects.get(path);
      if (!data) throw new OssStoreError({ code: "notFound" });
      return data;
    },
    put: async (path, data) => {
      if (objects.has(path)) throw new OssStoreError({ code: "conflict" });
      objects.set(path, data);
    },
    delete: async (path) => {
      objects.delete(path);
    },
  };
  const archive = projectArchive(store, key);
  const snapshot = async (project = id): Promise<ProjectData> => {
    const memory = await archive.put(project, title, "记忆/项目.json", Buffer.from("[]"));
    const page = await archive.put(project, title, "会话/" + otherId, sample);
    const chunk = await archive.put(project, title, "文件/" + document, sample);
    return {
      id: project,
      title,
      mode: "full",
      updatedAt: at,
      files: [{ path: document, size: sample.length, sha: sha(sample), chunks: [chunk] }],
      emptyDirectories: ["会议/待整理"],
      memory,
      threads: [{ id: otherId, title: "private title", pages: [page], messages: 1 }],
    };
  };
  return { archive, store, objects, snapshot };
}

describe("ProjectArchive", () => {
  it("keeps readable names, same-name projects and legacy data separate and authenticates each object path", async () => {
    const { archive, store, objects, snapshot } = fixture();
    const legacy = createArchive(store, key);
    await legacy.publish(
      id,
      undefined,
      undefined,
      { title: "v1", notes: [], files: [], updatedAt: at, git: "" },
      [],
      new Map(),
    );
    objects.set("project-backups/keep", sample);
    const first = await snapshot();
    expect(await archive.list()).toEqual([]);
    const base = await archive.publish(first);
    const other = await archive.publish(await snapshot(otherId));
    expect(await archive.list()).toEqual(expect.arrayContaining([base, other]));
    expect((await legacy.heads()).size).toBe(1);
    const hash = archive.hash(sample);
    const firstPath = title + "--" + id + "/文件/" + document + "/" + hash;
    const secondPath = title + "--" + otherId + "/文件/" + document + "/" + hash;
    expect(objects.has(firstPath)).toBe(true);
    expect(objects.has(secondPath)).toBe(true);
    for (const [path, bytes] of objects) {
      if (path.startsWith(title))
        expect(path + Buffer.from(bytes).toString()).not.toContain("private");
    }
    expect(await archive.get(id, title, "文件/" + document, hash)).toEqual(sample);
    await expect(projectArchive(store, "c".repeat(64)).list()).rejects.toMatchObject({
      reason: "key",
    });
    objects.set(firstPath, objects.get(secondPath)!);
    await expect(archive.get(id, title, "文件/" + document, hash)).rejects.toMatchObject({
      reason: "key",
    });
    await expect(archive.put(id, title, "文件/../项目配置/file", sample)).rejects.toMatchObject({
      reason: "response",
    });
  });

  it("rejects ambiguous file and empty directory names before publishing a snapshot", async () => {
    const { archive, snapshot } = fixture();
    const first = await snapshot();
    for (const emptyDirectories of [
      ["报告"],
      [document + "/子目录"],
      ["资料/../外部"],
      ["Notes/草稿", "notes/发布"],
    ]) {
      await expect(archive.publish({ ...first, emptyDirectories })).rejects.toMatchObject({
        reason: "response",
      });
    }
    expect(await archive.list()).toEqual([]);
  });

  it("recovers a lost publish response and rejects a stale parent without replacing previous snapshots", async () => {
    const { archive, store, snapshot, objects } = fixture();
    const first = await snapshot();
    const base = await archive.publish(first);
    const next = { ...first, threads: [] };
    const count = objects.size;
    const offline = projectArchive(
      {
        ...store,
        put: async (k, b) => {
          await store.put(k, b);
          throw new OssStoreError({ code: "timeout" });
        },
      },
      key,
    );
    const recovery = await offline.publish(next, base.revision);
    expect(await archive.publish(next, base.revision)).toEqual(recovery);
    expect(await archive.load(id)).toEqual(recovery);
    expect(await archive.load(id, base.revision)).toEqual(base);
    await expect(archive.publish({ ...first, files: [] }, base.revision)).rejects.toMatchObject({
      reason: "conflict",
    });
    expect(objects.size).toBe(count + 1);
    for (const k of objects.keys()) if (k.endsWith(base.revision)) objects.delete(k);
    await expect(archive.load(id)).rejects.toMatchObject({ reason: "response" });
  });

  it("verifies interrupted writes and never trusts a listing or retries an uncertain write", async () => {
    const { store, objects } = fixture();
    let attempts = 0;
    const interrupted = projectArchive(
      {
        ...store,
        put: async (path, data) => {
          attempts++;
          await store.put(path, data);
          throw new OssStoreError({ code: "network" });
        },
      },
      key,
    );
    const path = "文件/" + document;
    const digest = await interrupted.put(id, title, path, sample);
    expect(await interrupted.get(id, title, path, digest)).toEqual(sample);
    expect(await interrupted.putAttachment(id, title, sample)).toBe(sha(sample));
    expect(attempts).toBe(2);
    for (const k of objects.keys()) objects.set(k, Buffer.from("wrong bytes"));
    const resumed = projectArchive(store, key);
    await resumed.indexObjects(id, title);
    await expect(resumed.put(id, title, path, sample)).rejects.toMatchObject({ reason: "key" });
    await expect(resumed.putAttachment(id, title, sample)).rejects.toMatchObject({
      reason: "response",
    });
  });

  it("resends the same chunk only after OSS confirms it is missing and checks again before PUT", async () => {
    vi.useFakeTimers();
    try {
      const missing = () =>
        new Response("<Error><Code>NoSuchKey</Code></Error>", {
          status: 404,
          headers: { "x-oss-request-id": "test" },
        });
      const dropped = new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      const send = vi.fn<typeof fetch>();
      send
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockRejectedValueOnce(dropped)
        .mockResolvedValueOnce(missing())
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null))
        .mockImplementationOnce(async () => new Response(send.mock.calls[1]![1]!.body))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockRejectedValueOnce(dropped)
        .mockResolvedValueOnce(new Response("proxy error", { status: 404 }));
      const store = createOssStore(
        {
          region: "cn-hangzhou",
          bucket: "bucket",
          prefix: "test",
          accessKeyId: "ak",
          accessKeySecret: "sk",
          endpoint: "",
        },
        send,
      );
      const archive = projectArchive(store, key);
      const upload = expect(archive.put(id, title, "文件/" + document, sample)).resolves.toBe(
        archive.hash(sample),
      );
      await vi.runAllTimersAsync();
      await upload;
      expect(send.mock.calls[4]![0]).toBe(send.mock.calls[1]![0]);
      expect(send.mock.calls[4]![1]!.body).toEqual(send.mock.calls[1]![1]!.body);
      const unknown = expect(archive.putAttachment(id, title, sample)).rejects.toMatchObject({
        code: "network",
        operation: "PUT",
        transport: "ECONNRESET",
        verification: "notFound",
      });
      await vi.runAllTimersAsync();
      await unknown;
      expect(send.mock.calls.map(([, init]) => init?.method)).toEqual([
        "HEAD",
        "PUT",
        "GET",
        "HEAD",
        "PUT",
        "GET",
        "HEAD",
        "PUT",
        "GET",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps simultaneous successors and signals a conflict even if both passed preflight", async () => {
    const { archive, store, snapshot, objects } = fixture();
    const first = await snapshot();
    const base = await archive.publish(first);
    const concurrent = projectArchive(
      {
        ...store,
        put: async (path, data) => {
          await archive.publish({ ...first, files: [] }, base.revision);
          await store.put(path, data);
        },
      },
      key,
    );
    await expect(
      concurrent.publish({ ...first, threads: [] }, base.revision),
    ).rejects.toMatchObject({ reason: "conflict" });
    expect(
      [...objects.keys()].filter((k) => k.includes("/项目配置/" + base.revision + "-")),
    ).toHaveLength(2);
    const head = await archive.load(id);
    expect(head.discarded).toHaveLength(1);
    const next = await archive.publish(
      { ...first, files: [], updatedAt: "2026-12-18T03:00:00.000Z" },
      head.revision,
    );
    expect(next.revision).not.toBe(head.revision);
    expect((await archive.load(id)).revision).toBe(next.revision);
  });

  it("uses an OSS delimiter for directory discovery and handles long UTF-8 object names", async () => {
    const requests: string[] = [];
    const dir = title + "--" + id + "/";
    const remote = createOssStore(
      {
        region: "cn-hangzhou",
        bucket: "bucket",
        prefix: "test",
        accessKeyId: "ak",
        accessKeySecret: "sk",
        endpoint: "",
      },
      async (url) => {
        requests.push(String(url));
        return new Response(
          requests.length === 1
            ? "<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>test%2Ffile</Key></Contents><NextContinuationToken>a+b/</NextContinuationToken></ListBucketResult>"
            : "<ListBucketResult><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>" +
                encodeURIComponent("test/" + dir) +
                "</Prefix></CommonPrefixes></ListBucketResult>",
        );
      },
    );
    expect(await remote.list("", "/")).toEqual(["file", dir]);
    expect(requests[0]).toContain("?delimiter=%2F&encoding-type=url&list-type=2&prefix=test%2F");
    expect(requests[1]).toContain("?continuation-token=a%2Bb%2F&delimiter=%2F&encoding-type=url&");
    const { store, objects } = fixture();
    const archive = projectArchive({ ...store, maxKeyBytes: remote.maxKeyBytes }, key);
    const path = "文件/" + "项目/".repeat(150) + "文档.txt";
    const hash = await archive.put(id, title, path, sample);
    expect(Buffer.byteLength([...objects.keys()][0]!)).toBeLessThanOrEqual(remote.maxKeyBytes);
    expect(await archive.get(id, title, path, hash)).toEqual(sample);
  });
});
