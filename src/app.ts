import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import {
  beginGoogleLogin,
  clearSessionCookie,
  createMcpKey,
  destroyRequestSession,
  finishGoogleLogin,
  googleEnabled,
  identify,
  lanLoginAllowed,
  listMcpKeys,
  passwordLoginAllowed,
  loginWithPassword,
  revokeMcpKey,
  setSessionCookie,
} from "./auth.js";
import { config } from "./context.js";
import { db } from "./db.js";
import { HttpError } from "./errors.js";
import { hostInfo } from "./host.js";
import { handleMcp } from "./mcp.js";
import { modelsPublic, providerPublic, saveProviders } from "./providers.js";
import { latestSessionPage, saveSessionPage } from "./page-db.js";
import { parseAppPath } from "./page-path.js";
import { attachPty } from "./pty.js";
import { createGithubRepo, findRepo, githubOwnerName, githubRepos, listRepos, queueClone, repoInfo, repoStatus, syncRepo, updateRepoTargets } from "./repos.js";
import { archiveInactiveSessions, archiveSession, attachSession, changeModel, createSession, executePlan, renameSession, requireSession, resumeSession, sessionDropDir, sessionInfo, suspendSession, unarchiveSession } from "./sessions.js";
import { allowsHtmlView } from "./terminal-view.js";
import {
  deleteRepoUploads,
  discardStage,
  listRepoUploads,
  MAX_UPLOAD_BYTES,
  newUploadToken,
  prepareUploadFile,
  resolveRepoUpload,
  saveStagedUpload,
  uploadOpenType,
  uploadStore,
} from "./uploads.js";
import { planUsage } from "./usage.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const indexHtml = path.join(root, "public", "index.html");
/** Changes on every process start so an open page can tell a restart from a blip. */
const processBoot = randomBytes(8).toString("hex");

