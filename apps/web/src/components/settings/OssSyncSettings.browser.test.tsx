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
import { environmentProjects, projectEnvironment } from "~/state/projects";
import { act, render, type Screen } from "../../../test/render";
import "~/index.css";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { OssSyncSettings } from "./OssSyncSettings";
import { ProjectSyncControl } from "./ProjectSyncControl";

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("office");
const homeId = ProjectId.make("home");
const time = "2026-12-01T10:00:00Z";
const location = {
  bucket: "private-bucket",
  region: "cn-hangzhou",
  prefix: "nexo-sync/",
  endpoint: "",
};
const projectPreview = {
  previewId: "b".repeat(64),
  mode: "git" as const,
  threads: 2,
  files: 3,
  bytes: 4096,
  memories: 4,
  skipped: 1,
  conflicts: 0,
  pendingFiles: 0,
  gitMismatch: false,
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
    projectBindings: [],
    result: "ok",
    ...overrides,
  });
}

function settings({
  allowed = true,
  files = true,
  view = "local",
}: {
  allowed?: boolean;
  files?: boolean;
  view?: "local" | "connection" | "manager" | "quick";
} = {}) {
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
      {view === "quick" ? (
        <>
          <ProjectSyncControl environmentId={environmentId} projectId={projectId} title="Office" />
          <ProjectSyncControl environmentId={environmentId} projectId={homeId} title="Home" />
          <ProjectSyncControl
            environmentId={EnvironmentId.make("remote")}
            projectId={projectId}
            title="Remote"
          />
          <ConfirmDialogHost />
        </>
      ) : (
        <OssSyncSettings view={view} />
      )}
    </RegistryProvider>
  );
}

async function chooseSyncProject() {
  expect(page.getByRole("checkbox", { name: /Other machine/ }).query()).toBeNull();
  await page.getByRole("checkbox", { name: "Office" }).click();
}

const remoteUpdate = {
  projectBindings: [projectBinding],
  cloudProjects: [{ ...projectBinding, threads: 2, files: 0, updatedAt: time, hasUpdates: true }],
};

it("keeps upload separate from fetching even when the cloud has updates", async () => {
  let cloudChanged = true;
  using rpc = vi.spyOn(ossSync, "run").mockImplementation((_, { input }) => {
    if (input.type === "projectPreview") {
      if (cloudChanged) return Effect.fail(new OssSyncError({ reason: "remoteChanges" }));
      return success({ projectPreview });
    }
    if (input.type === "projectSync") return success({ result: "uploaded" });
    return success(remoteUpdate);
  });
  await using screen = await render(settings({ view: "quick" }));
  await screen.getByRole("button", { name: "Sync Office: Cloud changes to fetch" }).click();
  const upload = page.getByRole("button", { name: "Upload to cloud" });
  await upload.click();
  await expect.element(page.getByRole("dialog").getByText(/Upload paused/)).toBeVisible();
  await expect.element(upload).toBeEnabled();
  await expect.element(page.getByRole("button", { name: "Fetch from cloud" })).toBeEnabled();
  expect(
    rpc.mock.calls
      .map((call) => call[1].input)
      .filter((input) => input.type === "projectPreview" || input.type === "projectSync"),
  ).toEqual([{ type: "projectPreview", target: { projectId, mode: "auto", direction: "upload" } }]);
  cloudChanged = false;
  await upload.click();
  await expect.element(page.getByRole("dialog").getByText("Uploaded to OSS.")).toBeVisible();
  expect(
    rpc.mock.calls.map((call) => call[1].input).filter((input) => input.type === "projectSync"),
  ).toEqual([
    {
      type: "projectSync",
      target: { projectId, mode: "auto", direction: "upload", previewId: projectPreview.previewId },
    },
  ]);
});

