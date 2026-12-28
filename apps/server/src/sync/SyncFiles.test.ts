// oxlint-disable effecttsgo/node-builtin-import -- Real file links and a disposable git index exercise the workspace boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { describe, expect, it } from "@effect/vitest";
import { OssStoreError } from "./OssStore.ts";
import { sha } from "./SyncArchive.ts";
import { gitState, projectFiles, restoreFile, scanFiles } from "./SyncFiles.ts";

const fixture = async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nexo-sync-files-"));
  const root = NodePath.join(dir, "project");
  const path = (name: string) => NodePath.join(root, name);
  await NodeFSP.mkdir(root);
  const write = async (name: string, data: string) => {
    await NodeFSP.mkdir(NodePath.dirname(path(name)), { recursive: true });
    await NodeFSP.writeFile(path(name), data);
  };
  return {
    root,
    path,
    write,
    git: (...args: string[]) =>
      NodeUtil.promisify(NodeChildProcess.execFile)(
        "git",
        ["-c", "core.hooksPath=/dev/null", ...args],
        {
          cwd: root,
          env: {
            HOME: dir,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: NodePath.join(dir, "blank"),
          },
        },
      ),
    [Symbol.asyncDispose]: () => NodeFSP.rm(dir, { recursive: true, force: true }),
  };
};

const doc = (path: string, text: string) => ({ path, data: Buffer.from(text) });

describe("selected project materials", () => {
  it("filters tracked files, code, hidden files, caches, instructions and overlapping scopes", async () => {
    await using f = await fixture();
    expect(await gitState(f.root)).toBe("");
    await f.git("init", "-b", "main");
    expect(await gitState(f.root)).toBe("main (initial)");
    for (const name of [
      "tracked.md",
      "tool.ts",
      "api-key.txt",
      ".env.txt",
      ".hidden/a.pdf",
      "node_modules/a.txt",
      "dist/b.png",
      "AGENTS.md",
      "nested/.git/config",
      "nested/a.md",
    ]) {
      await f.write("reports/" + name, "not approved");
    }
    await f.git("add", "--", "reports/tracked.md");
    await f.write("reports/new/分析.xlsx", "table");
    await f.write("image.png", "image");
    await f.write("other/image.png", "image");
    expect(await gitState(f.root)).toBe("main (initial) dirty");
    const selected = ["reports/", "reports/new", "image.png", "missing"];
    expect(await scanFiles(f.root, selected)).toEqual([
      doc("reports/new/分析.xlsx", "table"),
      doc("image.png", "image"),
    ]);
    await expect(
      restoreFile(f.root, selected, doc("reports/tracked.md", "replace"), sha("not approved")),
    ).rejects.toMatchObject({ reason: "invalid" });
    expect(await NodeFSP.readFile(f.path("reports/tracked.md"), "utf8")).toBe("not approved");
  });

  it("rejects traversal, case aliases and content outside an approved scope", async () => {
    await using f = await fixture();
    const dirs = ["reports"];
    await f.write("reports/Note.md", "First");
    for (const path of [
      "reports/../a.md",
      "reports/a\\b.md",
      "reports/.git/x.md",
      "reports/../.env",
      "reports/a.ts",
      "reports/passwords.csv",
      "reports/CON.txt",
      "reports-v2/a.md",
      "/reports/a.md",
    ]) {
      await expect(restoreFile(f.root, dirs, doc(path, "new"))).rejects.toMatchObject({
        reason: "invalid",
      });
    }
    await expect(scanFiles(f.root, ["."])).rejects.toMatchObject({ reason: "invalid" });
    await expect(scanFiles(f.root, ["../"])).rejects.toMatchObject({ reason: "invalid" });
    await expect(scanFiles(f.root, ["Reports"])).rejects.toMatchObject({ reason: "conflict" });
    await expect(restoreFile(f.root, dirs, doc("reports/note.md", "second"))).rejects.toMatchObject(
      { reason: "conflict" },
    );
    expect(await NodeFSP.readFile(f.path("reports/Note.md"), "utf8")).toBe("First");
  });

  it("does not read or write through file, directory or hard links", async () => {
    await using f = await fixture();
    await f.write("../outside/a.txt", "outside");
    await NodeFSP.mkdir(f.path("reports"));
    await NodeFSP.symlink(f.path("../outside"), f.path("reports/linked"), "junction");
    await NodeFSP.symlink(f.path("../outside/a.txt"), f.path("reports/file.txt"));
    await NodeFSP.link(f.path("../outside/a.txt"), f.path("reports/hard.txt"));
    expect(await scanFiles(f.root, ["reports"])).toEqual([]);
    await expect(scanFiles(f.root, ["reports/linked/a.txt"])).rejects.toMatchObject({
      reason: "invalid",
    });
    for (const path of ["reports/linked/a.txt", "reports/file.txt", "reports/hard.txt"]) {
      await expect(
        restoreFile(f.root, ["reports"], doc(path, "inside"), sha("outside")),
      ).rejects.toMatchObject({ reason: "invalid" });
    }
    expect(await NodeFSP.readFile(f.path("../outside/a.txt"), "utf8")).toBe("outside");
  });

  it("rechecks the old digest, preserves both versions and never resyncs conflict copies", async () => {
    await using f = await fixture();
    const dirs = ["reports"];
    const name = "reports/new/note.md";
    const restore = (text: string, previous?: string) =>
      restoreFile(f.root, dirs, doc(name, text), previous);
    expect(await restore("base")).toBe("ok");
    expect(await restore("update", sha("base"))).toBe("ok");
    expect(await restore("update")).toBe("ok");
    await f.write(name, "local");
    expect(await restore("incoming", sha("update"))).toBe("conflict");
    expect(await restore("incoming")).toBe("conflict");
    const copy = "reports/new/note.nexo-conflict-" + sha("incoming").slice(0, 12) + ".md";
    expect(await NodeFSP.readFile(f.path(copy), "utf8")).toBe("incoming");
    expect(await scanFiles(f.root, dirs)).toEqual([doc(name, "local")]);
    await f.write(copy, "changed");
    await expect(restore("incoming")).rejects.toMatchObject({ reason: "conflict" });
    expect(await NodeFSP.readFile(f.path(copy), "utf8")).toBe("changed");
    expect(await NodeFSP.readdir(f.path("reports/new"))).toHaveLength(2);
  });

  it("fails closed on credentials inside files and enforces the aggregate byte cap before reading", async () => {
    await using f = await fixture();
    const dirs = ["reports"];
    await f.write("reports/a.txt", "token: synthetic");
    await expect(scanFiles(f.root, dirs)).rejects.toMatchObject({ reason: "sensitive" });
    await f.write("reports/a.txt", "one");
    await f.write("reports/b.png", "synthetic");
    await expect(scanFiles(f.root, dirs, ["synthetic"])).rejects.toMatchObject({
      reason: "sensitive",
    });
    await NodeFSP.truncate(f.path("reports/b.png"), 64 * 1024 * 1024);
    await expect(scanFiles(f.root, dirs)).rejects.toMatchObject({ reason: "size" });
  });
});

