// oxlint-disable-next-line effecttsgo/node-builtin-import -- OSS V4 request signing uses Node's synchronous HMAC and digest primitives.
import * as NodeCrypto from "node:crypto";
import type { OssSyncConfig } from "@t3tools/contracts";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { SaxesParser } from "saxes";

type Connection = Omit<OssSyncConfig, "recoveryKey">;
const MAX_OBJECT = 128 * 1024 * 1024;
const MAX_PAGE = 4 * 1024 * 1024;
const MAX_PAGES = 100;
const READ_RETRY_DELAYS_MS = [250, 1_000];
const transportCode = Schema.Literals([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);
const isTransportCode = Schema.is(transportCode);

export class OssStoreError extends Schema.TaggedError<OssStoreError>()("OssStoreError", {
  code: Schema.Literals([
    "config",
    "endpoint",
    "permission",
    "notFound",
    "conflict",
    "size",
    "timeout",
    "network",
    "response",
  ]),
  operation: Schema.optionalKey(Schema.Literals(["LIST", "GET", "HEAD", "PUT", "DELETE"])),
  status: Schema.optionalKey(Schema.Int),
  missingKey: Schema.optionalKey(Schema.Literal(true)),
  transport: Schema.optionalKey(transportCode),
  verification: Schema.optionalKey(Schema.Literals(["missing", "notFound", "network", "timeout"])),
}) {
  override get message() {
    return this.code;
  }
}

const isStoreError = Schema.is(OssStoreError);

function destination({ bucket, region, endpoint }: Connection) {
  const regional = `oss-${region}.aliyuncs.com`;
  const standard = `${bucket}.${regional}`;
  const address = endpoint.trim().toLowerCase();
  if (!address) return standard;
  const host = address.replace(/^https:\/\//, "").replace(/\/$/, "");
  if (host === regional || host === standard) return standard;
  if (
    host.length > 253 ||
    !/\.[a-z][a-z0-9-]*$/.test(host) ||
    host.split(".").some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ||
    host.endsWith(".aliyuncs.com") ||
    isPrivateNetworkHost(host)
  ) {
    throw new OssStoreError({ code: "endpoint" });
  }
  return host;
}

function validPath(key: string) {
  return (
    key.length > 0 &&
    key.isWellFormed() &&
    !/[\p{Cc}\\]/u.test(key) &&
    !key
      .replace(/\/$/, "")
      .split("/")
      .some((part) => !part || part === "." || part === "..") &&
    Buffer.byteLength(key) <= 1023
  );
}

const encode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase(),
  );

function sign(
  config: Connection,
  host: string,
  method: string,
  path: string,
  query: string,
  body?: Uint8Array,
) {
  const now = DateTime.toDateUtc(DateTime.nowUnsafe());
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const scope = [stamp.slice(0, 8), config.region, "oss", "aliyun_v4_request"];
  const headers = new Headers({
    host,
    "x-oss-date": stamp,
    "x-oss-content-sha256": "UNSIGNED-PAYLOAD",
  });
  if (body) {
    headers.set("content-md5", NodeCrypto.createHash("md5").update(body).digest("base64"));
    headers.set("content-type", "application/octet-stream");
    headers.set("x-oss-forbid-overwrite", "true");
  }
  // Even with a CNAME, the bucket belongs in the canonical URI, never in the HTTP path.
  const fields = Array.from(headers, ([key, value]) => `${key}:${value}\n`).join("");
  const canonical = [
    method,
    `/${config.bucket}/${path}`,
    query,
    fields,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const hash = NodeCrypto.createHash("sha256").update(canonical).digest("hex");
  const material = ["OSS4-HMAC-SHA256", stamp, scope.join("/"), hash].join("\n");
  let key = Buffer.from(`aliyun_v4${config.accessKeySecret}`);
  for (const part of scope) key = NodeCrypto.createHmac("sha256", key).update(part).digest();
  const signature = NodeCrypto.createHmac("sha256", key).update(material).digest("hex");
  headers.set("date", now.toUTCString());
  headers.set(
    "authorization",
    `OSS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope.join("/")},AdditionalHeaders=host,Signature=${signature}`,
  );
  return headers;
}

async function bytes(response: Response, limit: number) {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new OssStoreError({ code: "size" });
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > limit) throw new OssStoreError({ code: "size" });
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks, total);
}