it("blocks local overwrites on upload and unsafe conversation changes on legacy fetches", async () => {
  const changes = [
    { threads: 0, threadChanges: [], files: 1, filePaths: ["notes.txt"] },
    {
      threads: 1,
      threadChanges: [{ action: "remove" as const, title: "Local only", messages: 2 }],
    },
    { threads: 1, threadChanges: [{ action: "replace" as const, title: "Draft", messages: 3 }] },
    {
      threads: 13,
      threadChanges: Array.from({ length: 12 }, () => ({
        action: "rename" as const,
        title: "Draft",
        messages: 0,
      })),
    },
  ];
  using rpc = vi.spyOn(ossSync, "run").mockImplementation((_, { input }) => {
    if (input.type === "projectPreview")
      return success({
        projectPreview: {
          ...projectPreview,
          overwrite: {
            memories: 0,
            files: 0,
            filePaths: [],
            ...changes.shift()!,
          },
        },
      });
    return success(remoteUpdate);
  });
  await using screen = await render(settings({ view: "quick" }));
  await screen.getByRole("button", { name: "Sync Office: Cloud changes to fetch" }).click();
  const attempts = changes.length;
  for (let index = 0; index < attempts; index++) {
    const name = index === 0 ? "Upload to cloud" : "Fetch from cloud";
    await page.getByRole("button", { name }).click();
    await expect.element(page.getByRole("dialog").getByText(/Sync stopped/)).toBeVisible();
    expect(page.getByRole("alertdialog").query()).toBeNull();
  }
  expect(changes).toHaveLength(0);
  expect(rpc.mock.calls.some((call) => call[1].input.type === "projectSync")).toBe(false);
});

it("shares one read-only cloud check, allows cancelling an overwrite and links to the fetched thread", async () => {
  const impact = {
    ...projectPreview,
    skipped: 0,
    overwrite: {
      threads: 2,
      preservesLocalThreads: true as const,
      threadChanges: [
        { action: "rename" as const, title: "Meeting", messages: 0 },
        { action: "replace" as const, title: "Draft", messages: 3 },
      ],
      files: 2,
      deletedFiles: 1,
      filePaths: ["notes/local.txt", "documents/report.md"],
      memories: 1,
    },
  };
  using rpc = vi.spyOn(ossSync, "run").mockImplementation((_, { input }) => {
    if (input.type === "projectPreview") return success({ projectPreview: impact });
    if (input.type === "projectSync")
      return success({
        ...remoteUpdate,
        result: "downloaded",
        projectPreview: impact,
        continueThreadId: ThreadId.make("latest"),
      });
    return success(remoteUpdate);
  });
  await using screen = await render(settings({ view: "quick" }));
  const open = screen.getByRole("button", { name: "Sync Office: Cloud changes to fetch" });
  await expect.element(open).toBeVisible();
  expect(screen.getByRole("button", { name: /Sync Remote/ }).query()).toBeNull();
  const calls = () => rpc.mock.calls.map((call) => call[1].input);
  expect(calls().map((input) => input.type)).toEqual(["status", "projectList"]);
  await open.click();
  const fetch = page.getByRole("button", { name: "Fetch from cloud" });
  await fetch.click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toBeVisible();
  expect(dialog.element().textContent).toContain("Meeting");
  expect(dialog.element().textContent).toContain("Update attachments");
  expect(dialog.element().textContent).not.toContain("Replace history");
  expect(dialog.element().textContent).toContain("Draft");
  expect(dialog.element().textContent).toContain("permanently deleted (1)");
  expect(dialog.element().textContent).toContain("notes/local.txt");
  expect(dialog.element().textContent).toContain("documents/report.md");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(calls().some((input) => input.type === "projectSync")).toBe(false);
  if (open.element().getAttribute("aria-expanded") !== "true") await open.click();
  await fetch.click();
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect
    .poll(() => calls().find((input) => input.type === "projectSync"))
    .toEqual({
      type: "projectSync",
      target: {
        projectId,
        mode: "auto",
        direction: "download",
        previewId: impact.previewId,
        confirmOverwrite: true,
      },
    });
  if (open.element().getAttribute("aria-expanded") !== "true") await open.click();
  await expect
    .element(page.getByRole("link", { name: "Continue conversation" }))
    .toHaveAttribute("href", "/local/latest");
});