function appVersion(): string {
  try {
    return fs.readFileSync(path.join(root, "VERSION"), "utf8").trim() || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function publicPath(url: string): string {
  return url.split("?")[0] || "/";
}

function sendIndex(reply: FastifyReply) {
  return reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(fs.readFileSync(indexHtml));
}

function needsAuth(url: string): boolean {
  const pathname = publicPath(url);
  if (pathname === "/api/auth/config") return false;
  return pathname.startsWith("/api/");
}

function parseRepoRef(rest: string): { key: string; action: "info" | "status" | "sync" | "files" | "file" } {
  for (const action of ["status", "sync", "files", "file"] as const) {
    const suffix = `/${action}`;
    if (!rest.endsWith(suffix)) continue;
    const prefix = rest.slice(0, -suffix.length);
    if (prefix.includes("/") || prefix.startsWith("repo_")) return { key: prefix, action };
  }
  return { key: rest, action: "info" };
}

function savedUploads(): string {
  return uploadStore(config().dataDir);
}

function sessionTitles(ids: string[]): Map<string, string> {
  const titles = new Map<string, string>();
  if (!ids.length) return titles;
  const unique = [...new Set(ids)];
  const placeholders = unique.map(() => "?").join(",");
  const rows = db()
    .prepare(`SELECT id, title FROM agent_sessions WHERE id IN (${placeholders})`)
    .all(...unique) as Array<{ id: string; title: string }>;
  for (const row of rows) titles.set(row.id, row.title || "");
  return titles;
}

function contentDisposition(name: string, inline: boolean): string {
  const base = path.basename(name).replace(/[\r\n"]/g, "_") || "file";
  const encoded = encodeURIComponent(base);
  return `${inline ? "inline" : "attachment"}; filename="${base}"; filename*=UTF-8''${encoded}`;
}

async function guard(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  try {
    const identity = await identify(request);
    if (!identity) {
      reply.code(401).send({ error: "unauthorized" });
      return false;
    }
    return true;
  } catch (err) {
    if (err instanceof HttpError) reply.code(err.status).send({ error: err.message });
    else reply.code(500).send({ error: "internal error" });
    return false;
  }
}

function sendError(reply: FastifyReply, err: unknown, log: { error: (error: unknown) => void }): void {
  if (reply.sent) return;
  if (err instanceof HttpError) {
    reply.code(err.status).send({ error: err.message });
    return;
  }
  log.error(err);
  reply.code(500).send({ error: "internal error" });
}

export async function buildApp() {
  const app = Fastify({ logger: { level: "info" }, bodyLimit: 8 * 1024 * 1024, trustProxy: true });
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: MAX_UPLOAD_BYTES }, (_request, body, done) => {
    done(null, body);
  });
  await app.register(cookie);
  await app.register(websocket);

  app.addHook("preHandler", async (request, reply) => {
    if (!needsAuth(request.url)) return;
    const ok = await guard(request, reply);
    if (!ok) return reply;
  });

  app.get("/health", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return { ok: true, service: "cloud-agent", boot: processBoot };
  });
  app.get("/version", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return { ok: true, service: "cloud-agent", version: appVersion(), boot: processBoot };
  });

  app.get("/", async (_request, reply) => sendIndex(reply));
  app.get("/terminal-html.js", async (_request, reply) => {
    reply.type("text/javascript; charset=utf-8").header("cache-control", "no-store");
    return fs.readFileSync(path.join(root, "public", "terminal-html.js"));
  });

  app.get("/api/auth/config", async (request) => ({
    google: googleEnabled(),
    lan_login: lanLoginAllowed(request),
    password_login: passwordLoginAllowed(request),
    allowed_email: config().allowedEmail,
    public_url: config().publicUrl,
    mcp_url: `${config().publicUrl}/mcp`,
  }));

  app.get("/auth/google", async (_request, reply) => {
    try {
      return reply.redirect(beginGoogleLogin());
    } catch (err) {
      const message = err instanceof HttpError ? err.message : "Google login is unavailable";
      return reply.redirect(`/?login_error=${encodeURIComponent(message)}`);
    }
  });

  app.get("/auth/google/callback", async (request, reply) => {
    const query = request.query as { code?: string; state?: string; error?: string };
    try {
      if (query.error) throw new HttpError(401, query.error);
      if (!query.code || !query.state) throw new HttpError(400, "Missing Google login code");
      const sessionId = await finishGoogleLogin(query.code, query.state);
      setSessionCookie(reply, sessionId, request.protocol === "https");
      return reply.redirect("/");
    } catch (err) {
      const message = err instanceof HttpError ? err.message : "Login failed";
      return reply.redirect(`/?login_error=${encodeURIComponent(message)}`);
    }
  });

  app.post("/auth/login", async (request, reply) => {
    try {
      if (!config().lanPassword) throw new HttpError(503, "Password login is not configured");
      if (!passwordLoginAllowed(request)) {
        throw new HttpError(403, "Password login is unavailable while Google sign-in is available");
      }
      const body = request.body as { email?: string; password?: string };
      const sessionId = loginWithPassword(body.email || "", body.password || "");
      setSessionCookie(reply, sessionId, request.protocol === "https");
      return { ok: true, email: config().allowedEmail };
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/auth/logout", async (request, reply) => {
    destroyRequestSession(request);
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get("/api/me", async () => ({ email: config().allowedEmail }));

  app.get("/api/host", async (_request, reply) => {
    try {
      return await hostInfo();
    } catch (err) {
      sendError(reply, err, app.log);
    }
  });

  app.get("/api/usage", async (request, reply) => {
    try {
      const fresh = (request.query as { fresh?: string }).fresh === "1";
      return await planUsage({ fresh });
    } catch (err) {
      sendError(reply, err, app.log);
    }
  });

  app.get("/api/providers", async () => providerPublic());
  app.get("/api/models", async () => ({ models: modelsPublic() }));
  app.put("/api/providers", async (request, reply) => {
    try {
      saveProviders(request.body as Parameters<typeof saveProviders>[0]);
      return providerPublic();
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.get("/api/mcp-keys", async () => ({ keys: listMcpKeys() }));
  app.post("/api/mcp-keys", async (request, reply) => {
    try {
      const body = request.body as { label?: string };
      return createMcpKey((body.label || "gemini").trim() || "gemini");
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });
  app.delete("/api/mcp-keys/:id", async (request, reply) => {
    try {
      revokeMcpKey((request.params as { id: string }).id);
      return { ok: true };
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.get("/api/github/repos", async (_request, reply) => {
    try {
      return await githubRepos();
    } catch (err) {
      sendError(reply, err, app.log);
    }
  });

  app.get("/api/repos", async () => ({ ...listRepos(), github_owner: await githubOwnerName() }));
  app.post("/api/repos/async", async (request, reply) => {
    try {
      const body = request.body as { repo?: string; prod_url?: string; dev_url?: string | null };
      if (!body.repo) throw new HttpError(400, "repo is required");
      return queueClone({ repo: body.repo, prod_url: body.prod_url, dev_url: body.dev_url });
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });
  app.post("/api/repos/create", async (request, reply) => {
    try {
      const body = request.body as { name?: string; private?: boolean };
      if (!body.name?.trim()) throw new HttpError(400, "Repository name is required");
      return await createGithubRepo({ name: body.name, isPrivate: body.private === true });
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.get("/api/repos/*", async (request, reply) => {
    try {
      const rest = (request.params as { "*": string })["*"];
      const ref = parseRepoRef(rest);
      if (ref.action === "sync") throw new HttpError(404, "Not found");
      if (ref.action === "status") {
        const query = request.query as { path?: string };
        return await repoStatus(ref.key, typeof query.path === "string" ? query.path : "");
      }
      if (ref.action === "files") {
        const repo = findRepo(ref.key);
        const files = listRepoUploads(savedUploads(), repo.slug);
        const titles = sessionTitles(files.map((file) => file.session_id));
        return {
          repo: repo.slug,
          files: files.map((file) => ({
            ...file,
            title: titles.get(file.session_id) || "",
          })),
        };
      }
      if (ref.action === "file") {
        const repo = findRepo(ref.key);
        const query = request.query as { session?: string; name?: string };
        const sessionId = typeof query.session === "string" ? query.session : "";
        const name = typeof query.name === "string" ? query.name : "";
        const file = resolveRepoUpload(savedUploads(), repo.slug, sessionId, name);
        if (!file) throw new HttpError(404, "File not found");
        const opened = uploadOpenType(name);
        return reply
          .header("cache-control", "no-store")
          .header("x-content-type-options", "nosniff")
          .header("content-disposition", contentDisposition(name, opened.inline))
          .type(opened.type)
          .send(fs.createReadStream(file));
      }
      return repoInfo(ref.key);
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/repos/*", async (request, reply) => {
    try {
      const rest = (request.params as { "*": string })["*"];
      const ref = parseRepoRef(rest);
      if (ref.action === "files") {
        const repo = findRepo(ref.key);
        const body = (request.body ?? {}) as { all?: boolean; files?: Array<{ session_id?: string; path?: string }> };
        const removed = body.all === true
          ? deleteRepoUploads(savedUploads(), repo.slug, { all: true })
          : deleteRepoUploads(savedUploads(), repo.slug, {
              files: Array.isArray(body.files)
                ? body.files.map((item) => ({
                    session_id: typeof item?.session_id === "string" ? item.session_id : "",
                    path: typeof item?.path === "string" ? item.path : "",
                  }))
                : [],
            });
        return { ok: true, removed, files: listRepoUploads(savedUploads(), repo.slug).length };
      }
      if (ref.action !== "sync") throw new HttpError(404, "Not found");
      const body = (request.body ?? {}) as { path?: string };
      return await syncRepo(ref.key, typeof body.path === "string" ? body.path : "");
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.patch("/api/repos/*", async (request, reply) => {
    try {
      const rest = (request.params as { "*": string })["*"];
      const body = request.body as { prod_url?: string; dev_url?: string | null };
      if (!body.prod_url) return repoInfo(rest);
      return repoInfo(
        updateRepoTargets(rest, body.prod_url, body.dev_url ? body.dev_url : null).id,
      );
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions", async (request, reply) => {
    try {
      return await createSession(request.body as Parameters<typeof createSession>[0]);
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions/execute-plan", async (request, reply) => {
    try {
      return await executePlan(request.body as Parameters<typeof executePlan>[0]);
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions/archive-inactive", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as { repo?: string };
      return await archiveInactiveSessions(String(body.repo || ""));
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.get("/api/sessions/:id", async (request, reply) => {
    try {
      return await sessionInfo((request.params as { id: string }).id);
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions/:id/archive", async (request, reply) => {
    try {
      return await archiveSession((request.params as { id: string }).id);
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions/:id/unarchive", async (request, reply) => {
    try {
      return unarchiveSession((request.params as { id: string }).id);
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions/:id/suspend", async (request, reply) => {
    try {
      return await suspendSession((request.params as { id: string }).id);
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions/:id/attach", async (request, reply) => {
    try {
      return await attachSession((request.params as { id: string }).id);
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions/:id/resume", async (request, reply) => {
    try {
      return await resumeSession((request.params as { id: string }).id);
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions/:id/title", async (request, reply) => {
    try {
      const body = request.body as { title?: string };
      return renameSession((request.params as { id: string }).id, body.title || "");
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions/:id/model", async (request, reply) => {
    try {
      const body = request.body as { model?: string };
      if (!body.model) throw new HttpError(400, "model is required");
      return await changeModel((request.params as { id: string }).id, body.model);
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions/:id/page", async (request, reply) => {
    try {
      const id = (request.params as { id: string }).id;
      const row = requireSession(id);
      if (!allowsHtmlView(row.agent_cli)) throw new HttpError(400, "Pages are stored for cursor sessions only");
      return saveSessionPage(id, request.body);
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.get("/api/sessions/:id/page", async (request, reply) => {
    try {
      const id = (request.params as { id: string }).id;
      requireSession(id);
      return { page: latestSessionPage(id) };
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.get("/api/sessions/:id/pty", { websocket: true }, (socket, request) => {
    attachPty(socket, request);
  });

  app.post("/api/uploads", { bodyLimit: MAX_UPLOAD_BYTES }, async (request, reply) => {
    try {
      const query = request.query as { name?: string; token?: string };
      const name = typeof query.name === "string" ? query.name : "";
      if (!name.trim()) throw new HttpError(400, "File name is required");
      const bytes = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      let token = typeof query.token === "string" ? query.token.trim() : "";
      if (!token) token = newUploadToken();
      const saved = saveStagedUpload(savedUploads(), token, name, bytes);
      return { ok: true, token: saved.token, name: saved.name };
    } catch (err) {
      if (err instanceof Error && !(err instanceof HttpError)) {
        const status = err.message.includes("32 MB") ? 413 : 400;
        sendError(reply, new HttpError(status, err.message), request.log);
        return;
      }
      sendError(reply, err, request.log);
    }
  });

  app.delete("/api/uploads", async (request, reply) => {
    try {
      const token = ((request.query as { token?: string }).token || "").trim();
      try {
        discardStage(savedUploads(), token);
      } catch {
        throw new HttpError(400, "Invalid upload");
      }
      return { ok: true };
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.post("/api/sessions/:id/files", { bodyLimit: MAX_UPLOAD_BYTES }, async (request, reply) => {
    try {
      const id = (request.params as { id: string }).id;
      const query = request.query as { name?: string };
      const name = typeof query.name === "string" ? query.name : "";
      if (!name.trim()) throw new HttpError(400, "File name is required");
      const bytes = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      if (bytes.length > MAX_UPLOAD_BYTES) throw new HttpError(413, "File is larger than 32 MB");
      const root = sessionDropDir(id);
      const dest = prepareUploadFile(root, name, (candidate) => fs.existsSync(candidate));
      if (!dest) throw new HttpError(400, "Invalid file name");
      fs.writeFileSync(dest, bytes, { mode: 0o644 });
      const saved = path.relative(fs.realpathSync(root), dest).split(path.sep).join("/");
      return { ok: true, path: dest, name: saved };
    } catch (err) {
      sendError(reply, err, request.log);
    }
  });

  app.get("/.well-known/oauth-protected-resource", async () => ({
    resource: `${config().publicUrl}/mcp`,
    authorization_servers: [config().publicUrl],
    scopes_supported: ["openid", "email", "profile"],
    bearer_methods_supported: ["header"],
  }));

  app.get("/.well-known/oauth-authorization-server", async () => ({
    issuer: config().publicUrl,
    authorization_endpoint: `${config().publicUrl}/auth/google`,
    token_endpoint: "https://oauth2.googleapis.com/token",
    response_types_supported: ["code"],
    scopes_supported: ["openid", "email", "profile"],
    code_challenge_methods_supported: ["S256"],
  }));

  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
      try {
        done(null, body ? JSON.parse(body as string) : undefined);
      } catch (err) {
        done(err as Error, undefined);
      }
    });
    scope.addContentTypeParser("*", (_request, _payload, done) => {
      done(null, undefined);
    });
    scope.all("/mcp", async (request, reply) => {
      reply.header(
        "WWW-Authenticate",
        `Bearer realm="cloud-agent", resource_metadata="${config().publicUrl}/.well-known/oauth-protected-resource"`,
      );
      const ok = await guard(request, reply);
      if (!ok) return;
      reply.hijack();
      try {
        await handleMcp(request.raw, reply.raw, request.body);
      } catch (err) {
        request.log.error(err);
        if (!reply.raw.headersSent) {
          reply.raw.statusCode = 500;
          reply.raw.end(JSON.stringify({ error: "mcp request failed" }));
        }
      }
    });
  });

  app.setNotFoundHandler((request, reply) => {
    if (request.method === "GET" && parseAppPath(publicPath(request.url))) return sendIndex(reply);
    return reply.code(404).send({
      message: `Route ${request.method}:${request.url} not found`,
      error: "Not Found",
      statusCode: 404,
    });
  });

  return app;
}
