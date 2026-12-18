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
        [
          environmentThreadShells.quietThreadShellsAtom,
          [
            thread,
            { ...thread, id: "budget", title: "Budget" },
            { ...thread, id: "work", title: "Active", runningSubagentCount: 1 },
            { ...thread, id: "personal", title: "Personal", projectId: homeId },
            { ...thread, environmentId: "remote", id: "remote", title: "Remote work" },
            { ...thread, id: "archived", title: "Archived work", archivedAt: time },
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

async function chooseSyncProject(screen: Screen) {
  await screen.getByRole("combobox", { name: "Choose a project on this device" }).click();
  expect(page.getByRole("option", { name: /Other machine/ }).query()).toBeNull();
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

it("keeps thread sync available with servers that do not support project sync", async () => {
  using rpc = vi.spyOn(ossSync, "run").mockReturnValue(
    Effect.succeed<OssSyncSnapshot>({
      config: location,
      bindings: [],
      preview: null,
      cloud: null,
      result: "ok",
    }),
  );
  await using screen = await render(settings());
  await expect.element(screen.getByRole("button", { name: "Cloud threads" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Cloud projects" }).query()).toBeNull();
  expect(rpc).toHaveBeenCalledOnce();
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

it("selects entire projects across filters, allows exceptions and previews only the final selection", async () => {
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ preview }))
    .mockReturnValueOnce(success({ preview }))
    .mockReturnValueOnce(success({ bindings: [binding], result: "uploaded" }))
    .mockReturnValueOnce(Effect.fail(new OssSyncError({ reason: "timeout" })));
  await using screen = await render(settings());
  const checkbox = (name: string) => screen.getByRole("checkbox", { name, exact: true });
  const button = (name: string) => screen.getByRole("button", { name });
  expect(screen.getByText("Remote work").query()).toBeNull();
  expect(screen.getByText("Archived work").query()).toBeNull();
  expect(screen.getByText("Subagent").query()).toBeNull();
  await expect.element(checkbox("Active")).toBeDisabled();
  const search = screen.getByRole("searchbox");
  await search.fill("budget");
  await checkbox("Office").click();
  await search.fill("");
  await expect.element(checkbox("Local report")).toBeChecked();
  await expect.element(checkbox("Budget")).toBeChecked();
  await expect.element(checkbox("Active")).not.toBeChecked();
  await checkbox("Budget").click();
  await expect.element(checkbox("Office")).toHaveAttribute("aria-checked", "mixed");
  await checkbox("Home").click();
  expect(screen.container.textContent).toContain("Selected: 2");
  expect(rpc).toHaveBeenCalledOnce();
  await button("Preview sync").click();
  const targets = [
    { ...scope, threadId },
    { ...scope, projectId: homeId, threadId: "personal" },
  ];
  await expect.element(button("Upload selected (2)")).toBeEnabled();
  expect(rpc.mock.calls.slice(1).map((call) => call[1].input)).toEqual(
    targets.map((target) => ({ type: "preview", target })),
  );
  await button("Upload selected (2)").click();
  await expect.element(button("Done")).toBeVisible();
  expect(rpc.mock.calls.slice(3).map((call) => call[1].input)).toEqual(
    targets.map((target) => ({ type: "sync", target })),
  );
  expect(screen.container.textContent).toContain("Synced 1 of 2");
  expect(screen.container.textContent).toContain("Could not reach OSS");
  await button("Done").click();
  await expect.element(checkbox("Local report")).toBeDisabled();
  await expect.element(checkbox("Personal")).toBeChecked();
  await button("Clear selection").click();
  await expect.element(button("Preview sync")).toBeDisabled();
});

it("excludes failed previews and keeps the remaining uploads behind confirmation", async () => {
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(Effect.fail(new OssSyncError({ reason: "sensitive" })))
    .mockReturnValueOnce(success({ preview }))
    .mockReturnValueOnce(success({ result: "uploaded" }));
  await using screen = await render(settings());
  const office = screen.getByRole("checkbox", { name: "Office" });
  await office.click();
  await office.click();
  await expect.element(screen.getByRole("checkbox", { name: "Budget" })).not.toBeChecked();
  await office.click();
  await screen.getByRole("button", { name: "Preview sync" }).click();
  await expect.element(screen.getByRole("button", { name: "Upload selected (1)" })).toBeVisible();
  expect(screen.container.textContent).toContain("potentially sensitive");
  await screen.getByRole("button", { name: "Upload selected (1)" }).click();
  expect(rpc).toHaveBeenCalledTimes(4);
  expect(rpc.mock.calls.at(-1)?.[1].input).toEqual({
    type: "sync",
    target: { ...scope, threadId: "budget" },
  });
});

it("keeps selections while collapsed and cancels a batch preview without uploading", async () => {
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValue(success({ preview }));
  await using screen = await render(settings(), { locale: "zh" });
  const button = (name: string) => screen.getByRole("button", { name });
  await button("Office").click();
  expect(screen.getByText("Local report").query()).toBeNull();
  await screen.getByRole("checkbox", { name: "Office" }).click();
  expect(screen.container.textContent).toContain("已选 2 条会话");
  await button("预览同步内容").click();
  await expect.element(button("上传所选会话（2）")).toBeVisible();
  await button("返回").click();
  await button("Office").click();
  await expect.element(screen.getByRole("checkbox", { name: "Local report" })).toBeChecked();
  expect(rpc.mock.calls.map((call) => call[1].input.type)).toEqual([
    "status",
    "preview",
    "preview",
  ]);
});

it("previews a local upload, then requires another preview when options change", async () => {
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ preview }))
    .mockReturnValueOnce(success({ preview }))
    .mockReturnValueOnce(success({ bindings: [binding], result: "uploaded" }));
  await using screen = await render(settings());
  expect(screen.getByText("Subagent").query()).toBeNull();
  await screen.getByText("Local report").click();
  await screen.getByRole("button", { name: "Sync options" }).click();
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
  await chooseSyncProject(screen);
  await expect.element(screen.getByRole("button", { name: "Preview project" })).toBeDisabled();
  expect(screen.container.textContent).toContain("Project sync requires permission");
  await screen.getByText("Local report").click();
  await screen.getByRole("button", { name: "Sync options" }).click();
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

it("invalidates project previews when the file scope changes and confirms only the latest one", async () => {
  const fresh = { ...projectPreview, previewId: "d".repeat(64), mode: "full" as const };
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ projectPreview }))
    .mockReturnValueOnce(success({ projectPreview: fresh }))
    .mockReturnValueOnce(
      success({ projectPreview: fresh, projectBindings: [{ ...projectBinding, mode: "full" }] }),
    );
  await using screen = await render(settings());
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await chooseSyncProject(screen);
  await button("Preview project").click();
  expect(rpc.mock.calls.at(-1)?.[1].input).toEqual({
    type: "projectPreview",
    target: { projectId, mode: "auto" },
  });
  await expect.element(button("Upload project")).toBeVisible();
  expect(screen.container.textContent).toContain("Busy or unavailable threads skipped: 1");
  expect(screen.container.textContent).toContain("Ignored files may still sync");
  await screen.getByRole("combobox", { name: "File scope" }).click();
  await page.getByRole("option", { name: /Non-code project/ }).click();
  expect(button("Upload project").query()).toBeNull();
  await button("Preview project").click();
  await button("Upload project").click();
  expect(rpc.mock.calls.slice(2).map((call) => call[1].input)).toEqual([
    { type: "projectPreview", target: { projectId, mode: "full" } },
    { type: "projectSync", target: { projectId, mode: "full", previewId: fresh.previewId } },
  ]);
  await expect.element(button("Unlink project")).toBeVisible();
  expect(screen.container.textContent).toContain("Project sync complete");
});

it("discards a rejected project confirmation and prompts for a fresh preview", async () => {
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ projectPreview }))
    .mockReturnValueOnce(Effect.fail(new OssSyncError({ reason: "conflict" })));
  await using screen = await render(settings());
  await chooseSyncProject(screen);
  const showPreview = screen.getByRole("button", { name: "Preview project" });
  await showPreview.click();
  await screen.getByRole("button", { name: "Upload project" }).click();
  expect(rpc.mock.calls.at(-1)?.[1].input).toEqual({
    type: "projectSync",
    target: { projectId, mode: "git", previewId: projectPreview.previewId },
  });
  await expect.element(showPreview).toBeEnabled();
  expect(screen.getByRole("alert").element().textContent).toContain("preview again");
});