it.each([340, 1280])(
  "opens the manager on pending updates without exposing credentials at %i px",
  async (width) => {
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    await page.viewport(width, 844);
    using _rpc = vi.spyOn(ossSync, "run").mockReturnValue(success(remoteUpdate));
    await using screen = await render(settings({ view: "manager" }), { locale: "zh" });
    await expect.element(screen.getByText("云端有更新待获取")).toBeVisible();
    expect(screen.container.querySelector("input")).toBeNull();
    const body = screen.container.querySelector<HTMLElement>("[data-settings-page-scroll]")!;
    expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
    await screen.getByRole("button", { name: "同步记录" }).click();
    await expect.element(screen.getByText("暂无传输记录。")).toBeVisible();
  },
);

it.each([340, 1280])(
  "shows skipped conversations in the pending list and quick sync at %i px",
  async (width) => {
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    await page.viewport(width, 844);
    const skippedThreads = [
      {
        threadId: ThreadId.make("thread-1"),
        title: "季度业务指标分析与下季度工作计划",
        reason: "busy" as const,
      },
      { threadId: ThreadId.make("thread-2"), title: "", reason: "checkpoint" as const },
    ];
    using _rpc = vi.spyOn(ossSync, "run").mockReturnValue(
      success({
        ...remoteUpdate,
        projectBindings: [{ ...projectBinding, skipped: 2, skippedThreads }],
        cloudProjects: remoteUpdate.cloudProjects.map((project) => ({
          ...project,
          hasUpdates: false,
        })),
      }),
    );
    await using screen = await render(settings({ view: "manager" }), { locale: "zh" });
    const list = screen.getByRole("list", { name: "跳过的会话" });
    await expect.element(list).toBeVisible();
    expect(list.element().textContent).toContain(
      "季度业务指标分析与下季度工作计划 · 本轮对话尚未结束",
    );
    expect(list.element().textContent).toContain("标题已隐藏 · 正在保存检查点");
    expect(list.element().scrollWidth).toBeLessThanOrEqual(list.element().clientWidth);
    await screen.getByRole("button", { name: /Office/ }).click();
    await expect
      .element(page.getByRole("dialog").getByText("季度业务指标分析与下季度工作计划"))
      .toBeVisible();
    const upload = page.getByRole("button", { name: "上传到云端" });
    const fetch = page.getByRole("button", { name: "从云端获取" });
    await expect.element(upload).toBeVisible();
    await expect.element(fetch).toBeVisible();
    expect(upload.element().getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
    expect(fetch.element().getBoundingClientRect().right).toBeLessThanOrEqual(width);
  },
);

it("does not treat approval of a large fetch as consent to replace local data", async () => {
  const large = { ...projectPreview, overLimit: { files: { actual: 10001, limit: 10000 } } };
  const detailed = {
    ...projectPreview,
    previewId: "e".repeat(64),
    overwrite: { threads: 0, threadChanges: [], files: 1, filePaths: ["draft.txt"], memories: 0 },
  };
  using rpc = vi.spyOn(ossSync, "run").mockImplementation((_, { input }) => {
    if (input.type === "projectPreview")
      return success({ projectPreview: input.target.confirmLargeProject ? detailed : large });
    return success(remoteUpdate);
  });
  await using screen = await render(settings({ view: "quick" }));
  await screen.getByRole("button", { name: "Sync Office: Cloud changes to fetch" }).click();
  await page.getByRole("button", { name: "Fetch from cloud" }).click();
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect.element(page.getByText(/draft\.txt/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(rpc.mock.calls.map((call) => call[1].input.type)).toEqual([
    "status",
    "projectList",
    "projectPreview",
    "projectPreview",
  ]);
});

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
  await using screen = await render(settings({ view: "connection" }));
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
  const fullPreview = {
    ...projectPreview,
    mode: "full" as const,
    skipped: 2,
    skippedThreads: [
      { threadId: ThreadId.make("thread-3"), title: "Draft proposal", reason: "busy" as const },
      { threadId: ThreadId.make("thread-4"), title: "New outline", reason: "empty" as const },
    ],
  };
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
  expect(screen.container.textContent).toContain(
    "Git repositories sync conversations, memories and attachments only",
  );
  await button("Upload selected projects (1)").click();
  expect(rpc.mock.calls.slice(1).map((call) => call[1].input)).toEqual([
    { type: "projectPreview", target: { projectId, mode: "auto", direction: "upload" } },
    {
      type: "projectSync",
      target: { projectId, mode: "full", direction: "upload", previewId: fullPreview.previewId },
    },
  ]);
  await expect.element(button("Done")).toBeVisible();
  expect(screen.container.textContent).toContain("Uploaded to OSS.");
  const skipped = screen.getByRole("list", { name: "Skipped conversations" });
  await expect.element(skipped).toBeVisible();
  expect(skipped.element().textContent).toContain("Draft proposal · Turn still in progress");
  expect(skipped.element().textContent).toContain("New outline · No messages to sync");
  await button("Done").click();
  await expect.element(screen.getByRole("checkbox", { name: "Office" })).not.toBeChecked();
  expect(screen.container.textContent).toContain("Already linked");
});

it("selects linked local projects by default and offers fetching cloud changes on remote updates", async () => {
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success({ projectBindings: [projectBinding] }))
    .mockReturnValueOnce(success({ projectPreview }))
    .mockReturnValueOnce(Effect.fail(new OssSyncError({ reason: "remoteChanges" })))
    .mockReturnValueOnce(success({ cloudProjects: [] }));
  await using screen = await render(settings());
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await expect.element(screen.getByRole("checkbox", { name: "Office" })).toBeChecked();
  expect(screen.container.textContent).toContain(
    "Git repository: conversations, memories and attachments only",
  );
  await button("Upload selected projects (1)").click();
  await expect.element(button("Fetch cloud changes")).toBeVisible();
  expect(screen.getByRole("alert").element().textContent).toContain(
    "Upload paused. No local data was changed.",
  );
  await button("Fetch cloud changes").click();
  expect(rpc.mock.calls.at(-1)?.[1].input).toEqual({ type: "projectList" });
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
    { type: "projectPreview", target: { projectId: homeId, mode: "auto", direction: "upload" } },
    {
      type: "projectSync",
      target: {
        projectId: homeId,
        mode: "full",
        direction: "upload",
        previewId: homePreview.previewId,
      },
    },
    { type: "projectPreview", target: { projectId, mode: "auto", direction: "upload" } },
    {
      type: "projectSync",
      target: { projectId, mode: "git", direction: "upload", previewId: projectPreview.previewId },
    },
  ]);
  await expect.element(button("Done")).toBeVisible();
  const text = screen.container.textContent ?? "";
  expect(text).toContain("Home");
  expect(text).toContain("Office");
  expect(text.match(/Uploaded to OSS\./g)).toHaveLength(2);
});

