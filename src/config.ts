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
  sessionTtlMs: number;
  secureCookies: boolean;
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

export function loadConfig(): Config {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
  fs.mkdirSync(dataDir, { recursive: true });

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
    sessionTtlMs: (Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours : 168) * 60 * 60 * 1000,
    secureCookies: publicUrl.startsWith("https://"),
  };
}
