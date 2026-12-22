import type { CodeGoUsageInput, CodeGoUsageResult, EnvironmentId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { formatCount } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, WalletIcon } from "lucide-react";
import { useState } from "react";

import { useCodeGoUsage } from "../../state/useCodeGoUsage";
import { parseTimestampDate, resolveHour12 } from "../../timestampFormat";
import { SettingsGroup } from "../settings/SettingsGroup";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { PROVIDER_PRESENTATION } from "./usageProviders";

type ReadUsage = NonNullable<ReturnType<typeof useCodeGoUsage>>;
type Snapshot = Extract<CodeGoUsageResult, { status: "ok" }>;
const PAGE_SIZE = 10;

export function CodeGoUsage({
  selectedEnvironmentIds,
  timestampFormat,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly timestampFormat: TimestampFormat;
}) {
  const read = useCodeGoUsage(selectedEnvironmentIds);
  if (!read) return null;
  return (
    <Collapsible render={<SettingsGroup />}>
      <CollapsibleTrigger className="group flex min-h-11 w-full items-center gap-2 rounded-xl px-4 py-2 text-start text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <WalletIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <T>CodeGo balance and spending</T>
        <ChevronRightIcon
          aria-hidden
          className="ms-auto size-4 shrink-0 text-muted-foreground group-data-panel-open:rotate-90"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        <CodeGoControls read={read} timestampFormat={timestampFormat} />
      </CollapsiblePanel>
    </Collapsible>
  );
}

function CodeGoControls({
  read,
  timestampFormat,
}: {
  readonly read: ReadUsage;
  readonly timestampFormat: TimestampFormat;
}) {
  const gt = useGT();
  const [source, setSource] = useState<CodeGoUsageInput["source"] | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-3 p-4">
      <p className="min-w-0 grow basis-72 text-xs text-muted-foreground">
        <T>
          Choose an app to query CodeGo with its current API key from CC Switch on the primary
          environment.
        </T>
      </p>
      <ToggleGroup
        aria-label={gt`API key source`}
        value={source ? [source] : []}
        onValueChange={([next]) => {
          if (next === "claude" || next === "codex") setSource(next);
        }}
      >
        <Toggle value="claude">{PROVIDER_PRESENTATION.claude.label}</Toggle>
        <Toggle value="codex">{PROVIDER_PRESENTATION.codex.label}</Toggle>
      </ToggleGroup>
      <CodeGoQuery key={source} source={source} read={read} timestampFormat={timestampFormat} />
    </div>
  );
}

function CodeGoQuery({
  source,
  read,
  timestampFormat,
}: {
  readonly source: CodeGoUsageInput["source"] | null;
  readonly read: ReadUsage;
  readonly timestampFormat: TimestampFormat;
}) {
  const gt = useGT();
  const [result, setResult] = useState<CodeGoUsageResult | "loading" | null>(null);
  const loading = result === "loading";
  const query = async () => {
    if (!source || loading) return;
    setResult("loading");
    setResult(await read({ source }));
  };
  return (
    <>
      <Button
        size="compact"
        variant="outline"
        disabled={!source || loading}
        aria-busy={loading}
        onClick={() => void query()}
      >
        {loading ? gt`Checking…` : result ? gt`Refresh` : gt`Check usage`}
      </Button>
      {result && !loading ? (
        result.status === "ok" ? (
          <CodeGoDetails key={result.checkedAt} data={result} timestampFormat={timestampFormat} />
        ) : (
          <CodeGoError status={result.status} />
        )
      ) : null}
    </>
  );
}

function CodeGoError({ status }: { readonly status: Exclude<CodeGoUsageResult["status"], "ok"> }) {
  const gt = useGT();
  const message = {
    unconfigured: gt`No CodeGo key found. Select a CodeGo provider for this app in CC Switch and try again.`,
    unauthorized: gt`CodeGo rejected this API key. Check the key in CC Switch.`,
    rateLimited: gt`Too many requests. Try again later.`,
    unavailable: gt`Could not load CodeGo data. Try again later.`,
  };
  return (
    <p role="alert" className="w-full text-xs text-warning-foreground">
      {message[status]}
    </p>
  );
}