it("shows only the cloud deletion size and confirms it before uploading", async () => {
  const deleting = {
    ...projectPreview,
    mode: "full" as const,
    cloudDeletes: { files: 2, bytes: 2 * 1024 ** 3 },
  };
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ projectPreview: deleting }))
    .mockReturnValueOnce(success({ projectPreview: deleting, result: "uploaded" }));
  await using screen = await render(
    <>
      {settings()}
      <ConfirmDialogHost />
    </>,
  );
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await screen.getByRole("checkbox", { name: "Office" }).click();
  await button("Upload selected projects (1)").click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toBeVisible();
  expect(dialog.element().textContent).toContain(
    "Files missing locally will also be deleted from the cloud: 2.00 GB",
  );
  expect(rpc.mock.calls.some((call) => call[1].input.type === "projectSync")).toBe(false);
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect.element(button("Done")).toBeVisible();
  expect(rpc.mock.calls.at(-1)?.[1].input).toEqual({
    type: "projectSync",
    target: {
      projectId,
      mode: "full",
      direction: "upload",
      previewId: deleting.previewId,
      confirmCloudDelete: true,
    },
  });
});

it.each([390, 1280])(
  "shows a zero-byte upload instead of the local project size at %i px",
  async (width) => {
    await page.viewport(width, 844);
    const large = {
      ...projectPreview,
      mode: "full" as const,
      uploadBytes: 0,
      overLimit: { bytes: { actual: 15_612_000_000, limit: 512 * 1024 ** 2 } },
    };
    using rpc = vi
      .spyOn(ossSync, "run")
      .mockReturnValueOnce(success())
      .mockReturnValueOnce(success({ projectPreview: large }));
    await using screen = await render(
      <>
        {settings()}
        <ConfirmDialogHost />
      </>,
      { locale: "zh" },
    );
    await screen.getByRole("checkbox", { name: "Office" }).click();
    await screen.getByRole("button", { name: "上传所选项目（1）" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toBeVisible();
    expect(dialog.element().textContent).toContain("本次预计上传：0 B");
    expect(dialog.element().textContent).not.toContain("本机文件总量");
    expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth);
    await dialog.getByRole("button", { name: "取消" }).click();
    expect(rpc.mock.calls.some((call) => call[1].input.type === "projectSync")).toBe(false);
  },
);

it("skips only the cancelled large project and confirms the next preview separately", async () => {
  const large = {
    ...projectPreview,
    mode: "full" as const,
    files: 5775,
    bytes: 4595615007,
    pendingFiles: 2,
    uploadBytes: 1536,
    cloudDeletes: { files: 1, bytes: 4 },
    overLimit: {
      files: { actual: 5775, limit: 4096 },
      bytes: { actual: 4595615007, limit: 512 * 1024 ** 2 },
    },
  };
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ projectPreview: { ...large, previewId: "c".repeat(64) } }))
    .mockReturnValueOnce(success({ projectPreview: large }))
    .mockReturnValueOnce(success({ projectPreview: large, result: "uploaded" }));
  await using screen = await render(
    <>
      {settings()}
      <ConfirmDialogHost />
    </>,
  );
  await screen.getByRole("checkbox", { name: "Select all" }).click();
  await screen.getByRole("button", { name: "Upload selected projects (2)" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog.getByRole("heading", { name: /Home/ })).toBeVisible();
  expect(dialog.element().textContent).toContain("Estimated upload: 1.50 KB");
  expect(dialog.element().textContent).toContain("Pending files 2");
  expect(dialog.element().textContent).not.toMatch(/5775|4\.28 GiB|512 MiB/);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog.getByRole("heading", { name: /Office/ })).toBeVisible();
  expect(dialog.element().textContent).toContain(
    "Files missing locally will also be deleted from the cloud: 4 B",
  );
  expect(rpc.mock.calls.map((call) => call[1].input.type)).toEqual([
    "status",
    "projectPreview",
    "projectPreview",
  ]);
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect.element(screen.getByText("Skipped this project.")).toBeVisible();
  await screen.getByRole("button", { name: "Done" }).click();
  expect(rpc.mock.calls.at(-1)?.[1].input).toEqual({
    type: "projectSync",
    target: {
      projectId,
      direction: "upload",
      mode: "full",
      previewId: large.previewId,
      confirmLargeProject: true,
      confirmCloudDelete: true,
    },
  });
  await expect.element(screen.getByRole("checkbox", { name: "Home" })).toBeChecked();
  await expect.element(screen.getByRole("checkbox", { name: "Office" })).not.toBeChecked();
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
    target: { projectId, mode: "git", direction: "upload", previewId: projectPreview.previewId },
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
    projectBindings: [projectBinding],
    projectPreview: {
      ...projectPreview,
      conflicts: 1,
      skippedThreads: [
        { threadId: ThreadId.make("thread-5"), title: "周报", reason: "background" as const },
      ],
    },
    result: "downloaded" as const,
  };
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(
      success({
        cloudProjects: [{ ...cloudProject, cloudId: "a".repeat(32) }, cloudProject],
      }),
    )
    .mockReturnValueOnce(success({ projectPreview }))
    .mockReturnValueOnce(success(linked))
    .mockReturnValueOnce(success(linked))
    .mockReturnValueOnce(success(linked))
    .mockReturnValueOnce(success());
  await using screen = await render(settings(), { locale: "zh" });
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  expect(screen.getByRole("heading", { name: "同步会话" }).query()).toBeNull();
  await button("云端项目").click();
  await page.getByRole("checkbox", { name: /cccccccc/ }).click();
  expect(screen.container.textContent).toContain("首次获取只下载");
  await expect.element(button("下载并绑定")).toBeDisabled();
  await screen.getByRole("combobox").click();
  await page.getByRole("option", { name: /Office.*\/work/ }).click();
  expect(button("预览项目").query()).toBeNull();
  await button("下载并绑定").click();
  await expect.element(screen.getByText(/项目同步完成/)).toBeVisible();
  expect(screen.getByRole("list", { name: "跳过的会话" }).element().textContent).toContain(
    "周报 · 后台任务仍在运行",
  );
  await page.getByRole("checkbox", { name: /cccccccc/ }).click();
  await button("获取所选项目（1）").click();
  await button("本地项目").click();
  await confirmAction(screen, "解除项目绑定");
  const target = { projectId, cloudId: projectBinding.cloudId, mode: "auto" };
  const pair = (direction: "upload" | "download") => {
    const withDirection = { ...target, direction };
    return [
      { type: "projectPreview", target: withDirection },
      {
        type: "projectSync",
        target: { ...withDirection, previewId: projectPreview.previewId },
      },
    ];
  };
  expect(rpc.mock.calls.slice(1).map((call) => call[1].input)).toEqual([
    { type: "projectList" },
    ...pair("download"),
    ...pair("download"),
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
  const linked = screen.getByRole("checkbox", { name: /Office/ });
  await expect.element(linked).toBeVisible();
  await expect.element(linked).toBeEnabled();
  expect(screen.container.textContent).toContain("Already linked");
  expect(rpc).toHaveBeenCalledTimes(2);
});

