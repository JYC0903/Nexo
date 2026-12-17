import { RegistryProvider } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  OssSyncError,
  type OssSyncSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AsyncResult } from "effect/reactivity";
import { environmentCatalog } from "~/connection/catalog";
import { environmentSession } from "~/state/session";
import { confirmDialogsFor } from "~/confirmDialog";
import { ossSync } from "~/state/ossSync";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentProjects } from "~/state/projects";
import { environmentThreadShells } from "~/state/threads";
import { act, render, type Screen } from "../../../test/render";
import "~/index.css";
import { OssSyncSettings } from "./OssSyncSettings";

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("office");
const threadId = ThreadId.make("report");
const syncId = "a".repeat(32);
const time = "2026-12-01T10:00:00Z";
const location = {
  bucket: "private-bucket",
  region: "cn-hangzhou",
  prefix: "nexo-sync/",
  endpoint: "",
};
const scope = { projectId, memory: false, auto: false, directories: [] };
const binding = { ...scope, threadId, syncId, lastSync: time, lastError: null };
const thread = {
  environmentId,
  id: threadId,
  projectId,
  title: "Local report",
  updatedAt: time,
  archivedAt: null,
  lineage: {},
};
const preview = { messages: 4, memories: 1, files: 2, bytes: 2048, gitMismatch: true };

function success(overrides: Partial<OssSyncSnapshot> = {}) {
  return Effect.succeed<OssSyncSnapshot>({
    config: location,
    bindings: [],
    preview: null,
    cloud: null,
    result: "ok",
    ...overrides,
  });
}

function settings({ allowed = true, files = true } = {}) {
  return (
    <RegistryProvider
      defaultIdleTTL={60_000}
      initialValues={[
        [
          environmentCatalog.catalogAtom,
          AsyncResult.success({ isReady: true, entries: new Map() }),
          { skipInitialRun: true },
        ],
        [localEnvironmentIdAtom, environmentId],
        [
          environmentSession.sessionStateAtom(environmentId),
          AsyncResult.success({
            authenticated: true,
            permissions: [
              "settings:write",
              ...(allowed ? ["orchestration:operate"] : []),
              ...(files ? ["filesystem:read", "filesystem:write"] : []),
            ],
          }),
          { skipInitialRun: true },
        ],
        [
          environmentProjects.projectsAtom,
          [
            { environmentId, id: projectId, title: "Office", workspaceRoot: "/work" },
            {
              environmentId: "remote",
              id: projectId,
              title: "Other machine",
              workspaceRoot: "/remote",
            },
          ],
          { skipInitialRun: true },
        ],
        [
          environmentThreadShells.quietThreadShellsAtom,
          [
            thread,
            {
              ...thread,
              id: "child",
              title: "Subagent",
              lineage: { relationshipToParent: "subagent" },
            },
          ],
          { skipInitialRun: true },
        ],
      ]}
    >
      <OssSyncSettings />
    </RegistryProvider>
  );
}

async function chooseProject(screen: Screen) {
  await screen.getByRole("combobox", { name: "Local project" }).click();
  expect(page.getByText("Other machine", { exact: false }).query()).toBeNull();
  await page.getByRole("option", { name: /Office/ }).click();
}

async function confirmAction(screen: Screen, name: string) {
  const dialogs = confirmDialogsFor(window);
  const unsubscribe = dialogs.subscribe(() => {});
  try {
    await screen.getByRole("button", { name }).click();
    const shown = dialogs.read();
    expect(shown.status).toBe("confirming");
    await act(() => dialogs.respond(shown, true));
  } finally {
    unsubscribe();
  }
}

it("does not request a snapshot or show credentials without permission", async () => {
  using rpc = vi.spyOn(ossSync, "run");
  await using screen = await render(settings({ allowed: false }));
  expect(screen.container.textContent).toContain("requires permission");
  expect(rpc).not.toHaveBeenCalled();
  expect(screen.container.querySelector("input")).toBeNull();
});

