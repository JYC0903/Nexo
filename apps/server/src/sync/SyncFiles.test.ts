// oxlint-disable effecttsgo/node-builtin-import -- Real file links and a disposable git index exercise the workspace boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { describe, expect, it } from "@effect/vitest";
import { sha } from "./SyncArchive.ts";
import { gitState, restoreFile, scanFiles } from "./SyncFiles.ts";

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
