import { RegistryProvider } from "@effect/atom-react";
import { type CodeGoUsageResult, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { environmentCatalog } from "~/connection/catalog";
import { render } from "../../../test/render";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { primaryServerConfigAtom, serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { CodeGoUsage } from "./CodeGoUsage";

const environmentId = EnvironmentId.make("primary");
const time = "2026-12-18T12:00:00.000Z";
const snapshot = {
  status: "ok",
  checkedAt: time,
  walletUsd: 10,
  packsUsd: 6.99,
  totalUsd: 16.99,
  subscriptions: [
    { id: 3, title: "Monthly", availableUsd: 6.99, expiresAt: "2027-01-01T00:00:00.000Z" },
  ],
  logs: Array.from({ length: 11 }, (_, i) => ({
    id: i,
    model: `demo-model-${i + 1}`,
    createdAt: time,
    inputTokens: 123456,
    cachedTokens: 2500,
    outputTokens: 365,
    costUsd: 0.000002,
  })),
  spentUsd: 0.000022,
  truncated: true,
  logsError: null,
} satisfies CodeGoUsageResult;

function usage({ allowed = true, primary = true } = {}) {
  return (
    <RegistryProvider
      defaultIdleTTL={60_000}
      initialValues={[
        [
          environmentCatalog.catalogAtom,
          AsyncResult.success({ isReady: true, entries: new Map() }),
          { skipInitialRun: true },
        ],
        [primaryEnvironmentIdAtom, environmentId, { skipInitialRun: true }],
        [
          primaryServerConfigAtom,
          { environment: { capabilities: { codeGoUsage: true } } },
          { skipInitialRun: true },
        ],
        [
          environmentSession.sessionStateAtom(environmentId),
          AsyncResult.success({
            authenticated: true,
            permissions: ["diagnostics:read", ...(allowed ? ["providers:manage"] : [])],
          }),
          { skipInitialRun: true },
        ],
      ]}
    >
      <CodeGoUsage timestampFormat="24-hour" selectedEnvironmentIds={primary ? null : new Set()} />
    </RegistryProvider>
  );
}

it("only queries the chosen key on demand and clears billing data when switching, collapsing, or filtering out the primary environment", async () => {
  using rpc = vi
    .spyOn(serverEnvironment.getCodeGoUsage, "run")
    .mockReturnValue(Effect.succeed(snapshot));
  await using screen = await render(usage());
  const toggle = screen.getByRole("button", { name: /CodeGo/ });
  await toggle.click();
  const check = screen.getByRole("button", { name: "Check usage" });
  await expect.element(check).toBeDisabled();
  await screen.getByRole("button", { name: "Claude Code" }).click();
  expect(rpc).not.toHaveBeenCalled();
  await check.click();
  await expect.element(screen.getByText("$16.99")).toBeVisible();
  expect(rpc.mock.calls[0]?.[1]).toEqual({ environmentId, input: { source: "claude" } });
  await expect.element(screen.getByText("$0.000022")).toBeVisible();
  expect(screen.container.textContent).toContain("Partial spending for the 11 requests");
  await screen.getByRole("button", { name: "Next page" }).click();
  await expect.element(screen.getByText("demo-model-11")).toBeVisible();
  await screen.getByRole("button", { name: "Codex" }).click();
  expect(screen.container.textContent).not.toContain("$16.99");
  expect(rpc).toHaveBeenCalledOnce();
  await check.click();
  expect(rpc.mock.calls[1]?.[1]).toEqual({ environmentId, input: { source: "codex" } });
  await expect.element(screen.getByText("$16.99")).toBeVisible();
  await toggle.click();
  await toggle.click();
  await expect.element(check).toBeDisabled();
  expect(screen.container.textContent).not.toContain("$16.99");
  await screen.rerender(usage({ primary: false }));
  expect(toggle.query()).toBeNull();
});

it("hides the billing query without permission to use the host provider credentials", async () => {
  await using screen = await render(usage({ allowed: false }));
  expect(screen.getByRole("button", { name: /CodeGo/ }).query()).toBeNull();
});

it("keeps the account balance but never reports zero spending when request history fails", async () => {
  using _rpc = vi.spyOn(serverEnvironment.getCodeGoUsage, "run").mockReturnValue(
    Effect.succeed<CodeGoUsageResult>({
      ...snapshot,
      logs: [],
      spentUsd: 0,
      truncated: false,
      logsError: "rateLimited",
    }),
  );
  await using screen = await render(usage());
  await screen.getByRole("button", { name: /CodeGo/ }).click();
  await screen.getByRole("button", { name: "Codex" }).click();
  await screen.getByRole("button", { name: "Check usage" }).click();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.container.textContent).toContain("$16.99");
  expect(screen.container.textContent).not.toContain("$0.00");
  expect(screen.container.textContent).not.toContain("No charges");
});