it("keeps test separate from save, requires backup and discards all secret fields after saving", async () => {
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success({ config: null }))
    .mockReturnValueOnce(success({ config: null }))
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ config: null }));
  await using screen = await render(settings());
  const button = (name: string) => screen.getByRole("button", { name });
  await screen.getByLabelText("Bucket name").fill(location.bucket);
  await screen.getByLabelText("RAM AccessKey ID").fill("demo-id");
  await screen.getByLabelText("RAM AccessKey Secret").fill("demo_secret");
  await button("Generate recovery key").click();
  const key = (screen.getByLabelText("Recovery key", { exact: true }).element() as HTMLInputElement)
    .value;
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(screen.container.textContent).not.toContain(key);
  await expect.element(button("Save configuration")).toBeDisabled();
  await button("Test connection").click();
  const config = {
    ...location,
    accessKeyId: "demo-id",
    accessKeySecret: "demo_secret",
    recoveryKey: "",
  };
  expect(rpc.mock.calls.at(-1)?.[1]).toEqual({ environmentId, input: { type: "test", config } });
  await screen.getByRole("checkbox").click();
  await button("Save configuration").click();
  expect(rpc.mock.calls.at(-1)?.[1]).toEqual({
    environmentId,
    input: { type: "save", config: { ...config, recoveryKey: key } },
  });
  await button("Edit").click();
  for (const label of ["RAM AccessKey ID", "RAM AccessKey Secret", "Recovery key"]) {
    await expect.element(screen.getByLabelText(label, { exact: true })).toHaveValue("");
  }
  await screen.getByLabelText("HTTPS endpoint (optional)").fill("oss.example.test");
  await expect.element(button("Test connection")).toBeDisabled();
  await screen.getByLabelText("RAM AccessKey ID").fill("new-id");
  await screen.getByLabelText("RAM AccessKey Secret").fill("new-secret");
  await expect.element(button("Save configuration")).toBeEnabled();
  await screen.getByLabelText("Object prefix").fill("private/");
  await expect.element(button("Save configuration")).toBeDisabled();
  await button("Cancel").click();
  await confirmAction(screen, "Clear configuration");
  expect(rpc.mock.calls.at(-1)?.[1]).toEqual({ environmentId, input: { type: "clear" } });
  await expect.element(screen.getByLabelText("Bucket name")).toHaveValue("");
});

it("previews a local upload, then requires another preview when options change", async () => {
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ preview }))
    .mockReturnValueOnce(success({ preview }))
    .mockReturnValueOnce(success({ bindings: [binding], result: "uploaded" }));
  await using screen = await render(settings());
  await chooseProject(screen);
  expect(screen.getByText("Subagent").query()).toBeNull();
  await screen.getByText("Local report").click();
  const showPreview = screen.getByRole("button", { name: "Preview sync" });
  await showPreview.click();
  expect(rpc.mock.calls.at(-1)?.[1]).toEqual({
    environmentId,
    input: { type: "preview", target: { ...scope, threadId } },
  });
  expect(screen.container.textContent).toContain("Git revisions differ");
  await screen
    .getByRole("textbox", { name: /Files and folders/ })
    .fill("reports\n output/work.pdf ");
  await screen
    .getByRole("switch", { name: "Include confirmed project and thread memories" })
    .click();
  await screen.getByRole("switch", { name: "Automatic sync" }).click();
  await showPreview.click();
  await screen.getByRole("button", { name: "Upload thread" }).click();
  expect(rpc.mock.calls.at(-1)?.[1]).toEqual({
    environmentId,
    input: {
      type: "sync",
      target: {
        projectId,
        threadId,
        directories: ["reports", "output/work.pdf"],
        auto: true,
        memory: true,
      },
    },
  });
  expect(screen.container.textContent).toContain("Uploaded to OSS");
});

