import { CodexWriterPreflightError, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { codexWriterPreflight } from "../../state/codexWriter";
import { ChatBannerLane } from "./ChatBannerLane";
import { isThreadErrorBannerDismissedForSession } from "./ThreadErrorBanner";

const props = {
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make("chat-a"),
  providerStatus: null,
  providerStatusDismissalKey: null,
  onOpenProviderSetup: vi.fn(),
  threadError: "This conversation is open in another Codex client, such as the Codex app.",
  threadErrorClass: null,
  threadErrorCode: null,
  threadErrorBannerKey: "chat-a-run-one",
  setThreadErrorBannerDismissTick: vi.fn(),
} as const;
const button = (name: string) => page.getByRole("button", { name, exact: true });

it("replaces a legacy Codex failure, distinguishes unknown from available and never resends", async () => {
  using check = vi
    .spyOn(codexWriterPreflight, "run")
    .mockReturnValueOnce(Effect.fail(new CodexWriterPreflightError()))
    .mockReturnValueOnce(Effect.succeed({ status: "available" }));
  const copy = vi.fn(async () => {});
  const dismiss = vi.fn();
  await using _screen = await render(
    <ChatBannerLane {...props} setThreadError={dismiss} codexWriter={{ canOperate: true, copy }} />,
  );
  expect(check).not.toHaveBeenCalled();
  await expect.element(page.getByText(props.threadError)).not.toBeInTheDocument();
  await button("Check again").click();
  await expect.element(page.getByText("Couldn't check availability. Try again.")).toBeVisible();
  expect(check.mock.lastCall?.[1]).toEqual({
    environmentId: props.environmentId,
    input: { threadId: props.threadId },
  });
  expect(dismiss).not.toHaveBeenCalled();
  await button("Check again").click();
  await vi.waitFor(() => expect(dismiss).toHaveBeenCalledWith(props.threadId, null));
  expect(isThreadErrorBannerDismissedForSession(props.threadErrorBannerKey)).toBe(true);
  expect(copy).not.toHaveBeenCalled();
});

it("offers one explicit copy at a time and keeps other providers' errors unchanged", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _restore = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(390, 844);
  const result = Promise.withResolvers<void>();
  const copy = vi.fn(() => result.promise);
  const error = {
    ...props,
    threadError: "thread opaque-id already has an active writer",
    threadErrorBannerKey: "chat-a-run-two",
    setThreadError: vi.fn(),
  };
  await using screen = await render(<ChatBannerLane {...error} codexWriter={null} />);
  await expect.element(page.getByText(error.threadError)).toBeVisible();
  await expect.element(button("Copy and continue")).not.toBeInTheDocument();
  await screen.rerender(<ChatBannerLane {...error} codexWriter={{ canOperate: true, copy }} />);
  await expect.element(button("Copy and continue")).toBeVisible();
  expect(button("Copy and continue").element().getBoundingClientRect().right).toBeLessThanOrEqual(
    window.innerWidth,
  );
  await button("Copy and continue").click();
  await expect.element(button("Copying…")).toBeDisabled();
  await expect.element(button("Check again")).toBeDisabled();
  expect(copy).toHaveBeenCalledOnce();
  result.resolve();
  await expect.element(button("Copy and continue")).toBeEnabled();
  expect(error.setThreadError).not.toHaveBeenCalled();
  await screen.rerender(
    <ChatBannerLane
      {...error}
      threadError="Provider failed"
      threadErrorCode="thread_in_use"
      codexWriter={{ canOperate: false, copy }}
    />,
  );
  await expect.element(button("Copy and continue")).toBeDisabled();
  await expect.element(button("Check again")).toBeDisabled();
});
