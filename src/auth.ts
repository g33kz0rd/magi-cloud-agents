import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OAuth2Client } from "google-auth-library";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "./context.js";
import { db } from "./db.js";
import { HttpError } from "./errors.js";
import { lanRequestAllowed } from "./lan.js";
import { safeEqual, sha256 } from "./crypto.js";

const COOKIE = "ca_session";

export interface Identity {
  email: string;
}

interface WebSessionRow {
  id: string;
  email: string;
  expires_at: number;
}

let setupFails = 0;
let setupLockedUntil = 0;
let lanFails = 0;
let lanLockedUntil = 0;

export function lanLoginAllowed(request: FastifyRequest): boolean {
  if (!config().lanPassword) return false;
  const forwarded = request.headers["x-forwarded-for"];
  const hops = Array.isArray(forwarded) ? forwarded : forwarded ? forwarded.split(",") : [];
  return lanRequestAllowed(request.headers.host || "", request.socket.remoteAddress || "", hops);
}

export function googleEnabled(): boolean {
  const cfg = config();
  return Boolean(cfg.googleClientId && cfg.googleClientSecret);
}

function oauthClient(): OAuth2Client {
  const cfg = config();
  return new OAuth2Client(cfg.googleClientId, cfg.googleClientSecret, `${cfg.publicUrl}/auth/google/callback`);
}

export function beginGoogleLogin(): string {
  if (!googleEnabled()) throw new HttpError(503, "Google OAuth is not configured");
  const state = randomBytes(24).toString("hex");
  db().prepare("INSERT INTO oauth_states (state, created_at) VALUES (?, ?)").run(state, Date.now());
  db().prepare("DELETE FROM oauth_states WHERE created_at < ?").run(Date.now() - 10 * 60 * 1000);
  return oauthClient().generateAuthUrl({
    access_type: "online",
    scope: ["openid", "email", "profile"],
    prompt: "select_account",
    state,
  });
}

export async function finishGoogleLogin(code: string, state: string): Promise<string> {
  const row = db().prepare("SELECT state FROM oauth_states WHERE state = ?").get(state) as
    | { state: string }
    | undefined;
  db().prepare("DELETE FROM oauth_states WHERE state = ?").run(state);
  if (!row) throw new HttpError(400, "Login state expired. Try again.");
  const client = oauthClient();
  const { tokens } = await client.getToken(code);
  if (!tokens.id_token) throw new HttpError(401, "Google did not return an identity token");
  const ticket = await client.verifyIdToken({
    idToken: tokens.id_token,
    audience: config().googleClientId,
  });
  const payload = ticket.getPayload();
  const email = payload?.email?.toLowerCase() || "";
  if (!email || payload?.email_verified !== true) {
    throw new HttpError(403, "Google account email is not verified");
  }
  if (email !== config().allowedEmail) {
    throw new HttpError(403, "This Google account is not allowed");
  }
  return createWebSession(email);
}

function passwordMatches(email: string, password: string): boolean {
  const now = Date.now();
  if (now < lanLockedUntil) throw new HttpError(429, "Too many attempts. Wait a minute and try again.");
  const cfg = config();
  const expected = cfg.lanPassword;
  if (!expected) throw new HttpError(503, "Local password login is not configured");
  const emailOk = email.trim().toLowerCase() === cfg.allowedEmail;
  const passwordOk = safeEqual(sha256(password), sha256(expected));
  if (emailOk && passwordOk) {
    lanFails = 0;
    return true;
  }
  lanFails += 1;
  if (lanFails >= 5) {
    lanFails = 0;
    lanLockedUntil = now + 60_000;
  }
  return false;
}

export function loginWithPassword(email: string, password: string): string {
  if (!passwordMatches(email, password)) throw new HttpError(401, "Email or password was not accepted");
  return createWebSession(config().allowedEmail);
}

export function loginWithSetupToken(token: string): string {
  const now = Date.now();
  if (now < setupLockedUntil) throw new HttpError(429, "Too many attempts. Wait a minute and try again.");
  const file = setupTokenPath();
  const expected = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  if (!expected || !safeEqual(token.trim(), expected)) {
    setupFails += 1;
    if (setupFails >= 5) {
      setupFails = 0;
      setupLockedUntil = now + 60_000;
    }
    throw new HttpError(401, "Setup token was not accepted");
  }
  fs.rmSync(file, { force: true });
  setupFails = 0;
  return createWebSession(config().allowedEmail);
}

export function ensureSetupToken(): string | null {
  const file = setupTokenPath();
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8").trim()) return file;
  const token = randomBytes(24).toString("hex");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return file;
}

export function issueSetupToken(): string {
  const token = randomBytes(24).toString("hex");
  const file = setupTokenPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}

function setupTokenPath(): string {
  return path.join(config().dataDir, "setup-token");
}

