import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { createOssStore } from "./OssStore.ts";

const config = {
  accessKeyId: "ak",
  accessKeySecret: "sk",
  region: "cn-hangzhou",
  bucket: "bucket",
  endpoint: "",
  prefix: "nexo-sync",
};

function page(key: string, token = "") {
  return new Response(`<ListBucketResult>
    <IsTruncated>${!!token}</IsTruncated>
    <Contents><Key>${encodeURIComponent(key)}</Key></Contents>
    <NextContinuationToken>${token}</NextContinuationToken>
  </ListBucketResult>`);
}

// Signature vectors cross-checked using the official @alicloud/oss-v2 0.1.0 SignerV4.
describe("OSS V4", () => {
  it("signs a prefix-scoped ListObjectsV2 and follows the opaque continuation token", async () => {
    using _clock = vi.spyOn(Date, "now").mockReturnValue(1797465600000);
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page("nexo-sync/manifests/a", "a/b+=&amp;"))
      .mockResolvedValueOnce(page("nexo-sync/manifests/文件 +b"));
    const store = createOssStore(config, send);
    await expect(store.list("manifests/")).resolves.toEqual(["manifests/a", "manifests/文件 +b"]);
    const [first, second] = send.mock.calls;
    expect(first?.[0]).toBe(
      "https://bucket.oss-cn-hangzhou.aliyuncs.com/?encoding-type=url&list-type=2&prefix=nexo-sync%2Fmanifests%2F",
    );
    expect(new Headers(first?.[1]?.headers).get("authorization")).toBe(
      "OSS4-HMAC-SHA256 Credential=ak/20261217/cn-hangzhou/oss/aliyun_v4_request,AdditionalHeaders=host,Signature=537db438d8d0a56e2c356f6f7bf71ce337d1b8cbabe17e8109b59c64779dcd19",
    );
    expect(second?.[0]).toContain("?continuation-token=a%2Fb%2B%3D%26&");
  });

  it("signs custom-domain requests with the bucket and rejects overwrites", async () => {
    using _clock = vi.spyOn(Date, "now").mockReturnValue(1797465600000);
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(new Response(null));
    const store = createOssStore({ ...config, endpoint: "https://sync.example.com/" }, send);
    const data = Uint8Array.of(0, 1, 2);
    await store.put("文件 +a.bin", data);
    const [check, write] = send.mock.calls;
    expect(check?.[1]?.method).toBe("HEAD");
    expect(write?.[0]).toBe("https://sync.example.com/nexo-sync/%E6%96%87%E4%BB%B6%20%2Ba.bin");
    expect(write?.[1]?.method).toBe("PUT");
    const headers = new Headers(write?.[1]?.headers);
    expect(headers.get("x-oss-forbid-overwrite")).toBe("true");
    expect(headers.get("authorization")).toBe(
      "OSS4-HMAC-SHA256 Credential=ak/20261217/cn-hangzhou/oss/aliyun_v4_request,AdditionalHeaders=host,Signature=1c8721ebc633c816af70e40fb47ddcebc1d9f668be11c974decdb54d538099f2",
    );
    await expect(store.put("文件 +a.bin", data)).rejects.toMatchObject({ code: "conflict" });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("deletes objects with signed DELETE requests and treats a missing key as already deleted", async () => {
    using _clock = vi.spyOn(Date, "now").mockReturnValue(1797465600000);
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const store = createOssStore(config, send);
    await store.delete("文件 +a.bin");
    await store.delete("missing");
    expect(send.mock.calls[0]?.[0]).toBe(
      "https://bucket.oss-cn-hangzhou.aliyuncs.com/nexo-sync/%E6%96%87%E4%BB%B6%20%2Ba.bin",
    );
    expect(new Headers(send.mock.calls[0]?.[1]?.headers).get("authorization")).toMatch(
      /^OSS4-HMAC-SHA256 Credential=ak\//,
    );
    expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(["DELETE", "DELETE"]);
  });

  it("rejects unscoped paths, traversal, insecure hosts and keys returned outside the prefix", async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(page("nexo-sync-2/x"));
    expect(() => createOssStore({ ...config, prefix: "" }, send)).toThrow("config");
    expect(() => createOssStore({ ...config, endpoint: "http://sync.example.com" }, send)).toThrow(
      "endpoint",
    );
    const store = createOssStore(config, send);
    await expect(store.get("../other")).rejects.toMatchObject({ code: "config" });
    await expect(store.list("")).rejects.toMatchObject({ code: "response" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    "<ListBucketResult/>",
    "<ListBucketResult><Contents/><IsTruncated>false</IsTruncated></ListBucketResult>",
    "<ListBucketResult><IsTruncated>true</IsTruncated><IsTruncated>false</IsTruncated></ListBucketResult>",
  ])("does not treat an incomplete listing as an empty bucket: %s", async (xml) => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(xml));
    await expect(createOssStore(config, send).list("")).rejects.toMatchObject({ code: "response" });
  });

  it("fails closed on page cycles, redirects and oversized bodies", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page("nexo-sync/a", "same"))
      .mockResolvedValueOnce(page("nexo-sync/b", "same"))
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "https://example.com" } }),
      )
      .mockResolvedValueOnce(new Response(null, { headers: { "content-length": "200000000" } }));
    const store = createOssStore(config, send);
    await expect(store.list("")).rejects.toMatchObject({ code: "response" });
    await expect(store.get("a")).rejects.toMatchObject({ code: "endpoint" });
    expect(send.mock.calls[2]?.[1]?.redirect).toBe("manual");
    await expect(store.get("a")).rejects.toMatchObject({ code: "size" });
  });

  it("recovers from transient reads and stops after two retries without repeating a PUT", async () => {
    vi.useFakeTimers();
    try {
      const send = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null))
        .mockRejectedValueOnce(new Error("connection reset"))
        .mockResolvedValueOnce(new Response(null, { status: 429 }))
        .mockResolvedValueOnce(new Response("ok"))
        .mockRejectedValueOnce(new Error("offline"))
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(new Response("secret detail", { status: 503 }));
      const store = createOssStore(config, send);
      const put = store.put("a", Buffer.from("ok"));
      await vi.runAllTimersAsync();
      await put;
      const get = store.get("a");
      await vi.runAllTimersAsync();
      expect(Buffer.from(await get).toString()).toBe("ok");
      expect(send.mock.calls.map(([, init]) => init?.method)).toEqual([
        "HEAD",
        "HEAD",
        "PUT",
        "GET",
        "GET",
        "GET",
      ]);
      const list = expect(store.list("")).rejects.toMatchObject({
        code: "network",
        operation: "LIST",
        status: 503,
      });
      await vi.runAllTimersAsync();
      await list;
      expect(send).toHaveBeenCalledTimes(9);
    } finally {
      vi.useRealTimers();
    }
  });

  it("redacts HTTP responses and does not retry an ambiguous write", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("<Error><Code>PublicEndpointForbidden</Code></Error>", { status: 403 }),
      )
      .mockResolvedValueOnce(new Response("secret detail", { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockRejectedValueOnce(new Error("secret detail"));
    const store = createOssStore(config, send);
    await expect(store.list("")).rejects.toMatchObject({ code: "endpoint" });
    await expect(store.list("")).rejects.toMatchObject({
      code: "permission",
      message: "permission",
    });
    await expect(store.put("a", Uint8Array.of(1))).rejects.toMatchObject({
      code: "network",
      operation: "PUT",
      message: "network",
    });
    expect(send).toHaveBeenCalledTimes(4);
  });
});
