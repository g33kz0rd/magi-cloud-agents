import { config } from "./context.js";
import { decryptString, encryptString } from "./crypto.js";
import { db } from "./db.js";
import { HttpError } from "./errors.js";

export type ProviderId = "mantle" | "claude" | "grok";
export type ModelCli = "opencode" | "cursor-cli";

export interface CatalogModel {
  id: string;
  label: string;
  provider: ProviderId;
  provider_name: string;
  clis: ModelCli[];
}

/** Mantle ids match the local OpenCode provider. Anthropic ids are the existing catalog. */
export const MODEL_CATALOG: CatalogModel[] = [
  { id: "bedrock-mantle-oss/moonshot.kimi-k3", label: "Kimi K3 - 1M Context (Mantle)", provider: "mantle", provider_name: "Bedrock Mantle", clis: ["opencode"] },
  { id: "bedrock-mantle-oss/qwen.qwen3-coder-480b-a35b-instruct", label: "Qwen3 Coder 480B (Mantle)", provider: "mantle", provider_name: "Bedrock Mantle", clis: ["opencode"] },
  { id: "bedrock-mantle-oss/deepseek.v3.2", label: "DeepSeek V3.2 (Mantle)", provider: "mantle", provider_name: "Bedrock Mantle", clis: ["opencode"] },
  { id: "anthropic/claude-sonnet-4-6", label: "Claude Sonnet 4.6", provider: "claude", provider_name: "Anthropic", clis: ["opencode"] },
  { id: "anthropic/claude-opus-4-6", label: "Claude Opus 4.6", provider: "claude", provider_name: "Anthropic", clis: ["opencode"] },
  { id: "grok-4.7", label: "Grok 4.7", provider: "grok", provider_name: "Grok / Composer", clis: ["cursor-cli"] },
  { id: "grok-4.6", label: "Grok 4.6", provider: "grok", provider_name: "Grok / Composer", clis: ["cursor-cli"] },
  { id: "composer-2.5", label: "Composer 2.5", provider: "grok", provider_name: "Grok / Composer", clis: ["cursor-cli"] },
];

export function modelsForCli(cli: ModelCli): CatalogModel[] {
  return MODEL_CATALOG.filter((model) => model.clis.includes(cli));
}

/** Keep a model the CLI can run. Otherwise use the saved default, then the first model for that CLI. */
export function resolveCatalogModel(model: string | null | undefined, cli: ModelCli, fallbackDefault = ""): string {
  const available = modelsForCli(cli);
  const chosen = (model || "").trim();
  if (available.some((item) => item.id === chosen)) return chosen;
  const preferred = fallbackDefault.trim();
  if (available.some((item) => item.id === preferred)) return preferred;
  return available[0]?.id || "";
}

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
  if (id === "mantle" && !parsed.region) parsed.region = "us-east-2";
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
  mantle: { configured: boolean; region: string };
  claude: { configured: boolean };
  grok: { configured: boolean; endpoint: string };
  default_model: string;
  default_agent: ModelCli;
} {
  const mantle = metaOf(readRow("mantle"), "mantle");
  const grok = metaOf(readRow("grok"), "grok");
  return {
    mantle: { configured: providerConfigured("mantle"), region: mantle.region || "us-east-2" },
    claude: { configured: providerConfigured("claude") },
    grok: { configured: providerConfigured("grok"), endpoint: grok.endpoint || "https://api.x.ai/v1" },
    default_model: defaultModel(),
    default_agent: defaultAgent(),
  };
}

function modelEnabled(model: CatalogModel): boolean {
  if (model.clis.length === 1 && model.clis[0] === "cursor-cli") return true;
  return providerConfigured(model.provider);
}

export function modelsPublic(): Array<CatalogModel & { enabled: boolean }> {
  return MODEL_CATALOG.map((model) => ({ ...model, enabled: modelEnabled(model) }));
}

export function defaultModel(): string {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get("default_model") as
    | { value: string }
    | undefined;
  return row?.value || "";
}

export function normalizeDefaultAgent(value: string | null | undefined): ModelCli {
  return value === "opencode" ? "opencode" : "cursor-cli";
}

export function defaultAgent(): ModelCli {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get("default_agent") as
    | { value: string }
    | undefined;
  return normalizeDefaultAgent(row?.value);
}

export function assertModelAllowed(model: string | null | undefined): string {
  const chosen = (model || defaultModel() || "").trim();
  if (!chosen) return "";
  const known = MODEL_CATALOG.find((item) => item.id === chosen);
  if (known && !modelEnabled(known)) {
    throw new HttpError(400, `${known.label} needs a ${known.provider_name} API key`);
  }
  if (chosen.length > 160 || /[\r\n\0]/.test(chosen)) throw new HttpError(400, "Invalid model id");
  return chosen;
}

export function saveProviders(input: {
  mantle?: { api_key?: string; region?: string; clear?: boolean };
  claude?: { api_key?: string; clear?: boolean };
  grok?: { api_key?: string; endpoint?: string; clear?: boolean };
  default_model?: string;
  default_agent?: string;
}): void {
  saveOne("mantle", input.mantle?.api_key, input.mantle?.clear === true, {
    region: input.mantle?.region?.trim() || undefined,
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
  if (input.default_agent !== undefined) {
    const agent = input.default_agent.trim();
    if (agent !== "opencode" && agent !== "cursor-cli") throw new HttpError(400, "Invalid default agent");
    db()
      .prepare(
        "INSERT INTO settings (key, value) VALUES ('default_agent', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(agent);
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
  const mantle = readRow("mantle");
  const mantleKey = secretOf(mantle);
  if (mantleKey) {
    const region = metaOf(mantle, "mantle").region || "us-east-2";
    env.AWS_REGION = region;
    env.AWS_BEARER_TOKEN_BEDROCK = mantleKey;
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