function createWebSession(email: string): string {
  const id = randomBytes(32).toString("hex");
  const cfg = config();
  db()
    .prepare("INSERT INTO web_sessions (id, email, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(id, email, Date.now() + cfg.sessionTtlMs, new Date().toISOString());
  return id;
}

export function setSessionCookie(reply: FastifyReply, sessionId: string, secure?: boolean): void {
  const cfg = config();
  reply.setCookie(COOKIE, sessionId, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: secure ?? cfg.secureCookies,
    maxAge: Math.floor(cfg.sessionTtlMs / 1000),
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(COOKIE, { path: "/" });
}

export function destroyRequestSession(request: FastifyRequest): void {
  const id = request.cookies?.[COOKIE];
  if (id) db().prepare("DELETE FROM web_sessions WHERE id = ?").run(id);
}

function identifyBasic(request: FastifyRequest, token: string): Identity | null {
  if (!lanLoginAllowed(request)) return null;
  const decoded = Buffer.from(token, "base64").toString("utf8");
  const sep = decoded.indexOf(":");
  if (sep < 1) return null;
  if (!passwordMatches(decoded.slice(0, sep), decoded.slice(sep + 1))) return null;
  return { email: config().allowedEmail };
}

export async function identify(request: FastifyRequest): Promise<Identity | null> {
  const header = request.headers.authorization;
  if (header?.toLowerCase().startsWith("basic ")) {
    return identifyBasic(request, header.slice(6).trim());
  }
  if (header?.toLowerCase().startsWith("bearer ")) {
    return identifyBearer(header.slice(7).trim());
  }
  const cookie = request.cookies?.[COOKIE];
  if (!cookie) return null;
  const row = db()
    .prepare("SELECT id, email, expires_at FROM web_sessions WHERE id = ?")
    .get(cookie) as WebSessionRow | undefined;
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    db().prepare("DELETE FROM web_sessions WHERE id = ?").run(row.id);
    return null;
  }
  if (row.email.toLowerCase() !== config().allowedEmail) return null;
  return { email: row.email.toLowerCase() };
}

async function identifyBearer(token: string): Promise<Identity | null> {
  if (!token) return null;
  const cfg = config();
  if (safeEqual(token, cfg.internalToken)) return { email: cfg.allowedEmail };
  if (token.startsWith("mcp_live_")) {
    const row = db()
      .prepare("SELECT id, revoked FROM mcp_keys WHERE hash = ?")
      .get(sha256(token)) as { id: string; revoked: number } | undefined;
    if (!row || row.revoked) return null;
    db().prepare("UPDATE mcp_keys SET last_used_at = ? WHERE id = ?").run(new Date().toISOString(), row.id);
    return { email: cfg.allowedEmail };
  }
  const email = await googleEmail(token);
  if (!email) return null;
  if (email !== cfg.allowedEmail) throw new HttpError(403, "This Google account is not allowed");
  return { email };
}

async function googleEmail(token: string): Promise<string | null> {
  const cfg = config();
  if (!cfg.googleClientId) return null;
  if (token.split(".").length === 3) {
    try {
      const client = new OAuth2Client(cfg.googleClientId);
      const ticket = await client.verifyIdToken({ idToken: token, audience: cfg.googleClientId });
      const payload = ticket.getPayload();
      if (payload?.email && payload.email_verified === true) return payload.email.toLowerCase();
    } catch {
      // Access tokens are not ID tokens. Fall through to userinfo.
    }
  }
  const response = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) return null;
  const body = (await response.json()) as { email?: string; email_verified?: boolean | string };
  const verified = body.email_verified === true || body.email_verified === "true";
  if (!body.email || !verified) return null;
  return body.email.toLowerCase();
}

export function listMcpKeys(): Array<{
  id: string;
  prefix: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  revoked: boolean;
}> {
  const rows = db()
    .prepare(
      "SELECT id, prefix, label, created_at, last_used_at, revoked FROM mcp_keys ORDER BY created_at DESC",
    )
    .all() as Array<{
    id: string;
    prefix: string;
    label: string;
    created_at: string;
    last_used_at: string | null;
    revoked: number;
  }>;
  return rows.map((row) => ({ ...row, revoked: row.revoked === 1 }));
}

export function createMcpKey(label: string): { id: string; prefix: string; token: string } {
  const token = `mcp_live_${randomBytes(24).toString("hex")}`;
  const id = `key_${randomBytes(6).toString("hex")}`;
  const prefix = token.slice(0, 16);
  db()
    .prepare(
      "INSERT INTO mcp_keys (id, prefix, hash, label, revoked, created_at) VALUES (?, ?, ?, ?, 0, ?)",
    )
    .run(id, prefix, sha256(token), label.slice(0, 80), new Date().toISOString());
  return { id, prefix, token };
}

export function revokeMcpKey(id: string): void {
  const result = db().prepare("UPDATE mcp_keys SET revoked = 1 WHERE id = ? AND revoked = 0").run(id);
  if (result.changes === 0) throw new HttpError(404, "API key not found");
}
