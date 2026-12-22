// oxlint-disable effecttsgo/node-builtin-import -- read only CC Switch's external SQLite database and device settings.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";

type Source = "claude" | "codex";

const optionalString = Schema.optional(Schema.NullOr(Schema.String));
const decodeSettings = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ currentProviderClaude: optionalString, currentProviderCodex: optionalString }),
  ),
);
const decodeClaude = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      env: Schema.Struct({
        ANTHROPIC_BASE_URL: Schema.String,
        ANTHROPIC_AUTH_TOKEN: optionalString,
        ANTHROPIC_API_KEY: optionalString,
      }),
    }),
  ),
);
const codexAuth = Schema.Struct({ OPENAI_API_KEY: optionalString });
const decodeCodex = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      auth: Schema.optional(Schema.NullOr(codexAuth)),
      env: Schema.optional(codexAuth),
      base_url: optionalString,
      baseURL: optionalString,
      config: Schema.String,
    }),
  ),
);
const codexProvider = Schema.Struct({
  base_url: optionalString,
  experimental_bearer_token: optionalString,
  env_key: optionalString,
});
const decodeToml = Schema.decodeUnknownSync(
  Schema.Struct({
    ...codexProvider.fields,
    model_provider: optionalString,
    model_providers: Schema.optional(Schema.Record(Schema.String, codexProvider)),
  }),
);

function isCodeGo(endpoint: string | null | undefined) {
  const url = endpoint && URL.parse(endpoint);
  return (
    url &&
    url.protocol === "https:" &&
    url.host === "codegoai.com" &&
    !url.username &&
    !url.password
  );
}

function uniqueKey(...values: Array<string | null | undefined>) {
  const keys = new Set(values.map((value) => value?.trim()).filter(Boolean));
  const [key] = keys;
  return keys.size === 1 && key && /^sk-[a-zA-Z0-9_-]+$/.test(key) ? key : null;
}

function claudeKey(json: string) {
  const { env } = decodeClaude(json);
  if (!isCodeGo(env.ANTHROPIC_BASE_URL)) return null;
  return uniqueKey(env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_API_KEY);
}

function codexKey(json: string) {
  const stored = decodeCodex(json);
  const config = decodeToml(parseToml(stored.config));
  const provider = config.model_provider ? config.model_providers?.[config.model_provider] : config;
  if (!provider || !isCodeGo(provider.base_url)) return null;
  if (provider.env_key && provider.env_key !== "OPENAI_API_KEY") return null;
  const override = stored.base_url ?? stored.baseURL;
  if (override != null && !isCodeGo(override)) return null;
  return uniqueKey(
    provider.experimental_bearer_token,
    stored.env?.OPENAI_API_KEY,
    stored.auth?.OPENAI_API_KEY,
  );
}

function selectedKey(databasePath: string, source: Source, id: string | null | undefined) {
  const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true, allowExtension: false });
  try {
    // Device settings override the synced database. A stale ID must never select another account.
    const rows =
      id == null
        ? db
            .prepare(
              "SELECT settings_config FROM providers WHERE app_type = ? AND is_current = 1 LIMIT 2",
            )
            .all(source)
        : db
            .prepare("SELECT settings_config FROM providers WHERE app_type = ? AND id = ? LIMIT 2")
            .all(source, id);
    const json = rows.length === 1 ? rows[0]?.settings_config : undefined;
    if (typeof json !== "string") return null;
    return source === "claude" ? claudeKey(json) : codexKey(json);
  } finally {
    db.close();
  }
}

async function readSettings(path: string) {
  try {
    return decodeSettings(await NodeFSP.readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function readCodeGoKey(source: Source, home: string): Promise<string | null> {
  try {
    const directory = NodePath.join(home, ".cc-switch");
    const settings = await readSettings(NodePath.join(directory, "settings.json"));
    const selected =
      source === "claude" ? settings?.currentProviderClaude : settings?.currentProviderCodex;
    return selectedKey(NodePath.join(directory, "cc-switch.db"), source, selected);
  } catch {
    // Parser errors can include credential-bearing source lines.
    return null;
  }
}