async function* chunks(...values: string[]) {
  for (const value of values) yield Buffer.from(value);
}

describe("project file sync", () => {
  it("skips all project files in Git repositories", async () => {
    await using f = await fixture();
    await expect(projectFiles(f.root, "git", [])).rejects.toMatchObject({ reason: "invalid" });
    await f.git("init", "-b", "main");
    await f.write("src/main.ts", "versioned");
    await f.write(".gitignore", "*.pptx\n");
    await f.git("add", "--", "src/main.ts", ".gitignore");
    await f.write("src/main.ts", "modified");
    for (const name of [
      "dist/bundle.js",
      "nested/node_modules/dep/a.js",
      "target/debug/app",
      ".pytest_cache/v/cache/nodeids",
      ".eslintcache",
      ".env.production",
      ".ssh/config",
      "project.key",
      "draft.ts",
      "材料/汇报.pptx",
    ])
      await f.write(name, "data");
    const scan = await projectFiles(f.root, "auto", []);
    expect(scan.mode).toBe("git");
    expect(scan.entries).toEqual([]);
    expect(scan.emptyDirectories).toEqual([]);
    expect(scan.accepts("SRC/main.ts")).toBe(false);
    expect(scan.accepts("draft.ts")).toBe(false);
    expect(scan.accepts("材料/汇报.pptx")).toBe(false);
    const subproject = await projectFiles(f.path("src"), "auto", []);
    expect(subproject.mode).toBe("git");
    expect(subproject.accepts("main.ts")).toBe(false);
    expect(subproject.entries).toEqual([]);
    await expect(
      scan.restore("src/main.ts", chunks("overwrite"), sha("modified")),
    ).rejects.toMatchObject({ reason: "invalid" });
    await expect(scan.restore("draft.ts", chunks("new"), sha("data"))).rejects.toMatchObject({
      reason: "invalid",
    });
    expect(await NodeFSP.readFile(f.path("src/main.ts"), "utf8")).toBe("modified");
    expect(await NodeFSP.readFile(f.path("draft.ts"), "utf8")).toBe("data");
  });

  it("keeps business files, excludes nested projects and refuses links and aliases on restore", async () => {
    await using f = await fixture();
    await f.write(".snapshots/video.mp4", "old");
    await f.write("dist/成果.zip", "zip");
    await NodeFSP.mkdir(f.path("dist/空目录"));
    await f.write("空白/.DS_Store", "metadata");
    await f.write("sub/project/secret.docx", "nested");
    await f.write("child/private.mp4", "nested via alias");
    await NodeFSP.symlink(f.root, f.path("../alias"), "junction");
    await f.write("repo/.git/config", "git");
    await f.write("repo/plan.txt", "other");
    await f.write("../private.txt", "outside");
    await NodeFSP.symlink(f.path("../private.txt"), f.path("link"));
    await NodeFSP.link(f.path("../private.txt"), f.path("hard"));
    const scan = await projectFiles(f.root, "auto", [
      f.path("sub/project"),
      f.path("../alias/child"),
      f.path("not-created"),
    ]);
    expect(scan.mode).toBe("full");
    expect(scan.entries.map((e) => e.path)).toEqual([".snapshots/video.mp4"]);
    expect(scan.emptyDirectories).toEqual(["空白"]);
    await scan.mkdir("nested/empty");
    await scan.mkdir("nested/empty");
    expect(await NodeFSP.readdir(f.path("nested/empty"))).toEqual([]);
    await expect(scan.mkdir("dist/成果.zip")).rejects.toMatchObject({ reason: "invalid" });
    for (const path of [
      ".git/config",
      "sub/PROJECT/file",
      "child/private.mp4",
      "not-created/new",
      "repo/notes",
      "hard",
      "link",
      "sub/../escape",
      "../private.txt",
      "C:/Temp/bad",
      "a\\b",
      "dir/NUL.txt",
      "/abs",
    ]) {
      expect(scan.accepts(path)).toBe(false);
      await expect(scan.mkdir(path)).rejects.toMatchObject({ reason: "invalid" });
      await expect(scan.restore(path, chunks("bad"))).rejects.toMatchObject({ reason: "invalid" });
    }
    await expect(scan.restore("Dist/成果.zip", chunks("changed"))).rejects.toMatchObject({
      reason: "invalid",
    });
    expect(await NodeFSP.readFile(f.path("../private.txt"), "utf8")).toBe("outside");
  });

  it("streams large files, handles zero bytes and refuses to publish a partial download", async () => {
    await using f = await fixture();
    await f.write("a.mov", "header");
    await f.write("empty", "");
    const unit = 8 * 1024 * 1024;
    await NodeFSP.truncate(f.path("a.mov"), unit + 1);
    const scan = await projectFiles(f.root, "full", []);
    const received = await Array.fromAsync(scan.read(scan.entries[0]!));
    expect(received.map((chunk) => chunk.byteLength)).toEqual([unit, 1]);
    expect(await scan.restore("copies/a.mov", scan.read(scan.entries[0]!))).toBe("written");
    expect(sha(await NodeFSP.readFile(f.path("copies/a.mov")))).toBe(sha(Buffer.concat(received)));
    expect(await scan.restore("copies/empty", scan.read(scan.entries[1]!))).toBe("written");
    expect((await NodeFSP.stat(f.path("copies/empty"))).size).toBe(0);
    async function* interrupted() {
      yield Buffer.from("only part");
      throw new Error("interrupted");
    }
    await expect(scan.restore("copies/empty", interrupted(), sha(""))).rejects.toMatchObject({
      reason: "storage",
    });
    async function* offline() {
      yield Buffer.from("only part");
      throw new OssStoreError({ code: "network" });
    }
    await expect(scan.restore("copies/empty", offline(), sha(""))).rejects.toMatchObject({
      code: "network",
    });
    expect(await NodeFSP.readdir(f.path("copies"))).toHaveLength(2);
    expect((await NodeFSP.stat(f.path("copies/empty"))).size).toBe(0);
    await f.write("a.mov", "replaced");
    await expect(scan.removeFile("a.mov")).rejects.toMatchObject({ reason: "busy" });
    expect(await NodeFSP.readFile(f.path("a.mov"), "utf8")).toBe("replaced");
    await expect(Array.fromAsync(scan.read(scan.entries[0]!))).rejects.toMatchObject({
      reason: "busy",
    });
  });

  it("scans project text content for secrets on read and restore", async () => {
    await using f = await fixture();
    await f.write("notes.md", "token: synthetic value");
    await f.write("safe.md", "ordinary notes");
    const scan = await projectFiles(f.root, "full", []);
    const notes = scan.entries.find((entry) => entry.path === "notes.md")!;
    const safe = scan.entries.find((entry) => entry.path === "safe.md")!;
    await expect(Array.fromAsync(scan.read(notes))).rejects.toMatchObject({
      reason: "sensitive",
    });
    expect((await Array.fromAsync(scan.read(safe))).length).toBe(1);
    await expect(scan.restore("copy.md", chunks("token: synthetic value"))).rejects.toMatchObject({
      reason: "sensitive",
    });
  });

  it("allows license rules and media credits without exempting credentials or entire URLs", async () => {
    await using f = await fixture();
    const photo = "https://unsplash.com/photos/a-small-boat-on-a-lake-at-sunset-Ab3D_56789X";
    const credits = [
      "-".repeat(78),
      "/* " + "=".repeat(68),
      " * " + "=".repeat(68),
      photo,
      "https://mixkit.co/free-stock-video/small-waves-breaking-on-the-shore-at-dusk-12345/#credit",
      "https://help.pexels.com/hc/en-us/articles/123456789-How-to-credit-the-original-photographer",
    ].join("\r\n");
    await f.write("sources.tsv", credits);
    const scan = await projectFiles(f.root, "full", []);
    expect(Buffer.concat(await Array.fromAsync(scan.read(scan.entries[0]!))).toString()).toBe(
      credits,
    );
    await scan.restore("copy.md", chunks(...credits));
    expect(await NodeFSP.readFile(f.path("copy.md"), "utf8")).toBe(credits);
    for (const unsafe of [
      "token: " + photo,
      photo + "?key=" + "x".repeat(48),
      photo + "x",
      photo.replace("small-", "sk-"),
      photo.replace("unsplash.com", "other.example"),
      "id" + "-".repeat(60),
      "=".repeat(60) + "suffix",
      "-".repeat(60) + "\nBearer example",
    ]) {
      await expect(scan.restore("unsafe.md", chunks(...unsafe))).rejects.toMatchObject({
        reason: "sensitive",
      });
    }
  });

  it("keeps rollout references byte-for-byte across chunks without exempting nearby secrets", async () => {
    await using f = await fixture();
    const id = "019a5f00-0000-7000-8000-00000000000a";
    const stem = "rollout-2026-08-24T11-00-00-" + id;
    const name = stem + ".jsonl";
    const text = "来源 `sessions/" + name + "`\n" + stem + "_" + id + ".jsonl.zst\n";
    await f.write("notes.md", text);
    expect(await scanFiles(f.root, ["notes.md"])).toEqual([doc("notes.md", text)]);
    const scan = await projectFiles(f.root, "full", []);
    expect(Buffer.concat(await Array.fromAsync(scan.read(scan.entries[0]!))).toString()).toBe(text);
    await scan.restore("copy.md", chunks(text.slice(0, 65), text.slice(65, 70), text.slice(70)));
    expect(await NodeFSP.readFile(f.path("copy.md"), "utf8")).toBe(text);
    for (const unsafe of [
      stem,
      "prefix-" + name,
      name + ".bak",
      "token: " + name,
      name + "\n" + "X".repeat(48),
      name + "\nBearer synthetic",
    ]) {
      await expect(
        scan.restore("unsafe.md", chunks(unsafe.slice(0, 60), unsafe.slice(60))),
      ).rejects.toMatchObject({
        reason: "sensitive",
      });
    }
    expect(await NodeFSP.readdir(f.root)).not.toContain("unsafe.md");
  });

  it("allows a fast-forward but keeps both copies after concurrent edits", async () => {
    await using f = await fixture();
    const scan = await projectFiles(f.root, "full", []);
    const put = (text: string, base?: string) => scan.restore("draft", chunks(text), base);
    expect(await put("base")).toBe("written");
    expect(await put("base")).toBe("unchanged");
    expect(await put("local", sha("base"))).toBe("written");
    expect(await put("remote", sha("base"))).toBe("conflict");
    expect(await put("remote")).toBe("conflict");
    expect(await NodeFSP.readFile(f.path("draft"), "utf8")).toBe("local");
    const copy = "draft.nexo-conflict-" + sha("remote").slice(0, 12);
    expect(await NodeFSP.readFile(f.path(copy), "utf8")).toBe("remote");
    expect((await projectFiles(f.root, "full", [])).entries).toMatchObject([
      { path: "draft", size: 5 },
    ]);
  });
});
