import fs from "node:fs";
import path from "node:path";
import { ensureAgentConfigs } from "./agent-config.js";
import { ensureGitIdentity } from "./git.js";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { setConfig } from "./context.js";
import { openDb } from "./db.js";
import { openPageDb } from "./page-db.js";
import { pumpJobs } from "./repos.js";
import { startPtySweeper } from "./pty.js";
import { reconcileSessions, startPoller } from "./sessions.js";

const cfg = loadConfig();
setConfig(cfg);
fs.mkdirSync(cfg.reposRoot, { recursive: true });
fs.mkdirSync(path.join(cfg.dataDir, "sessions"), { recursive: true });
openDb(path.join(cfg.dataDir, "cloud-agent.db"));
openPageDb(path.join(cfg.dataDir, "pages.json"));

ensureAgentConfigs();
await ensureGitIdentity();
fs.rmSync(path.join(cfg.dataDir, "setup-token"), { force: true });
await reconcileSessions();
pumpJobs();
startPoller();
startPtySweeper();

const app = await buildApp();
await app.listen({ host: cfg.host, port: cfg.port });
app.log.info(`cloud-agent listening on ${cfg.host}:${cfg.port}`);
app.log.info(`public url ${cfg.publicUrl}`);
app.log.info(`google oauth ${cfg.googleClientId ? "configured" : "not configured"}`);
app.log.info(`lan password ${cfg.lanPassword ? "configured" : "not configured"}`);