function CodeGoDetails({
  data,
  timestampFormat,
}: {
  readonly data: Snapshot;
  readonly timestampFormat: TimestampFormat;
}) {
  const gt = useGT();
  const locale = useLocale();
  const usd = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
  const dateTime = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "medium",
    hour12: resolveHour12(timestampFormat),
  });
  const timestamp = (value: string) => {
    const parsed = parseTimestampDate(value);
    return parsed ? dateTime.format(parsed) : gt`Unknown`;
  };
  const [page, setPage] = useState(0);
  const logsError =
    data.logsError ?? (data.truncated && data.logs.length === 0 ? "unavailable" : null);
  const count = Math.ceil(data.logs.length / PAGE_SIZE);
  const rows = data.logs.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  return (
    <div className="@container flex w-full min-w-0 flex-col gap-3 border-t border-border/60 pt-3 text-xs tabular-nums">
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <h3 className="text-sm font-medium">
          <T>Account balance</T>
        </h3>
        <span className="text-muted-foreground">
          {gt`Checked ${{ time: timestamp(data.checkedAt) }}`}
        </span>
      </div>
      <dl className="flex flex-wrap gap-x-3 gap-y-2">
        {[
          { label: gt`Available total`, value: data.totalUsd },
          { label: gt`Wallet`, value: data.walletUsd },
          { label: gt`Plans and credit packs`, value: data.packsUsd },
        ].map(({ label, value }) => (
          <div key={label} className="min-w-0 grow basis-auto @lg:basis-0">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="text-sm font-medium wrap-anywhere @lg:text-base">{usd.format(value)}</dd>
          </div>
        ))}
      </dl>
      {data.subscriptions.length > 0 ? (
        <ul className="space-y-1.5">
          {data.subscriptions.map((plan) => (
            <li key={plan.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <span className="min-w-0 wrap-anywhere">{plan.title}</span>
              <span className="text-muted-foreground">
                {plan.expiresAt
                  ? gt`Expires ${{ time: timestamp(plan.expiresAt) }}`
                  : gt`No expiration`}
              </span>
              <span className="ms-auto font-medium">{usd.format(plan.availableUsd)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 border-t border-border/60 pt-3">
        <h3 className="text-sm font-medium">
          <T>Current key · Last 7 days</T>
        </h3>
        {logsError ? null : (
          <>
            <span className="text-base font-medium">{usd.format(data.spentUsd)}</span>
            <p
              className={
                data.truncated ? "w-full text-warning-foreground" : "w-full text-muted-foreground"
              }
            >
              {data.truncated
                ? gt`Partial spending for the ${{ count: data.logs.length }} requests shown, before refunds.`
                : gt`Charges before refunds, across all apps using this key.`}
            </p>
          </>
        )}
      </div>
      {logsError ? (
        <CodeGoError status={logsError} />
      ) : rows.length === 0 ? (
        <p className="text-muted-foreground">
          <T>No charges in the last 7 days.</T>
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="font-medium">
              <T>Request details</T>
            </h4>
            {count > 1 ? (
              <div className="flex items-center gap-2">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Previous page`}
                  disabled={page === 0}
                  onClick={() => setPage(page - 1)}
                >
                  <ChevronLeftIcon aria-hidden />
                </Button>
                <span aria-live="polite">
                  {gt`Page ${{ page: String(page + 1) }} of ${{ count: String(count) }}`}
                </span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Next page`}
                  disabled={page + 1 === count}
                  onClick={() => setPage(page + 1)}
                >
                  <ChevronRightIcon aria-hidden />
                </Button>
              </div>
            ) : null}
          </div>
          <ul className="divide-y divide-border/50">
            {rows.map((log) => (
              <li
                key={log.id}
                className="group/log grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 py-2 first:pt-0 last:pb-0 @2xl:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_7rem]"
              >
                <div className="min-w-0">
                  <p className="font-medium wrap-anywhere">{log.model}</p>
                  <time dateTime={log.createdAt} className="text-muted-foreground">
                    {timestamp(log.createdAt)}
                  </time>
                </div>
                <dl className="col-span-full row-start-2 grid grid-cols-3 gap-2 @2xl:col-auto @2xl:row-auto @2xl:text-end">
                  {[
                    { label: gt`Input tokens`, value: log.inputTokens },
                    { label: gt`Output tokens`, value: log.outputTokens },
                    { label: gt`Cached input`, value: log.cachedTokens },
                  ].map(({ label, value }) => (
                    <div key={label} className="wrap-anywhere">
                      <dt className="text-muted-foreground @2xl:group-not-first/log:sr-only">
                        {label}
                      </dt>
                      <dd>{formatCount(value, locale)}</dd>
                    </div>
                  ))}
                </dl>
                <span className="text-end font-medium">{usd.format(log.costUsd)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
