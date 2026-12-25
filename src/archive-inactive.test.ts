import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setConfig } from "./context.js";
import { openDb } from "./db.js";
import { HttpError } from "./errors.js";
import { archiveInactiveSessions, archiveSession, isInactiveSessionState, markMissingTmux } from "./sessions.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function stubConfig(dataDir: string) {
  setConfig({
    host: "127.0.0.1",
    port: 4000,
    publicUrl: "http://127.0.0.1:4000",
    allowedEmail: "test@example.com",
    googleClientId: "",
    googleClientSecret: "",
    masterKey: Buffer.alloc(32),
    dataDir,
    reposRoot: path.join(dataDir, "repos"),
    internalToken: "test",
    lanPassword: "",
    sessionTtlMs: 60_000,
    secureCookies: false,
    telegramBotToken: "",
    telegramAllowedUsername: "g33kz0rd",
  });
}

function seed() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ca-archive-inactive-"));
  stubConfig(dataDir);
  const file = path.join(dataDir, "cloud-agent.db");
  const database = openDb(file);
  const now = new Date().toISOString();
  const insertRepo = database.prepare(
    `INSERT INTO repos (id, slug, owner, name, local_path, prod_url, clone_status, created_at, updated_at)
     VALUES (?, ?, 'g33kz0rd', ?, ?, '', 'ready', ?, ?)`,
  );
  insertRepo.run("repo_1", "g33kz0rd/demo", "demo", "/tmp/demo", now, now);
  insertRepo.run("repo_2", "g33kz0rd/other", "other", "/tmp/other", now, now);
  const insert = database.prepare(
    `INSERT INTO agent_sessions (id, repo_id, branch, agent_cli, model, state, tmux_name, title, created_at, updated_at)
     VALUES (?, ?, 'master', 'cursor-cli', 'grok-4.7', ?, ?, ?, ?, ?)`,
  );
  for (const [id, state] of [
    ["sess_working", "working"],
    ["sess_waiting", "waiting"],
    ["sess_finished", "finished"],
    ["sess_suspended", "suspended"],
    ["sess_error", "error"],
    ["sess_archived", "archived"],
  ] as const) {
    insert.run(id, "repo_1", state, id, id, now, now);
  }
  insert.run("sess_other_waiting", "repo_2", "waiting", "sess_other_waiting", "other waiting", now, now);
  insert.run("sess_other_working", "repo_2", "working", "sess_other_working", "other working", now, now);
  return { dataDir, database };
}

function cleanup(dataDir: string, database: { close: () => void }) {
  database.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

test("inactive sessions are waiting, finished, suspended, or failed", () => {
  assert.equal(isInactiveSessionState("waiting"), true);
  assert.equal(isInactiveSessionState("finished"), true);
  assert.equal(isInactiveSessionState("suspended"), true);
  assert.equal(isInactiveSessionState("error"), true);
  assert.equal(isInactiveSessionState("working"), false);
  assert.equal(isInactiveSessionState("archived"), false);
});

test("archive inactive stays in one repo and includes waiting sessions", async () => {
  const { dataDir, database } = seed();
  try {
    await assert.rejects(() => archiveInactiveSessions(""), (err: unknown) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 400);
      return true;
    });
    const result = await archiveInactiveSessions("g33kz0rd/demo");
    assert.equal(result.archived, 4);
    assert.deepEqual(result.session_ids.sort(), ["sess_error", "sess_finished", "sess_suspended", "sess_waiting"]);
    const states = Object.fromEntries(
      (database.prepare("SELECT id, state FROM agent_sessions").all() as Array<{ id: string; state: string }>).map((row) => [
        row.id,
        row.state,
      ]),
    );
    assert.equal(states.sess_working, "working");
    assert.equal(states.sess_waiting, "archived");
    assert.equal(states.sess_finished, "archived");
    assert.equal(states.sess_suspended, "archived");
    assert.equal(states.sess_error, "archived");
    assert.equal(states.sess_archived, "archived");
    assert.equal(states.sess_other_waiting, "waiting");
    assert.equal(states.sess_other_working, "working");
    const again = await archiveInactiveSessions("g33kz0rd/demo");
    assert.equal(again.archived, 0);
  } finally {
    cleanup(dataDir, database);
  }
});

test("a missing pane does not turn a just-archived session into an error", async () => {
  const { dataDir, database } = seed();
  try {
    await archiveSession("sess_waiting");
    markMissingTmux("sess_waiting");
    const archived = database.prepare("SELECT state, error_message FROM agent_sessions WHERE id = ?").get("sess_waiting") as {
      state: string;
      error_message: string | null;
    };
    assert.equal(archived.state, "archived");
    assert.equal(archived.error_message, null);

    markMissingTmux("sess_working");
    const crashed = database.prepare("SELECT state, error_message FROM agent_sessions WHERE id = ?").get("sess_working") as {
      state: string;
      error_message: string | null;
    };
    assert.equal(crashed.state, "error");
    assert.equal(crashed.error_message, "tmux session ended");
  } finally {
    cleanup(dataDir, database);
  }
});

test("both ui pages place archive-all between archive and new session", () => {
  const web = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
  const pub = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  assert.equal(web, pub);
  assert.match(web, /id="archive-inactive-btn"/);
  assert.match(web, /archive inactive sessions in \$\{name\}/);
  assert.match(web, /\/api\/sessions\/archive-inactive/);
  assert.match(web, /body: \{ repo: slug \}/);
  assert.match(web, /session\.state === "waiting"/);
  const archiveAt = web.indexOf('id="archive-btn"');
  const inactiveAt = web.indexOf('id="archive-inactive-btn"');
  const nextAt = web.indexOf('id="new-session-btn"');
  assert.ok(archiveAt >= 0 && inactiveAt > archiveAt && nextAt > inactiveAt);
});
