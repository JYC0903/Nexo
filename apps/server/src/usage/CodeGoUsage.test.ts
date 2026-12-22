import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CodeGoUsageResult } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient } from "effect/http";
import { vi } from "vite-plus/test";

import { makeReadCodeGoUsage } from "./CodeGoUsage.ts";

const now = "2026-12-18T06:00:00.000Z";
const isCodeGoUsageResult = Schema.is(CodeGoUsageResult);
const source = "claude";
const setup = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(now));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(path.join(home, ".cc-switch"));
  using db = new NodeSqlite.DatabaseSync(path.join(home, ".cc-switch", "cc-switch.db"));
  db.exec("CREATE TABLE providers (app_type TEXT, settings_config TEXT, is_current INTEGER)");
  db.prepare("INSERT INTO providers VALUES ('claude', ?, 1)").run(
    JSON.stringify({
      env: { ANTHROPIC_BASE_URL: "https://codegoai.com", ANTHROPIC_API_KEY: "sk-fixture" },
    }),
  );
  return yield* makeReadCodeGoUsage.pipe(Effect.provideService(HostProcess.HomeDirectory, home));
}).pipe(Effect.provide(NodeServices.layer));

const money = (quota: number) => ({ quota, usd: quota / 500_000 });
const balance = {
  success: true,
  data: {
    wallet_available: money(500_000),
    packs_available_sum: money(100_000),
    total_available: money(600_000),
    subscriptions: [{ id: 4, title: "Pack", available: money(100_000), expires_at: null }],
  },
};
const entry = (id: number) => ({
  id,
  type: 2,
  created_at: now,
  model_name: "fixture",
  prompt_tokens: 1,
  completion_tokens: 2,
  cached_tokens: 0,
  cost: money(3),
  token_name: "private",
  request_id: "private",
});
const logs = (page: number, items: Array<ReturnType<typeof entry>>, total: number, more: boolean) =>
  Response.json({ success: true, data: { items }, meta: { page, total, has_more: more } });

it.effect(
  "uses a fixed read-only origin and time window, counts each charge once and only returns display fields",
  () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(balance))
      .mockResolvedValueOnce(
        logs(
          1,
          [
            { ...entry(1), created_at: "2026-12-17T07:00:00Z" },
            { ...entry(3), type: 6 },
            { ...entry(4), created_at: "2026-12-10T06:00:00Z" },
          ],
          2,
          true,
        ),
      )
      .mockResolvedValueOnce(
        logs(
          2,
          [
            { ...entry(1), created_at: "2026-12-17T07:00:00Z" },
            { ...entry(2), model_name: "sk-fixture" },
          ],
          2,
          false,
        ),
      );
    return Effect.gen(function* () {
      const read = yield* setup;
      expect(yield* read({ source: "codex" })).toEqual({ status: "unconfigured" });
      const result = yield* read({ source });
      expect(isCodeGoUsageResult(result)).toBe(true);
      expect(result).toMatchObject({
        status: "ok",
        checkedAt: now,
        totalUsd: 1.2,
        walletUsd: 1,
        packsUsd: 0.2,
        subscriptions: [{ id: 4, title: "Pack", availableUsd: 0.2, expiresAt: null }],
        logs: [
          { id: 2, inputTokens: 1, outputTokens: 2, cachedTokens: 0, costUsd: 0.000006 },
          { id: 1 },
        ],
        spentUsd: 0.000012,
        truncated: false,
        logsError: null,
      });
      expect(JSON.stringify(result)).not.toMatch(/sk-fixture|private/);
      expect(upstream).toHaveBeenCalledTimes(3);
      for (const [index, [input, init]] of upstream.mock.calls.entries()) {
        const url = new URL(String(input));
        expect(url.origin + url.pathname).toBe(
          `https://codegoai.com/api/open/v1/key/${index === 0 ? "balance" : "logs"}`,
        );
        expect(init).toMatchObject({ method: "GET", redirect: "error", credentials: "omit" });
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-fixture");
        expect(Object.fromEntries(url.searchParams)).toEqual(
          index === 0
            ? {}
            : {
                type: "2",
                page_size: "100",
                page: String(index),
                start_time: "2026-12-11T06:00:00.000Z",
                end_time: now,
              },
        );
      }
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
  },
);

it.effect("bounds pagination and distinguishes partial spending from an empty period", () => {
  const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(balance));
  for (let page = 1; page <= 5; page++) {
    upstream.mockResolvedValueOnce(logs(page, [entry(page)], 6, true));
  }
  upstream
    .mockResolvedValueOnce(
      Response.json({ ...balance, data: { ...balance.data, subscriptions: [] } }),
    )
    .mockResolvedValueOnce(logs(1, [], 0, false))
    .mockResolvedValueOnce(Response.json(balance))
    .mockResolvedValueOnce(logs(1, [], 1, false))
    .mockResolvedValueOnce(Response.json(balance))
    .mockResolvedValueOnce(Response.json({ success: true, data: { items: [] } }));
  return Effect.gen(function* () {
    const read = yield* setup;
    expect(yield* read({ source })).toMatchObject({
      status: "ok",
      truncated: true,
      spentUsd: 0.00003,
    });
    expect(yield* read({ source })).toEqual({ status: "rateLimited" });
    expect(upstream).toHaveBeenCalledTimes(6);
    yield* TestClock.adjust("7 seconds");
    expect(yield* read({ source })).toMatchObject({
      status: "ok",
      subscriptions: [],
      logs: [],
      spentUsd: 0,
      truncated: false,
      logsError: null,
    });
    yield* TestClock.adjust("7 seconds");
    expect(yield* read({ source })).toMatchObject({ status: "ok", logsError: "unavailable" });
    yield* TestClock.adjust("7 seconds");
    expect(yield* read({ source })).toMatchObject({ status: "ok", logsError: "unavailable" });
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, upstream),
  );
});

it.effect(
  "keeps the balance after throttled logs and observes Retry-After without exposing upstream errors",
  () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(balance))
      .mockResolvedValueOnce(
        new Response("sk-fixture", { status: 429, headers: { "retry-after": "20" } }),
      )
      .mockResolvedValueOnce(new Response("sk-fixture", { status: 401 }))
      .mockResolvedValueOnce(new Response(" ".repeat(1024 * 1024) + JSON.stringify(balance)));
    return Effect.gen(function* () {
      const read = yield* setup;
      expect(yield* read({ source })).toMatchObject({
        status: "ok",
        walletUsd: 1,
        logsError: "rateLimited",
      });
      yield* TestClock.adjust("19 seconds");
      expect(yield* read({ source })).toEqual({ status: "rateLimited" });
      expect(upstream).toHaveBeenCalledTimes(2);
      yield* TestClock.adjust("1 second");
      expect(yield* read({ source })).toEqual({ status: "unauthorized" });
      yield* TestClock.adjust("7 seconds");
      expect(yield* read({ source })).toEqual({ status: "unavailable" });
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
  },
);

it.effect("refuses overlapping requests and releases the gate after timeout", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const client = HttpClient.make(() =>
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    );
    const read = yield* setup.pipe(Effect.provideService(HttpClient.HttpClient, client));
    const request = yield* read({ source }).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("7 seconds");
    expect(yield* read({ source })).toEqual({ status: "rateLimited" });
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(request)).toEqual({ status: "unavailable" });
  }),
);
