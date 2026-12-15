import {
  EnvironmentId,
  MemoryError,
  type MemoryItem,
  type MemorySnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { manageMemory } from "../../state/memory";
import { MemoryCenter } from "./MemoryCenter";

const project = {
  environmentId: EnvironmentId.make("dev"),
  projectId: ProjectId.make("nexo"),
  projectName: "Nexo",
  threadId: ThreadId.make("main"),
  onOpenThread: vi.fn(),
};

const saved: MemoryItem = {
  id: "old",
  text: "Compile the server with Node.",
  pinned: false,
  scope: "project",
  status: "active",
  revision: 2,
  createdAt: "2026-10-01T14:00:00Z",
  updatedAt: "2026-11-01T14:00:00Z",
  sourceThreadId: null,
  sourceMessageId: null,
  conflictId: null,
};
const candidate: MemoryItem = {
  ...saved,
  id: "suggestion",
  text: "Compile the server with Bun.",
  status: "pending",
  sourceThreadId: "source",
  sourceMessageId: "user-input",
  conflictId: saved.id,
};

function snapshot(...items: MemoryItem[]): MemorySnapshot {
  return { items, preview: [], capture: true, recall: false, truncated: false };
}

const button = (name: string) => page.getByRole("button", { name, exact: true });

it("checks the conflicting original, preserves edits on failure and requires explicit replacement", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _restore = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  using rpc = vi
    .spyOn(manageMemory, "run")
    .mockReturnValueOnce(Effect.succeed(snapshot(candidate, saved)))
    .mockReturnValueOnce(Effect.fail(new MemoryError({ reason: "sensitive" })))
    .mockReturnValueOnce(
      Effect.succeed(
        snapshot({
          ...candidate,
          text: "Use Bun 1.3",
          status: "active",
          revision: 3,
          conflictId: null,
        }),
      ),
    );
  await using screen = await render(<MemoryCenter {...project} />);
  expect(rpc).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Memory center" }).click();
  await expect.element(button("Review suggestion")).toBeVisible();
  await button("Review suggestion").click();
  await expect.element(page.getByText(saved.text)).toBeVisible();
  expect(rpc).toHaveBeenCalledTimes(1);
  const text = page.getByRole("textbox", { name: "Memory text" });
  await text.fill("Use a secret");
  await button("Replace existing memory").click();
  await expect
    .element(page.getByRole("alert").getByText("This looks like a secret.", { exact: false }))
    .toBeVisible();
  await expect.element(text).toHaveValue("Use a secret");
  await text.fill("Use Bun 1.3");
  await button("Replace existing memory").click();
  await expect.element(page.getByText("Use Bun 1.3")).toBeVisible();
  expect(rpc.mock.lastCall?.[1].input).toEqual({
    projectId: project.projectId,
    threadId: project.threadId,
    action: {
      type: "approve",
      id: candidate.id,
      revision: 2,
      replace: true,
      text: "Use Bun 1.3",
      pinned: false,
    },
  });
  await button("Source thread").click();
  expect(project.onOpenThread).toHaveBeenCalledWith("source");
});

it("previews a draft without sending a thread id, and exports only filtered active memories in the selected scope on a phone", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _restore = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(390, 844);
  const data = snapshot(
    saved,
    candidate,
    { ...saved, id: "ignored", text: "No builds." },
    { ...saved, id: "oldest", status: "expired", text: "Compile on the host." },
    { ...saved, id: "global", scope: "global", text: "Compile with warnings." },
  );
  using rpc = vi
    .spyOn(manageMemory, "run")
    .mockReturnValueOnce(Effect.succeed(data))
    .mockReturnValueOnce(Effect.succeed({ ...data, preview: [saved.id] }));
  await using screen = await render(<MemoryCenter {...project} threadId={null} />);
  await screen.getByRole("button", { name: "Memory center" }).click();
  const search = page.getByRole("textbox", { name: "Search memories" });
  await search.fill("Compile");
  await expect.element(button("Choose a scope to export")).toBeDisabled();
  const scope = page.getByRole("combobox", { name: "Memory scope" });
  await scope.click();
  await expect.element(page.getByRole("option", { name: "This thread" })).not.toBeInTheDocument();
  await page.getByRole("option", { name: "This project" }).click();
  using download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  using url = vi.spyOn(URL, "createObjectURL");
  const exportButton = button("Export saved results as Markdown");
  await exportButton.click();
  expect(download).toHaveBeenCalledOnce();
  const blob = url.mock.lastCall?.[0];
  expect(blob instanceof Blob && (await blob.text())).toBe(
    "# This project\n\n    Compile the server with Node.\n",
  );
  expect(exportButton.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    window.innerWidth,
  );
  button("Preview recall").element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Back to memories")).toBeVisible();
  await expect.element(page.getByText(saved.text)).toBeVisible();
  await expect.element(page.getByText(candidate.text)).not.toBeInTheDocument();
  expect(rpc.mock.lastCall?.[1].input).toEqual({
    projectId: project.projectId,
    action: { type: "preview", query: "Compile" },
  });
});

it("keeps recall opt-in independent of suggestions and requires confirmation before expiring a pinned thread note", async () => {
  const note: MemoryItem = { ...saved, scope: "thread", text: "Use SQLite", pinned: true };
  const initial = { ...snapshot(), capture: false };
  const settings = { ...initial, recall: true };
  using rpc = vi
    .spyOn(manageMemory, "run")
    .mockReturnValueOnce(Effect.succeed(initial))
    .mockReturnValueOnce(Effect.succeed(settings))
    .mockReturnValueOnce(Effect.succeed({ ...settings, items: [note] }))
    .mockReturnValueOnce(Effect.succeed({ ...settings, items: [{ ...note, status: "expired" }] }));
  await using screen = await render(<MemoryCenter {...project} />);
  await screen.getByRole("button", { name: "Memory center" }).click();
  const recall = page.getByRole("switch", { name: "Automatic recall" });
  await recall.click();
  await expect.element(recall).toBeChecked();
  expect(rpc.mock.lastCall?.[1].input.action).toEqual({
    type: "settings",
    capture: false,
    recall: true,
  });
  await button("Add memory").click();
  await page.getByRole("combobox", { name: "Memory scope" }).click();
  await page.getByRole("option", { name: "This thread" }).click();
  await page.getByRole("textbox", { name: "Memory text" }).fill("  Use SQLite  ");
  await page.getByRole("switch", { name: "Prioritize this memory during recall" }).click();
  await button("Save").click();
  await expect.element(page.getByText(note.text)).toBeVisible();
  expect(rpc.mock.lastCall?.[1].input.action).toEqual({
    type: "create",
    scope: "thread",
    text: "Use SQLite",
    pinned: true,
  });
  await button("Mark expired").click();
  await button("Cancel").click();
  expect(rpc).toHaveBeenCalledTimes(3);
  await button("Mark expired").click();
  await button("Mark expired").click();
  await expect.element(button("Show expired")).toBeVisible();
  await button("Show expired").click();
  await expect.element(page.getByText(note.text)).toBeVisible();
  await expect.element(button("Edit memory")).not.toBeInTheDocument();
});
