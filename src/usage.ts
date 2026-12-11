import { binaryExists, resolveBinary } from "./agents.js";
import { run } from "./proc.js";

/** Plan limit reported by `grok usage --json` for the signed-in cursor/grok account. */
export interface PlanUsage {
  available: boolean;
  status: string;
  plan: string | null;
  period: string | null;
  used_percent: number | null;
  resets_at: string | null;
  payg_mode: string | null;
  payg_used_cents: number | null;
  detail: string | null;
  checked_at: string;
}

const TTL_MS = 45_000;
let cached: { at: number; value: PlanUsage } | null = null;
let pending: Promise<PlanUsage> | null = null;

export function parsePlanUsage(stdout: string, stderr: string, code: number, checkedAt = new Date().toISOString()): PlanUsage {
  const parsed = extractJson(stdout);
  if (parsed) return fromJson(parsed, checkedAt);
  const message = scrub(`${stderr}\n${stdout}`);
  return unavailable(message || (code === 0 ? "cursor/grok usage returned no plan" : "cursor/grok usage failed"), checkedAt);
}

export function planUsage(options: { fresh?: boolean; now?: number } = {}): Promise<PlanUsage> {
  const now = options.now ?? Date.now();
  if (!options.fresh && cached && now - cached.at < TTL_MS) return Promise.resolve(cached.value);
  if (pending) return pending;
  pending = readPlanUsage()
    .then((value) => {
      cached = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

async function readPlanUsage(): Promise<PlanUsage> {
  const checkedAt = new Date().toISOString();
  const bin = resolveBinary("cursor-cli");
  if (!(await binaryExists(bin))) return unavailable("cursor/grok CLI is not installed", checkedAt);
  const result = await run(bin, ["usage", "--json"], { timeoutMs: 12_000 });
  return parsePlanUsage(result.stdout, result.stderr, result.code, checkedAt);
}

function fromJson(value: unknown, checkedAt: string): PlanUsage {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return unavailable("cursor/grok usage returned no plan", checkedAt);
  }
  const row = value as Record<string, unknown>;
  const payg = row.payAsYouGo && typeof row.payAsYouGo === "object" && !Array.isArray(row.payAsYouGo)
    ? (row.payAsYouGo as Record<string, unknown>)
    : null;
  const used = numberOrNull(row.usedPercent);
  const status = clip(stringOr(row.status, "unknown"), 40);
  const partial = detailOf(row.partialFailure);
  const available = status === "ok" || used != null;
  return {
    available,
    status,
    plan: shortText(row.plan),
    period: shortText(row.period),
    used_percent: used == null ? null : Math.max(0, used),
    resets_at: isoOrNull(row.resetsAt),
    payg_mode: payg ? shortText(payg.mode) : null,
    payg_used_cents: payg ? numberOrNull(payg.usedCents) : null,
    detail: partial || (available ? null : "cursor/grok usage failed"),
    checked_at: checkedAt,
  };
}

function unavailable(detail: string, checkedAt: string): PlanUsage {
  return {
    available: false,
    status: "unavailable",
    plan: null,
    period: null,
    used_percent: null,
    resets_at: null,
    payg_mode: null,
    payg_used_cents: null,
    detail: scrub(detail) || "cursor/grok usage failed",
    checked_at: checkedAt,
  };
}

function extractJson(stdout: string): unknown | null {
  const raw = stdout.trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return null;
  return new Date(time).toISOString();
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function shortText(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return clip(scrub(value.trim()), 80) || null;
}

function detailOf(value: unknown): string | null {
  if (value == null || value === false) return null;
  if (typeof value === "string") return clip(scrub(value), 240) || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return clip(scrub(JSON.stringify(value)), 240) || null;
  } catch {
    return null;
  }
}

function scrub(text: string): string {
  return text
    .replace(/\b(sk|xai|ghp|github_pat|bearer)[-_][A-Za-z0-9._-]+/gi, "[redacted]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
