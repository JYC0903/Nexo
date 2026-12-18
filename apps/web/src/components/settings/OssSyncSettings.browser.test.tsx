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
import { act, render, type Screen } from "../../../test/render";
import "~/index.css";
import { OssSyncSettings } from "./OssSyncSettings";

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("office");
const homeId = ProjectId.make("home");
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
const projectPreview = {
  previewId: "b".repeat(64),
  mode: "git" as const,
  threads: 2,
  files: 3,
  bytes: 4096,
  memories: 4,
  skipped: 1,
  conflicts: 0,
};
const projectBinding = {
  projectId,
  cloudId: "c".repeat(32),
  title: "Office",
  mode: "git" as const,
  lastSync: time,
};

function success(overrides: Partial<OssSyncSnapshot> = {}) {
  return Effect.succeed<OssSyncSnapshot>({
    config: location,
    bindings: [],
    projectBindings: [],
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
            { environmentId, id: homeId, title: "Home", workspaceRoot: "/home" },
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
      ]}
    >
      <OssSyncSettings />
    </RegistryProvider>
  );
}

async function chooseSyncProject() {
  expect(page.getByRole("checkbox", { name: /Other machine/ }).query()).toBeNull();
  await page.getByRole("checkbox", { name: "Office" }).click();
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

it("uploads the selected local project after an internal preview and detects its mode", async () => {
  const fullPreview = { ...projectPreview, mode: "full" as const };
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ projectPreview: fullPreview }))
    .mockReturnValueOnce(
      success({
        projectPreview: fullPreview,
        projectBindings: [{ ...projectBinding, mode: "full" }],
        result: "uploaded",
      }),
    );
  await using screen = await render(settings());
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await chooseSyncProject();
  expect(button("Preview project").query()).toBeNull();
  expect(screen.getByRole("combobox", { name: "File scope" }).query()).toBeNull();
  expect(screen.container.textContent).toContain("Git repositories sync untracked files");
  await button("Upload selected projects (1)").click();
  expect(rpc.mock.calls.slice(1).map((call) => call[1].input)).toEqual([
    { type: "projectPreview", target: { projectId, mode: "auto" } },
    { type: "projectSync", target: { projectId, mode: "full", previewId: fullPreview.previewId } },
  ]);
  await expect.element(button("Done")).toBeVisible();
  expect(screen.container.textContent).toContain("Uploaded to OSS.");
  await button("Done").click();
  await expect.element(screen.getByRole("checkbox", { name: "Office" })).not.toBeChecked();
  expect(screen.container.textContent).toContain("Already linked");
});

it("selects all local projects and syncs them one after another", async () => {
  const homePreview = { ...projectPreview, mode: "full" as const, previewId: "c".repeat(64) };
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ projectPreview: homePreview }))
    .mockReturnValueOnce(success({ projectPreview: homePreview, result: "uploaded" }))
    .mockReturnValueOnce(success({ projectPreview }))
    .mockReturnValueOnce(success({ projectPreview, result: "uploaded" }));
  await using screen = await render(settings());
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await screen.getByRole("checkbox", { name: "Select all" }).click();
  expect(screen.container.textContent).toContain("Selected 2");
  await button("Upload selected projects (2)").click();
  expect(rpc.mock.calls.slice(1).map((call) => call[1].input)).toEqual([
    { type: "projectPreview", target: { projectId: homeId, mode: "auto" } },
    {
      type: "projectSync",
      target: { projectId: homeId, mode: "full", previewId: homePreview.previewId },
    },
    { type: "projectPreview", target: { projectId, mode: "auto" } },
    {
      type: "projectSync",
      target: { projectId, mode: "git", previewId: projectPreview.previewId },
    },
  ]);
  await expect.element(button("Done")).toBeVisible();
  const text = screen.container.textContent ?? "";
  expect(text).toContain("Home");
  expect(text).toContain("Office");
  expect(text.match(/Uploaded to OSS\./g)).toHaveLength(2);
});