it("matches an unambiguous project only after confirmation and safely creates the remaining folders in one batch", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
  const remote = {
    title: "Home",
    cloudId: "d".repeat(32),
    mode: "full" as const,
    threads: 3,
    files: 1,
    updatedAt: time,
  };
  const cloudProjects = [
    remote,
    { ...remote, title: "资料", cloudId: "e".repeat(32) },
    { ...remote, title: "../Other", cloudId: "f".repeat(32) },
  ];
  using create = vi.spyOn(projectEnvironment.create, "run").mockImplementation((_, { input }) =>
    Effect.succeed({
      id: input.projectId,
      workspaceRoot: input.workspaceRoot,
      title: input.title,
      createdAt: time,
      updatedAt: time,
      defaultModelSelection: null,
      deletedAt: null,
      scripts: [],
    }),
  );
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ cloudProjects }))
    .mockReturnValue(success({ projectPreview, result: "downloaded" }));
  await using screen = await render(settings());
  await screen.getByRole("button", { name: "Cloud projects", exact: true }).click();
  await screen.getByRole("checkbox", { name: "Select all" }).click();
  await expect.element(screen.getByText("/home", { exact: true })).toBeVisible();
  const download = screen.getByRole("button", { name: "Download and link" });
  await expect.element(download).toBeDisabled();
  await screen.getByLabelText("Parent folder").fill("/tmp/data");
  const folder = screen.getByLabelText("Folder path").nth(0);
  await folder.fill("/tmp/data/project-ffffffff");
  await expect.element(download).toBeDisabled();
  await folder.fill("/work");
  await expect.element(download).toBeDisabled();
  await folder.fill("/tmp/data/资料");
  expect(create).not.toHaveBeenCalled();
  expect(rpc).toHaveBeenCalledTimes(2);
  await download.click();
  await expect.element(screen.getByRole("checkbox", { name: "Select all" })).not.toBeChecked();
  expect(rpc).toHaveBeenCalledTimes(8);
  const added = create.mock.calls.map((call) => call[1].input);
  expect(added.map((p) => p.workspaceRoot)).toEqual([
    "/tmp/data/资料",
    "/tmp/data/project-ffffffff",
  ]);
  expect(added.every((p) => p.createWorkspaceRootIfMissing)).toBe(true);
  const ids = [homeId, ...added.map((p) => p.projectId)];
  expect(rpc.mock.calls.slice(2).map((call) => call[1].input)).toEqual(
    cloudProjects.flatMap(({ cloudId }, index) => {
      const target = { projectId: ids[index], cloudId, mode: "auto", direction: "download" };
      return [
        { type: "projectPreview", target },
        { type: "projectSync", target: { ...target, previewId: projectPreview.previewId } },
      ];
    }),
  );
});