async function failure(response: Response, operation: NonNullable<OssStoreError["operation"]>) {
  const status = response.status;
  const text = (await bytes(response, 64 * 1024)).toString();
  if ((status >= 300 && status < 400) || text.includes("<Code>PublicEndpointForbidden</Code>")) {
    return new OssStoreError({ code: "endpoint" });
  }
  if (status === 401 || status === 403) return new OssStoreError({ code: "permission" });
  if (status === 404) {
    // A proxy 404 or NoSuchBucket must never authorize a second write.
    const missingKey =
      operation === "GET" &&
      response.headers.has("x-oss-request-id") &&
      text.includes("<Code>NoSuchKey</Code>");
    return new OssStoreError({
      code: "notFound",
      operation,
      status,
      ...(missingKey && { missingKey: true as const }),
    });
  }
  if (status === 409 || status === 412) return new OssStoreError({ code: "conflict" });
  return new OssStoreError({
    code: status >= 500 || status === 429 ? "network" : "response",
    operation,
    status,
  });
}

function parsePage(xml: string, delimiter?: "/") {
  const keys: string[] = [];
  let truncated: string | undefined;
  let next: string | undefined;
  let value = "";
  let count = 0;
  const tags: string[] = [];
  const parser = new SaxesParser();
  const malformed = () => {
    throw new OssStoreError({ code: "response" });
  };
  parser.on("doctype", malformed);
  parser.on("opentag", ({ name }) => {
    if (tags.length >= 16 || name.length > 128) malformed();
    if (tags.length === 1 && (name === "Contents" || name === "CommonPrefixes")) count++;
    tags.push(name);
    value = "";
  });
  const append = (text: string) => {
    value += text;
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    const path = tags.join("/");
    if (path === "ListBucketResult/Contents/Key") keys.push(decodeURIComponent(value));
    if (path === "ListBucketResult/CommonPrefixes/Prefix") {
      const directory = decodeURIComponent(value);
      if (!delimiter || !directory.endsWith(delimiter)) malformed();
      keys.push(directory);
    }
    if (
      (path === "ListBucketResult/Contents" || path === "ListBucketResult/CommonPrefixes") &&
      keys.length !== count
    )
      malformed();
    if (path === "ListBucketResult/IsTruncated") {
      if (truncated !== undefined) malformed();
      truncated = value.trim();
    }
    if (path === "ListBucketResult/NextContinuationToken") {
      if (next !== undefined) malformed();
      next = value;
    }
    tags.pop();
  });
  try {
    parser.write(xml).close();
  } catch {
    throw new OssStoreError({ code: "response" });
  }
  if (
    keys.length > 1000 ||
    (next?.length ?? 0) > 8192 ||
    (truncated !== "false" && (truncated !== "true" || !next))
  ) {
    throw new OssStoreError({ code: "response" });
  }
  return { keys, next: truncated === "true" ? next! : "" };
}