it("shows a retryable failure when the sync conflicts after the internal preview", async () => {
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ projectPreview }))
    .mockReturnValueOnce(Effect.fail(new OssSyncError({ reason: "conflict" })));
  await using screen = await render(settings());
  await chooseSyncProject();
  await screen.getByRole("button", { name: "Upload selected projects (1)" }).click();
  expect(rpc.mock.calls.at(-1)?.[1].input).toEqual({
    type: "projectSync",
    target: { projectId, mode: "git", previewId: projectPreview.previewId },
  });
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByRole("alert").element().textContent).toContain("then try again");
  await screen.getByRole("button", { name: "Done" }).click();
  await expect.element(screen.getByRole("checkbox", { name: "Office" })).toBeChecked();
});

it("links the chosen cloud project once, reuses both IDs and keeps only project sync", async () => {
  const cloudProject = {
    cloudId: projectBinding.cloudId,
    title: "Office",
    mode: "git" as const,
    threads: 2,
    files: 3,
    updatedAt: time,
  };
  const linked = {
    bindings: [binding],
    projectBindings: [projectBinding],
    projectPreview: { ...projectPreview, conflicts: 1 },
    result: "downloaded" as const,
  };
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success({ bindings: [binding] }))
    .mockReturnValueOnce(
      success({
        bindings: [binding],
        cloudProjects: [{ ...cloudProject, cloudId: "a".repeat(32) }, cloudProject],
      }),
    )
    .mockReturnValueOnce(success({ bindings: [binding], projectPreview }))
    .mockReturnValueOnce(success(linked))
    .mockReturnValueOnce(success(linked))
    .mockReturnValueOnce(success(linked))
    .mockReturnValueOnce(success({ bindings: [binding] }));
  await using screen = await render(settings(), { locale: "zh" });
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  expect(screen.getByRole("heading", { name: "同步会话" }).query()).toBeNull();
  await button("云端项目").click();
  await page.getByRole("radio", { name: /cccccccc/ }).click();
  expect(screen.container.textContent).toContain("首次同步只下载");
  await page.getByRole("radio", { name: /Office.*\/work/ }).click();
  expect(button("预览项目").query()).toBeNull();
  await button("下载并绑定").click();
  await expect.element(button("同步所选项目（1）")).toBeVisible();
  expect(screen.container.textContent).toContain("项目同步完成");
  await button("同步所选项目（1）").click();
  await expect.element(button("完成")).toBeVisible();
  await button("完成").click();
  await confirmAction(screen, "解除项目绑定");
  const target = { projectId, cloudId: projectBinding.cloudId, mode: "auto" };
  const pair = [
    { type: "projectPreview", target },
    { type: "projectSync", target: { ...target, previewId: projectPreview.previewId } },
  ];
  expect(rpc.mock.calls.slice(1).map((call) => call[1].input)).toEqual([
    { type: "projectList" },
    ...pair,
    ...pair,
    { type: "projectUnlink", projectId },
  ]);
});

it("keeps linked cloud projects visible with a linked marker", async () => {
  const cloudProject = {
    cloudId: projectBinding.cloudId,
    title: "Office",
    mode: "git" as const,
    threads: 2,
    files: 3,
    updatedAt: time,
  };
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success({ projectBindings: [projectBinding] }))
    .mockReturnValueOnce(
      success({ projectBindings: [projectBinding], cloudProjects: [cloudProject] }),
    );
  await using screen = await render(settings());
  await screen.getByRole("button", { name: "Cloud projects", exact: true }).click();
  const radio = screen.getByRole("radio", { name: /Office/ });
  await expect.element(radio).toBeVisible();
  await expect.element(radio).toBeDisabled();
  expect(screen.container.textContent).toContain("Already linked");
  expect(rpc).toHaveBeenCalledTimes(2);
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
      .mockReturnValueOnce(success({ projectPreview }))
      .mockReturnValueOnce(success({ projectPreview, result: "uploaded" }));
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
    checkWidth();
    await chooseSyncProject();
    checkWidth();
    await screen.getByRole("button", { name: "Upload selected projects (1)" }).click();
    await expect.element(screen.getByRole("button", { name: "Done" })).toBeVisible();
    checkWidth();
    expect(rpc).toHaveBeenCalledTimes(4);
  },
);