it("reuses the created project after the first download fails", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
  const remote = {
    title: "Report",
    cloudId: "e".repeat(32),
    mode: "full" as const,
    threads: 1,
    files: 0,
    updatedAt: time,
  };
  // Simulate the project appearing in the local catalog before the retry.
  using create = vi.spyOn(projectEnvironment.create, "run").mockReturnValue(
    Effect.succeed({
      id: homeId,
      workspaceRoot: "/home",
      title: "Home",
      createdAt: time,
      updatedAt: time,
      defaultModelSelection: null,
      deletedAt: null,
      scripts: [],
    }),
  );
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValueOnce(success())
    .mockReturnValueOnce(success({ cloudProjects: [remote] }))
    .mockReturnValueOnce(Effect.fail(new OssSyncError({ reason: "network" })))
    .mockReturnValue(success({ projectPreview, result: "downloaded" }));
  await using screen = await render(settings());
  await screen.getByRole("button", { name: "Cloud projects", exact: true }).click();
  const row = screen.getByRole("checkbox", { name: /Report/ });
  await row.click();
  await screen.getByLabelText("Folder path").fill("/tmp/report");
  const download = screen.getByRole("button", { name: "Download and link" });
  await download.click();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect.element(row).toBeChecked();
  await download.click();
  await expect.element(row).not.toBeChecked();
  expect(create).toHaveBeenCalledOnce();
  expect(rpc.mock.calls[2]?.[1].input).toEqual(rpc.mock.calls[3]?.[1].input);
  expect(rpc.mock.calls.at(-1)?.[1].input).toMatchObject({
    type: "projectSync",
    target: { projectId: homeId, cloudId: remote.cloudId },
  });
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
      .mockReturnValueOnce(success())
      .mockReturnValueOnce(success({ projectPreview }))
      .mockReturnValueOnce(success({ projectPreview, result: "uploaded" }));
    await using screen = await render(settings({ view: "connection" }));
    function checkWidth() {
      const pageBody = document.querySelector<HTMLElement>("[data-settings-page-scroll]")!;
      expect(pageBody.clientWidth).toBeGreaterThan(0);
      expect(pageBody.scrollWidth).toBeLessThanOrEqual(pageBody.clientWidth);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      for (const control of pageBody.querySelectorAll("button,input,textarea")) {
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
    await screen.unmount();
    await using manager = await render(settings());
    await chooseSyncProject();
    checkWidth();
    await manager.getByRole("button", { name: "Upload selected projects (1)" }).click();
    await expect.element(manager.getByRole("button", { name: "Done" })).toBeVisible();
    checkWidth();
    expect(rpc).toHaveBeenCalledTimes(5);
  },
);

it("shows byte progress, percentage and transfer speed while files transfer", async () => {
  const progress = {
    projectId,
    phase: "upload" as const,
    current: 1,
    total: 2,
    item: "report.md",
    bytes: 5 * 1024 * 1024,
    totalBytes: 10 * 1024 * 1024,
    bytesPerSecond: 1024 * 1024,
  };
  using _rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValue(success({ projectBindings: [projectBinding], progress }));
  await using screen = await render(settings());
  await expect.element(screen.getByText(/50% · 5\.00 MB \/ 10\.0 MB · 1\.00 MB\/s/)).toBeVisible();
  const bar = screen.container.querySelector("progress");
  expect(bar?.getAttribute("value")).toBe(String(5 * 1024 * 1024));
  expect(bar?.getAttribute("max")).toBe(String(10 * 1024 * 1024));
});

it("shows progress reported by the server", async () => {
  const progress = {
    projectId,
    phase: "threads" as const,
    current: 2,
    total: 3,
    item: "Chapter 2",
    recent: ["Chapter 1"],
  };
  using rpc = vi
    .spyOn(ossSync, "run")
    .mockReturnValue(success({ projectBindings: [projectBinding], progress }));
  await using screen = await render(settings());
  await expect.element(screen.getByText("Chapter 2")).toBeVisible();
  await screen.getByText("Recently processed").click();
  await expect.element(screen.getByText("Chapter 1")).toBeVisible();
  expect(rpc.mock.calls.at(-1)?.[1].input).toEqual({ type: "status" });
});