it("links the chosen cloud project once, reuses both IDs and unlinks without touching threads", async () => {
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
  await button("云端项目").click();
  await screen.getByRole("combobox", { name: "选择云端项目" }).click();
  await page.getByRole("option", { name: /cccccccc/ }).click();
  expect(screen.container.textContent).toContain("首次同步只下载");
  await screen.getByRole("combobox", { name: "选择目标项目" }).click();
  await page.getByRole("option", { name: /Office/ }).click();
  await button("预览项目").click();
  await button("下载并绑定").click();
  expect(screen.container.textContent).toContain("项目同步完成");
  await button("预览项目").click();
  expect(screen.container.textContent).toContain("将保留两个版本");
  await button("立即同步项目").click();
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
  await expect.element(button("取消关联")).toBeVisible();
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
  expect(rpc).toHaveBeenCalledOnce();
  await button("Cloud threads").click();
  await chooseProject(screen);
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
      .mockReturnValueOnce(success({ projectPreview }))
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
    checkWidth();
    await chooseSyncProject(screen);
    await screen.getByRole("button", { name: "Preview project" }).click();
    await expect.element(screen.getByRole("button", { name: "Upload project" })).toBeVisible();
    checkWidth();
    await screen.getByRole("button", { name: "Cancel", exact: true }).click();
    await screen.getByText("Local report").click();
    await screen.getByRole("button", { name: "Sync options" }).click();
    await screen.getByRole("button", { name: "Preview sync" }).click();
    await expect.element(screen.getByRole("button", { name: "Upload thread" })).toBeVisible();
    checkWidth();
    expect(rpc).toHaveBeenCalledTimes(4);
  },
);
