import { config } from "./context.js";
import { decryptString, encryptString } from "./crypto.js";
import { db } from "./db.js";
import { HttpError } from "./errors.js";

export type ProviderId = "ergo" | "claude" | "grok";

export interface CatalogModel {
  id: string;
  label: string;
  provider: ProviderId;
  provider_name: string;
}

export const MODEL_CATALOG: CatalogModel[] = [
  { id: "amazon-ergo/ergo-pro", label: "Amazon Ergo Pro", provider: "ergo", provider_name: "Amazon Ergo" },
  { id: "amazon-ergo/ergo-lite", label: "Amazon Ergo Lite", provider: "ergo", provider_name: "Amazon Ergo" },
  { id: "anthropic/claude-sonnet-4-6", label: "Claude Sonnet 4.6", provider: "claude", provider_name: "Anthropic" },
  { id: "anthropic/claude-opus-4-6", label: "Claude Opus 4.6", provider: "claude", provider_name: "Anthropic" },
  { id: "xai/grok-3", label: "Grok 3", provider: "grok", provider_name: "Grok / Composer" },
  { id: "composer/composer-1", label: "Composer 1", provider: "grok", provider_name: "Grok / Composer" },
];

interface ProviderRow {
  id: string;
  key_iv: Buffer | null;
  key_tag: Buffer | null;
  key_data: Buffer | null;
  meta: string;
}

interface ProviderMeta {
  region?: string;
  endpoint?: string;
}

function readRow(id: ProviderId): ProviderRow | undefined {
  return db().prepare("SELECT id, key_iv, key_tag, key_data, meta FROM providers WHERE id = ?").get(id) as
    | ProviderRow
    | undefined;
}

function metaOf(row: ProviderRow | undefined, id: ProviderId): ProviderMeta {
  const parsed = row ? (JSON.parse(row.meta || "{}") as ProviderMeta) : {};
  if (id === "ergo" && !parsed.region) parsed.region = "us-east-1";
  if (id === "grok" && !parsed.endpoint) parsed.endpoint = "https://api.x.ai/v1";
  return parsed;
}

function secretOf(row: ProviderRow | undefined): string {
  if (!row?.key_data || !row.key_iv || !row.key_tag) return "";
  return decryptString(row.key_data, row.key_iv, row.key_tag, config().masterKey);
}

export function providerConfigured(id: ProviderId): boolean {
  const row = readRow(id);
  return Boolean(row?.key_data && row.key_iv && row.key_tag);
}

export function providerPublic(): {
  ergo: { configured: boolean; region: string };
  claude: { configured: boolean };
  grok: { configured: boolean; endpoint: string };
  default_model: string;
} {
  const ergo = metaOf(readRow("ergo"), "ergo");
  const grok = metaOf(readRow("grok"), "grok");
  return {
    ergo: { configured: providerConfigured("ergo"), region: ergo.region || "us-east-1" },
    claude: { configured: providerConfigured("claude") },
    grok: { configured: providerConfigured("grok"), endpoint: grok.endpoint || "https://api.x.ai/v1" },
    default_model: defaultModel(),
  };
}

export function modelsPublic(): Array<CatalogModel & { enabled: boolean }> {
  return MODEL_CATALOG.map((model) => ({ ...model, enabled: providerConfigured(model.provider) }));
}

export function defaultModel(): string {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get("default_model") as
    | { value: string }
    | undefined;
  return row?.value || "";
}

export function assertModelAllowed(model: string | null | undefined): string {
  const chosen = (model || defaultModel() || "").trim();
  if (!chosen) return "";
  const known = MODEL_CATALOG.find((item) => item.id === chosen);
  if (known && !providerConfigured(known.provider)) {
    throw new HttpError(400, `${known.label} needs a ${known.provider_name} API key`);
  }
  if (chosen.length > 160 || /[\r\n\0]/.test(chosen)) throw new HttpError(400, "Invalid model id");
  return chosen;
}

export function saveProviders(input: {
  ergo?: { api_key?: string; region?: string; clear?: boolean };
  claude?: { api_key?: string; clear?: boolean };
  grok?: { api_key?: string; endpoint?: string; clear?: boolean };
  default_model?: string;
}): void {
  saveOne("ergo", input.ergo?.api_key, input.ergo?.clear === true, {
    region: input.ergo?.region?.trim() || undefined,
  });
  saveOne("claude", input.claude?.api_key, input.claude?.clear === true, {});
  saveOne("grok", input.grok?.api_key, input.grok?.clear === true, {
    endpoint: input.grok?.endpoint?.trim() || undefined,
  });
  if (input.default_model !== undefined) {
    const model = input.default_model.trim();
    if (model) assertModelAllowed(model);
    db()
      .prepare(
        "INSERT INTO settings (key, value) VALUES ('default_model', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(model);
  }
}

function saveOne(id: ProviderId, apiKey: string | undefined, clear: boolean, metaPatch: ProviderMeta): void {
  const existing = readRow(id);
  const meta = { ...metaOf(existing, id), ...stripEmpty(metaPatch) };
  if (apiKey && /[\r\n\0]/.test(apiKey)) throw new HttpError(400, "API key contains a newline");
  let iv = existing?.key_iv ?? null;
  let tag = existing?.key_tag ?? null;
  let data = existing?.key_data ?? null;
  if (clear) {
    iv = null;
    tag = null;
    data = null;
  } else if (apiKey && apiKey.trim()) {
    const sealed = encryptString(apiKey.trim(), config().masterKey);
    iv = sealed.iv;
    tag = sealed.tag;
    data = sealed.data;
  }
  db()
    .prepare(
      `INSERT INTO providers (id, key_iv, key_tag, key_data, meta, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         key_iv = excluded.key_iv,
         key_tag = excluded.key_tag,
         key_data = excluded.key_data,
         meta = excluded.meta,
         updated_at = excluded.updated_at`,
    )
    .run(id, iv, tag, data, JSON.stringify(meta), new Date().toISOString());
}

function stripEmpty(meta: ProviderMeta): ProviderMeta {
  const next: ProviderMeta = {};
  if (meta.region) next.region = meta.region;
  if (meta.endpoint) next.endpoint = meta.endpoint;
  return next;
}

export function providerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const ergo = readRow("ergo");
  const ergoKey = secretOf(ergo);
  if (ergoKey) {
    const region = metaOf(ergo, "ergo").region || "us-east-1";
    env.ERGO_API_KEY = ergoKey;
    env.ERGO_REGION = region;
    env.AWS_REGION = region;
    env.AWS_BEARER_TOKEN_BEDROCK = ergoKey;
  }
  const claudeKey = secretOf(readRow("claude"));
  if (claudeKey) env.ANTHROPIC_API_KEY = claudeKey;
  const grok = readRow("grok");
  const grokKey = secretOf(grok);
  if (grokKey) {
    const endpoint = metaOf(grok, "grok").endpoint || "https://api.x.ai/v1";
    env.XAI_API_KEY = grokKey;
    env.XAI_BASE_URL = endpoint;
    env.OPENAI_BASE_URL = endpoint;
  }
  return env;
}
