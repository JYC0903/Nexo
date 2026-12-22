// oxlint-disable effecttsgo/node-builtin-import -- seed real, isolated CC Switch databases and CLI configuration.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";

import { readCodeGoKey } from "./CodeGoCredentials.ts";

async function temporaryHome() {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nexo-credentials-"));
  const directory = NodePath.join(home, ".cc-switch");
  await NodeFSP.mkdir(directory);
  return {
    home,
    directory,
    [Symbol.asyncDispose]: () => NodeFSP.rm(home, { recursive: true, force: true }),
  };
}

function createDatabase(directory: string) {
  const database = new NodeSqlite.DatabaseSync(NodePath.join(directory, "cc-switch.db"));
  database.exec(
    "CREATE TABLE providers(id TEXT, app_type TEXT, settings_config TEXT, is_current INTEGER, PRIMARY KEY(id,app_type))",
  );
  return database;
}

const base = "https://codegoai.com";
const claude = (key: string, endpoint = base) =>
  JSON.stringify({ env: { ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: key } });

describe("CodeGo credentials", () => {
  it("respects the device selection, re-reads switches and refuses stale or ambiguous accounts", async () => {
    await using fixture = await temporaryHome();
    const { home, directory } = fixture;
    const settings = NodePath.join(directory, "settings.json");
    using db = createDatabase(directory);
    const insert = db.prepare("INSERT INTO providers VALUES (?, 'claude', ?, ?)");
    insert.run("shared", claude("sk-synced"), 1);
    insert.run("local", claude("sk-local"), 0);
    insert.run("other", claude("sk-unrelated", "https://example.org"), 0);
    assert.equal(await readCodeGoKey("claude", home), "sk-synced");
    const select = (id: string) =>
      NodeFSP.writeFile(settings, JSON.stringify({ currentProviderClaude: id }));
    await select("local");
    assert.equal(await readCodeGoKey("claude", home), "sk-local");
    await select("other");
    assert.isNull(await readCodeGoKey("claude", home));
    await select("deleted");
    assert.isNull(await readCodeGoKey("claude", home));
    await NodeFSP.unlink(settings);
    insert.run("duplicate", claude("sk-duplicate"), 1);
    assert.isNull(await readCodeGoKey("claude", home));
  });

  it("only pairs a Codex key with the active table from the selected CC Switch row", async () => {
    await using fixture = await temporaryHome();
    const { home, directory } = fixture;
    using db = createDatabase(directory);
    const setProvider = (id: string, auth: string | null = "sk-local") =>
      db.prepare("INSERT OR REPLACE INTO providers VALUES ('local','codex',?,1)").run(
        JSON.stringify({
          auth: { OPENAI_API_KEY: auth },
          config: `model_provider = "${id}"
            [model_providers.main]
            base_url = "${base}/v1"
            [model_providers.inline]
            base_url = "${base}/v1"
            experimental_bearer_token = "sk-bound"
            [model_providers.other]
            base_url = "https://example.org/v1"
            experimental_bearer_token = "sk-other"`,
        }),
      );
    setProvider("main");
    assert.equal(await readCodeGoKey("codex", home), "sk-local");
    setProvider("other");
    assert.isNull(await readCodeGoKey("codex", home));
    setProvider("missing");
    assert.isNull(await readCodeGoKey("codex", home));
    setProvider("inline");
    assert.isNull(await readCodeGoKey("codex", home));
    setProvider("inline", null);
    assert.equal(await readCodeGoKey("codex", home), "sk-bound");
  });

  it("rejects untrusted origins, proxy placeholders and malformed config without surfacing parser errors", async () => {
    await using fixture = await temporaryHome();
    const { home, directory } = fixture;
    using db = createDatabase(directory);
    const provider = db.prepare("INSERT OR REPLACE INTO providers VALUES ('local','claude',?,1)");
    for (const json of [
      claude("sk-unrelated", "https://codegoai.com.example.org"),
      claude("sk-unrelated", "https://example.org@codegoai.com"),
      claude("sk-unrelated", "https://codegoai.com:4567"),
      claude("sk-unrelated", "http://codegoai.com"),
      claude("PROXY_MANAGED"),
      claude("cg_dev_mock"),
      '{"env": "sk-private',
    ]) {
      provider.run(json);
      assert.isNull(await readCodeGoKey("claude", home));
    }
    provider.run(
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: "sk-local" } }),
    );
    assert.equal(await readCodeGoKey("claude", home), "sk-local");
  });

  it("does not create a missing CC Switch database or reuse standalone CLI credentials", async () => {
    await using fixture = await temporaryHome();
    const { home } = fixture;
    await NodeFSP.mkdir(NodePath.join(home, ".claude"));
    await NodeFSP.writeFile(NodePath.join(home, ".claude", "settings.json"), claude("sk-cli"));
    assert.isNull(await readCodeGoKey("claude", home));
    const directory = NodePath.join(home, ".codex");
    await NodeFSP.mkdir(directory);
    await NodeFSP.writeFile(
      NodePath.join(directory, "auth.json"),
      '{"OPENAI_API_KEY":"sk-unrelated"}',
    );
    const config = NodePath.join(directory, "config.toml");
    await NodeFSP.writeFile(
      config,
      `model_provider="custom"\n[model_providers.custom]\nbase_url="${base}/v1"\n`,
    );
    assert.isNull(await readCodeGoKey("codex", home));
    await NodeFSP.appendFile(config, 'experimental_bearer_token="sk-bound"');
    assert.isNull(await readCodeGoKey("codex", home));
    assert.deepEqual(await NodeFSP.readdir(fixture.directory), []);
  });
});
