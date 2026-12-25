import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface Config {
  host: string;
  port: number;
  publicUrl: string;
  allowedEmail: string;
  googleClientId: string;
  googleClientSecret: string;
  masterKey: Buffer;
  dataDir: string;
  reposRoot: string;
  internalToken: string;
  lanPassword: string;
  sessionTtlMs: number;
  secureCookies: boolean;
  telegramBotToken: string;
  telegramAllowedUsername: string;
}

function masterKeyFrom(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  return createHash("sha256").update(trimmed, "utf8").digest();
}

function readOrCreateSecret(file: string, bytes: number): string {
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const value = randomBytes(bytes).toString("hex");
  fs.writeFileSync(file, `${value}\n`, { mode: 0o600 });
  return value;
}

function loadEnvFile(file: string): void {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key]) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function loadDotEnv(): void {
  loadEnvFile(path.join(process.cwd(), ".env"));
}

export function loadConfig(): Config {
  loadDotEnv();
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
  fs.mkdirSync(dataDir, { recursive: true });
  // Live secrets usually live in /etc/cloud-agent.env. This file lets the bot
  // token be installed without rewriting that root-owned file.
  loadEnvFile(path.join(dataDir, "telegram.env"));

  const masterRaw =
    process.env.MASTER_ENCRYPTION_KEY?.trim() ||
    readOrCreateSecret(path.join(dataDir, "master.key"), 32);
  const internalToken =
    process.env.CLOUD_AGENT_API_TOKEN?.trim() ||
    readOrCreateSecret(path.join(dataDir, "api.token"), 32);

  const publicUrl = (process.env.PUBLIC_URL || `http://127.0.0.1:${process.env.PORT || "4000"}`).replace(
    /\/$/,
    "",
  );
  const ttlHours = Number(process.env.SESSION_TTL_HOURS || "168");

  return {
    host: process.env.HOST || "0.0.0.0",
    port: Number(process.env.PORT || "4000"),
    publicUrl,
    allowedEmail: (process.env.ALLOWED_GOOGLE_EMAIL || "im.geekah@gmail.com").toLowerCase(),
    googleClientId: process.env.GOOGLE_CLIENT_ID?.trim() || "",
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() || "",
    masterKey: masterKeyFrom(masterRaw),
    dataDir,
    reposRoot: process.env.REPOS_ROOT || path.join(dataDir, "repos"),
    internalToken,
    lanPassword: process.env.LAN_LOGIN_PASSWORD?.trim() || "",
    sessionTtlMs: (Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours : 168) * 60 * 60 * 1000,
    secureCookies: publicUrl.startsWith("https://"),
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN?.trim() || "",
    telegramAllowedUsername: (process.env.TELEGRAM_ALLOWED_USERNAME?.trim() || "g33kz0rd").replace(/^@/, ""),
  };
}
