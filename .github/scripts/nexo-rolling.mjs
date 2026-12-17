import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const tag = "rolling";
const marker = "<!-- nexo-desktop-rolling -->";
const managed = /^Nexo-\d+\.\d+\.\d+-(?:arm64\.dmg|x64\.exe|SHA256SUMS\.txt)$/;

export async function installers(dir) {
  const files = NodeFS.readdirSync(dir);
  const version = files
    .map((name) => /^Nexo-(\d+\.\d+\.\d+)-arm64\.dmg$/.exec(name))
    .find(Boolean)?.[1];
  if (!version || files.length !== 4)
    throw new Error("Expected exactly two installer/checksum pairs");
  const assets = [];
  let sums = "";
  for (const suffix of ["arm64.dmg", "x64.exe"]) {
    const name = `Nexo-${version}-${suffix}`;
    const file = NodePath.join(dir, name);
    const hash = NodeCrypto.createHash("sha256");
    for await (const chunk of NodeFS.createReadStream(file)) hash.update(chunk);
    const digest = hash.digest("hex");
    const body = await NodeFS.openAsBlob(file);
    const line = NodeFS.readFileSync(file + ".sha256", "utf8").trim();
    if (!body.size || (line !== `${digest}  ${name}` && line !== `${digest} *${name}`)) {
      throw new Error(`Invalid checksum: ${name}`);
    }
    sums += `${digest}  ${name}\n`;
    assets.push({ name, digest, body });
  }
  assets.push({
    name: `Nexo-${version}-SHA256SUMS.txt`,
    digest: NodeCrypto.createHash("sha256").update(sums).digest("hex"),
    body: new Blob([sums]),
  });
  return { version, assets };
}

async function github(method, path, data) {
  const upload = data instanceof Blob;
  const host = upload ? "uploads.github.com" : "api.github.com";
  const response = await fetch(`https://${host}/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
    method,
    redirect: "error",
    headers: {
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      "Content-Type": upload ? "application/octet-stream" : "application/json",
    },
    body: upload ? data : JSON.stringify(data),
  });
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${(await response.json()).message}`);
  if (response.status !== 204) return response.json();
}

export async function publish(api, { version, assets }, sha, repo) {
  const isCurrent = async () => (await api("GET", "git/ref/heads/main")).object.sha === sha;
  if (!(await isCurrent())) return console.log("Skipped superseded build.");

  // The list includes drafts, so a failed first upload can be resumed.
  let release = (await api("GET", "releases?per_page=100")).find((item) => item.tag_name === tag);
  if (release) {
    if (!release.prerelease || !release.body?.startsWith(marker)) {
      throw new Error("The rolling release is not managed by Nexo Desktop");
    }
  } else {
    const refs = await api("GET", "git/matching-refs/tags/rolling");
    if (refs.some((ref) => ref.ref === "refs/tags/rolling")) throw new Error("Tag already in use");
    release = await api("POST", "releases", {
      tag_name: tag,
      target_commitish: sha,
      draft: true,
      prerelease: true,
      body: marker,
    });
  }

  const title = `Nexo v${version} · 滚动测试版`;
  const endpoint = `releases/${release.id}`;
  const remove = (asset) => api("DELETE", `releases/assets/${asset.id}`);
  // Stage versioned files first. Never delete the active set to make room for a new upload.
  if (release.draft || release.name !== title) {
    for (const { name, body, digest } of assets) {
      const prior = release.assets.find((asset) => asset.name === name);
      if (prior?.digest === "sha256:" + digest && prior.state === "uploaded") continue;
      if (prior) await remove(prior); // Incomplete upload of this new version.
      const uploaded = await api("POST", `${endpoint}/assets?name=${name}`, body);
      if (uploaded.state !== "uploaded" || uploaded.digest !== "sha256:" + digest) {
        throw new Error(`Upload verification failed: ${name}`);
      }
    }
    if (!(await isCurrent())) return console.log("Skipped superseded release.");
    if (!release.draft) {
      await api("PATCH", "git/refs/tags/rolling", { sha, force: true });
    }
    const url = `https://github.com/${repo}`;
    const previous = release.body.match(/\/commit\/([a-f0-9]{40})/)?.[1];
    const changes = previous ? ` · [本次变更](${url}/compare/${previous}...${sha})` : "";
    await api("PATCH", endpoint, {
      name: title,
      target_commitish: sha,
      draft: false,
      prerelease: true,
      body: [
        marker,
        `构建版本：${version} · [源码 ${sha.slice(0, 8)}](${url}/commit/${sha})${changes}`,
        "macOS 14+（M 系列）下载 DMG，Windows 64 位下载 EXE。安装前请核对 SHA256SUMS。",
        "测试版：macOS 使用临时签名、未经公证；Windows 未签名。新构建通过后替换旧安装包。",
      ].join("\n\n"),
    });
  }
  for (const old of release.assets) {
    if (managed.test(old.name) && !assets.some((asset) => asset.name === old.name))
      await remove(old);
  }
  console.log(`https://github.com/${repo}/releases/tag/${tag}`);
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  await publish(
    github,
    await installers("installers"),
    process.env.GITHUB_SHA,
    process.env.GITHUB_REPOSITORY,
  );
}
