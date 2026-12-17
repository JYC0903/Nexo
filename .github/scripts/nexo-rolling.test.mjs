import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { installers, publish } from "./nexo-rolling.mjs";

const repo = "example/Nexo";
const sha = "a".repeat(40);
const next = "b".repeat(40);

function fixture(t, version = "0.1.19") {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nexo-release-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  for (const suffix of ["arm64.dmg", "x64.exe"]) {
    const name = `Nexo-${version}-${suffix}`;
    const digest = NodeCrypto.createHash("sha256").update(name).digest("hex");
    NodeFS.writeFileSync(NodePath.join(dir, name), name);
    NodeFS.writeFileSync(
      NodePath.join(dir, name + ".sha256"),
      digest + (suffix.endsWith("exe") ? " *" : "  ") + name + "\n",
    );
  }
  return dir;
}

function mock() {
  const state = { head: sha, release: undefined, calls: [], id: 0 };
  const api = async (method, path, data) => {
    state.calls.push(method + " " + path);
    if (path === "git/ref/heads/main") return { object: { sha: state.head } };
    if (path === "releases?per_page=100")
      return state.release ? [structuredClone(state.release)] : [];
    if (path === "git/matching-refs/tags/rolling") return [];
    if (method === "POST" && path === "releases") {
      state.release = { ...data, id: 5, assets: [] };
      return structuredClone(state.release);
    }
    if (method === "POST" && path.startsWith("releases/5/assets?name=")) {
      const name = path.split("=")[1];
      const digest = NodeCrypto.createHash("sha256")
        .update(new Uint8Array(await data.arrayBuffer()))
        .digest("hex");
      const asset = { id: ++state.id, name, state: "uploaded", digest: "sha256:" + digest };
      state.release.assets.push(asset);
      return state.fail && name.endsWith("exe") ? { ...asset, digest: null } : asset;
    }
    if (method === "PATCH" && path === "git/refs/tags/rolling") return;
    if (method === "PATCH" && path === "releases/5") return Object.assign(state.release, data);
    if (method === "DELETE" && path.startsWith("releases/assets/")) {
      state.release.assets = state.release.assets.filter((a) => path !== "releases/assets/" + a.id);
      return;
    }
    NodeAssert.fail(method + " " + path);
  };
  return { api, state };
}

NodeTest.test("validates both platforms and refuses a corrupt installer", async (t) => {
  const dir = fixture(t);
  const files = await installers(dir);
  NodeAssert.equal(files.version, "0.1.19");
  NodeAssert.equal(files.assets.length, 3);
  NodeAssert.match(await files.assets[2].body.text(), /arm64\.dmg\n.*x64\.exe\n$/);
  NodeFS.writeFileSync(NodePath.join(dir, files.assets[1].name), "corrupt");
  await NodeAssert.rejects(installers(dir), /Invalid checksum/);
});

NodeTest.test(
  "creates one prerelease, replaces only its own files after success and retries safely",
  async (t) => {
    const { api, state } = mock();
    const first = await installers(fixture(t));
    await publish(api, first, sha, repo);
    NodeAssert.equal(state.release.draft, false);
    NodeAssert.equal(state.release.prerelease, true);
    NodeAssert.equal(state.release.tag_name, "rolling");
    state.release.assets.push({ id: 99, name: "unrelated.txt" });
    state.head = next;
    const second = await installers(fixture(t, "0.1.20"));
    state.fail = true;
    await NodeAssert.rejects(publish(api, second, next, repo), /Upload verification failed/);
    NodeAssert.match(state.release.name, /0\.1\.19/);
    NodeAssert.ok(!state.calls.some((call) => call.startsWith("DELETE")));
    state.fail = false;
    await publish(api, second, next, repo);
    NodeAssert.match(state.release.name, /0\.1\.20/);
    NodeAssert.deepEqual(
      state.release.assets.map((a) => a.name),
      ["unrelated.txt", ...second.assets.map((a) => a.name)],
    );
    NodeAssert.ok(
      state.calls.lastIndexOf("PATCH releases/5") < state.calls.indexOf("DELETE releases/assets/1"),
    );
    state.calls.length = 0;
    await publish(api, second, next, repo);
    await publish(api, first, sha, repo);
    NodeAssert.ok(state.calls.every((call) => call.startsWith("GET")));
  },
);

NodeTest.test("will not write to a manual release", async (t) => {
  const { api, state } = mock();
  state.release = { tag_name: "rolling", prerelease: true, body: "manual" };
  await NodeAssert.rejects(publish(api, await installers(fixture(t)), sha, repo), /not managed/);
  NodeAssert.ok(state.calls.every((call) => call.startsWith("GET")));
});