export function createOssStore(config: Connection, send: typeof fetch = globalThis.fetch) {
  const prefix = config.prefix.replace(/\/?$/, "/");
  if (
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(config.bucket) ||
    !/^[a-z][a-z0-9-]{1,45}[a-z0-9]$/.test(config.region) ||
    !/^[a-zA-Z0-9_-]+$/.test(config.accessKeyId) ||
    !config.accessKeySecret.trim() ||
    !validPath(prefix)
  ) {
    throw new OssStoreError({ code: "config" });
  }
  const host = destination(config);

  async function requestOnce(
    method: "GET" | "PUT" | "HEAD" | "DELETE",
    key: string,
    query: string,
    body?: Uint8Array,
  ) {
    if (!query && (!key || !validPath(prefix + key))) throw new OssStoreError({ code: "config" });
    const path = query ? "" : (prefix + key).split("/").map(encode).join("/");
    const url = `https://${host}/${path}${query ? "?" + query : ""}`;
    const signal = AbortSignal.timeout(
      query || method === "HEAD" || method === "DELETE" ? 15_000 : 300_000,
    );
    const operation = query ? "LIST" : method;
    try {
      const response = await send(url, {
        method,
        signal,
        redirect: "manual",
        headers: sign(config, host, method, path, query, body),
        ...(body && { body: Buffer.from(body.buffer, body.byteOffset, body.byteLength) }),
      });
      if (response.status !== 200 && !(method === "DELETE" && response.status === 204))
        throw await failure(response, operation);
      if (method !== "GET") {
        await response.body?.cancel();
        return Buffer.alloc(0);
      }
      return await bytes(response, query ? MAX_PAGE : MAX_OBJECT);
    } catch (error) {
      if (isStoreError(error)) throw error;
      const cause = error instanceof Error ? (error.cause ?? error) : error;
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
      throw new OssStoreError({
        code: signal.aborted ? "timeout" : "network",
        operation,
        ...(isTransportCode(code) && { transport: code }),
      });
    }
  }

  async function read(method: "GET" | "HEAD", key: string, query = "") {
    for (const delay of READ_RETRY_DELAYS_MS) {
      try {
        return await requestOnce(method, key, query);
      } catch (error) {
        if (!isStoreError(error) || (error.code !== "network" && error.code !== "timeout"))
          throw error;
        // oxlint-disable-next-line effecttsgo/global-timers -- The fetch adapter runs outside the Effect runtime.
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    return requestOnce(method, key, query);
  }

  return {
    maxKeyBytes: 1023 - Buffer.byteLength(prefix),
    async list(relative: string, delimiter?: "/") {
      const target = prefix + relative;
      if (!validPath(target)) throw new OssStoreError({ code: "config" });
      const results: string[] = [];
      const cursors = new Set<string>();
      let token = "";
      do {
        const query =
          (token ? `continuation-token=${encode(token)}&` : "") +
          (delimiter ? `delimiter=${encode(delimiter)}&` : "") +
          `encoding-type=url&list-type=2&prefix=${encode(target)}`;
        const page = parsePage((await read("GET", "", query)).toString(), delimiter);
        for (const key of page.keys) {
          if (!key.startsWith(target) || !validPath(key))
            throw new OssStoreError({ code: "response" });
          if (key !== prefix) results.push(key.slice(prefix.length));
        }
        token = page.next;
        if (cursors.has(token)) throw new OssStoreError({ code: "response" });
        if (token && cursors.size >= MAX_PAGES - 1) throw new OssStoreError({ code: "size" });
        cursors.add(token);
      } while (token);
      return results;
    },
    get: (key: string): Promise<Uint8Array> => read("GET", key),
    async put(key: string, data: Uint8Array) {
      if (data.byteLength > MAX_OBJECT) throw new OssStoreError({ code: "size" });
      // Versioned buckets ignore x-oss-forbid-overwrite. Check before sending immutable batches.
      try {
        await read("HEAD", key);
        throw new OssStoreError({ code: "conflict" });
      } catch (error) {
        if (!isStoreError(error) || error.code !== "notFound") throw error;
      }
      // An interrupted PUT may already have committed. Leave reconciliation to writeVerified.
      await requestOnce("PUT", key, "", data);
    },
    async delete(key: string) {
      const remove = async () => {
        try {
          await requestOnce("DELETE", key, "");
        } catch (error) {
          if (isStoreError(error) && error.code === "notFound") return;
          throw error;
        }
      };
      for (const delay of READ_RETRY_DELAYS_MS) {
        try {
          await remove();
          return;
        } catch (error) {
          if (!isStoreError(error) || (error.code !== "network" && error.code !== "timeout"))
            throw error;
          // oxlint-disable-next-line effecttsgo/global-timers -- The fetch adapter runs outside the Effect runtime.
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
      await remove();
    },
  };
}
