import type { CodeGoUsageInput, CodeGoUsageResult } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { readCodeGoKey } from "./CodeGoCredentials.ts";

const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const QUOTA_PER_USD = 500_000;
const Money = Schema.Struct({ quota: Schema.Int, usd: Schema.Finite });
const Label = Schema.String.check(Schema.isMaxLength(256));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Balance = Schema.Struct({
  success: Schema.Literal(true),
  data: Schema.Struct({
    wallet_available: Money,
    packs_available_sum: Money,
    total_available: Money,
    subscriptions: Schema.Array(
      Schema.Struct({
        id: Schema.Int,
        title: Label,
        available: Money,
        expires_at: Schema.NullOr(Schema.DateTimeUtcFromString),
      }),
    ).check(Schema.isMaxLength(500)),
  }),
});
const Log = Schema.Struct({
  id: Schema.Int,
  type: Schema.Int,
  created_at: Schema.DateTimeUtcFromString,
  model_name: Label,
  prompt_tokens: Count,
  completion_tokens: Count,
  cached_tokens: Count,
  cost: Money,
});
const Logs = Schema.Struct({
  success: Schema.Literal(true),
  data: Schema.Struct({
    quota_per_unit: Schema.optional(Schema.Literal(QUOTA_PER_USD)),
    items: Schema.Array(Log).check(Schema.isMaxLength(PAGE_SIZE)),
  }),
  meta: Schema.optional(Schema.Struct({ page: Count, total: Count, has_more: Schema.Boolean })),
});
const decodeBalance = Schema.decodeUnknownOption(Schema.fromJsonString(Balance));
const decodeLogs = Schema.decodeUnknownOption(Schema.fromJsonString(Logs));
const unavailable = { status: "unavailable" } as const;
const rateLimited = { status: "rateLimited" } as const;

function retryAt(header: string | undefined, now: number) {
  const until =
    header && /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header ?? "");
  return Number.isFinite(until) && until > now ? Math.min(until, now + 900_000) : now + 60_000;
}

export const makeReadCodeGoUsage = Effect.gen(function* () {
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const home = yield* HostProcess.HomeDirectory;
  const gates = { claude: yield* Semaphore.make(1), codex: yield* Semaphore.make(1) };
  const nextRead = { claude: 0, codex: 0 };

  return Effect.fn("UsageService.readCodeGoUsage")(
    function* ({ source }: CodeGoUsageInput): Effect.fn.Return<CodeGoUsageResult> {
      const now = yield* DateTime.now;
      if (DateTime.toEpochMillis(now) < nextRead[source]) return rateLimited;
      const credential = yield* Effect.tryPromise({
        try: () => readCodeGoKey(source, home),
        catch: () => unavailable,
      }).pipe(Effect.timeout("3 seconds"), Effect.option);
      if (Option.isNone(credential)) return unavailable;
      const key = credential.value;
      if (!key) return { status: "unconfigured" };
      // Both CLIs can share one key. Two six-request batches every seven seconds stay under 120/min.
      nextRead[source] = DateTime.toEpochMillis(now) + 7_000;
      const get = Effect.fn("CodeGoUsage.get")(
        function* <A>(
          path: "balance" | "logs",
          decode: (text: string) => Option.Option<A>,
          query: Record<string, string | number> = {},
        ) {
          const request = HttpClientRequest.get(
            `https://codegoai.com/api/open/v1/key/${path}`,
          ).pipe(HttpClientRequest.setUrlParams(query), HttpClientRequest.bearerToken(key));
          const response = yield* http.execute(request);
          if (response.status === 401 || response.status === 403)
            return { status: "unauthorized" } as const;
          if (response.status === 429) {
            nextRead[source] = Math.max(
              nextRead[source],
              retryAt(response.headers["retry-after"], yield* Clock.currentTimeMillis),
            );
            return rateLimited;
          }
          if (response.status !== 200) return unavailable;

          let bytes = 0;
          const text = yield* response.stream.pipe(
            Stream.takeWhile((chunk) => (bytes += chunk.byteLength) <= 1024 * 1024),
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (value, chunk) => value + chunk,
            ),
          );
          if (bytes > 1024 * 1024) return unavailable;
          const decoded = decode(text);
          return Option.isSome(decoded)
            ? ({ status: "ok", value: decoded.value } as const)
            : unavailable;
        },
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
        }),
        Effect.scoped,
        Effect.timeout("8 seconds"),
        Effect.orElseSucceed(() => unavailable),
      );

      const balance = yield* get("balance", decodeBalance);
      if (balance.status !== "ok") return balance;
      const { data } = balance.value;
      const checkedAt = DateTime.formatIso(now);
      const account = {
        status: "ok",
        checkedAt,
        walletUsd: data.wallet_available.usd,
        packsUsd: data.packs_available_sum.usd,
        totalUsd: data.total_available.usd,
        subscriptions: data.subscriptions.map((plan) => ({
          id: plan.id,
          title: plan.title.replaceAll(key, "•••"),
          availableUsd: plan.available.usd,
          expiresAt: plan.expires_at && DateTime.formatIso(plan.expires_at),
        })),
      } as const;

      const start = DateTime.subtract(now, { days: 7 });
      const rows = new Map<number, typeof Log.Type>();
      const noLogs = { ...account, logs: [], spentUsd: 0, truncated: false };
      let truncated = true;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const result = yield* get("logs", decodeLogs, {
          page,
          page_size: PAGE_SIZE,
          type: 2,
          start_time: DateTime.formatIso(start),
          end_time: checkedAt,
        });
        if (result.status !== "ok") {
          return { ...noLogs, logsError: result.status };
        }
        const {
          meta,
          data: { items },
        } = result.value;
        if (meta && meta.page !== page) break;
        const previousSize = rows.size;
        for (const log of items) {
          if (
            log.type === 2 &&
            DateTime.between(log.created_at, { minimum: start, maximum: now })
          ) {
            rows.set(log.id, log);
          }
        }
        if (!meta || !meta.has_more || rows.size === previousSize) {
          truncated = !meta || meta.has_more || rows.size !== meta.total;
          break;
        }
      }
      if (truncated && rows.size === 0) {
        return { ...noLogs, logsError: "unavailable" };
      }
      const entries = Array.from(rows.values()).sort(
        (a, b) => DateTime.toEpochMillis(b.created_at) - DateTime.toEpochMillis(a.created_at),
      );
      return {
        ...account,
        logsError: null,
        truncated,
        spentUsd: entries.reduce((sum, item) => sum + item.cost.quota, 0) / QUOTA_PER_USD,
        logs: entries.map((item) => ({
          id: item.id,
          createdAt: DateTime.formatIso(item.created_at),
          model: item.model_name.replaceAll(key, "•••"),
          inputTokens: item.prompt_tokens,
          outputTokens: item.completion_tokens,
          cachedTokens: item.cached_tokens,
          costUsd: item.cost.quota / QUOTA_PER_USD,
        })),
      };
    },
    (effect, { source }) =>
      effect.pipe(
        gates[source].withPermitsIfAvailable(1),
        Effect.map(Option.getOrElse(() => rateLimited)),
      ),
  );
});