it("blocks file sync without file permissions or when the path list is too long", async () => {
  using rpc = vi.spyOn(ossSync, "run").mockReturnValue(success());
  await using screen = await render(settings({ files: false }));
  await chooseProject(screen);
  await screen.getByText("Local report").click();
  const paths = screen.getByRole("textbox", { name: /Files and folders/ });
  const showPreview = screen.getByRole("button", { name: "Preview sync" });
  await paths.fill("reports");
  await expect.element(showPreview).toBeDisabled();
  expect(screen.container.textContent).toContain("requires permission to read and write");
  await paths.fill("x".repeat(513));
  await expect.element(showPreview).toBeDisabled();
  await paths.fill("");
  await expect.element(showPreview).toBeEnabled();
  expect(rpc).toHaveBeenCalledOnce();
});

it("imports only after preview, then sends both IDs for the link and confirms unlinking", async () => {
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(
      success({
        cloud: [{ syncId, title: "Cloud report", messages: 4, files: 2, updatedAt: time }],
      }),
    )
    .mockReturnValueOnce(success({ preview }))
    .mockReturnValueOnce(success({ bindings: [binding], result: "downloaded" }))
    .mockReturnValueOnce(success({ bindings: [binding], preview }))
    .mockReturnValueOnce(success({ bindings: [binding], result: "branched" }))
    .mockReturnValueOnce(success());
  await using screen = await render(settings());
  const button = (name: string) => screen.getByRole("button", { name });
  await chooseProject(screen);
  expect(rpc).toHaveBeenCalledOnce();
  await button("Cloud threads").click();
  await screen.getByText("Cloud report").click();
  await button("Preview sync").click();
  await button("Import thread").click();
  expect(rpc.mock.calls.at(-1)?.[1]).toEqual({
    environmentId,
    input: { type: "sync", target: { ...scope, syncId } },
  });
  await button("Sync options").click();
  await button("Preview sync").click();
  await button("Sync now").click();
  expect(rpc.mock.calls.at(-1)?.[1]).toEqual({
    environmentId,
    input: { type: "sync", target: { ...scope, syncId, threadId } },
  });
  expect(screen.container.textContent).toContain("new branch");
  await confirmAction(screen, "Unlink");
  expect(rpc.mock.calls.at(-1)?.[1]).toEqual({ environmentId, input: { type: "unlink", syncId } });
});

it("shows localized failure guidance without displaying raw diagnostics", async () => {
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValue(Effect.fail(new OssSyncError({ reason: "permission" })));
  await using screen = await render(settings(), { locale: "zh" });
  expect(screen.container.textContent).toContain("请检查 RAM 凭据");
  expect(screen.container.textContent).not.toContain("OssSyncError");
  expect(rpc).toHaveBeenCalledOnce();
});

it.each([390, 1280])(
  "keeps credentials and sync controls inside the page at %i px",
  async (width) => {
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    await page.viewport(width, 844);
    using rpc = vi
      .spyOn(ossSync, "run")
      .mockReturnValueOnce(success({ config: null }))
      .mockReturnValueOnce(success())
      .mockReturnValueOnce(success({ preview }));
    await using screen = await render(settings());
    function checkWidth() {
      const pageBody = screen.container.querySelector<HTMLElement>("[data-settings-page-scroll]")!;
      expect(pageBody.clientWidth).toBeGreaterThan(0);
      expect(pageBody.scrollWidth).toBeLessThanOrEqual(pageBody.clientWidth);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      for (const control of screen.container.querySelectorAll("button,input,textarea")) {
        const box = control.getBoundingClientRect();
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(width);
      }
    }
    await screen.getByLabelText("Bucket name").fill(location.bucket);
    await screen.getByLabelText("RAM AccessKey ID").fill("demo-id");
    await screen.getByLabelText("RAM AccessKey Secret").fill("demo-secret");
    await screen.getByRole("button", { name: "Generate recovery key" }).click();
    await screen.getByRole("checkbox").click();
    checkWidth();
    await screen.getByRole("button", { name: "Save configuration" }).click();
    await chooseProject(screen);
    checkWidth();
    await screen.getByText("Local report").click();
    await screen.getByRole("button", { name: "Preview sync" }).click();
    await expect.element(screen.getByRole("button", { name: "Upload thread" })).toBeVisible();
    checkWidth();
    expect(rpc).toHaveBeenCalledTimes(3);
  },
);
