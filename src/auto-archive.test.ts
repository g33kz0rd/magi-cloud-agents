import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setConfig } from "./context.js";
import { openDb } from "./db.js";
import {
  AUTO_ARCHIVE_IDLE_MS,
  archiveStaleSessions,
  isAutoArchiveProtected,
  isStaleForAutoArchive,
} from "./sessions.js";

const askingPane = "Ask: Waiting for answers\nType your answer here";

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

function isoAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function seed() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ca-auto-archive-"));
  stubConfig(dataDir);
  const file = path.join(dataDir, "cloud-agent.db");
  const database = openDb(file);
  const now = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO repos (id, slug, owner, name, local_path, prod_url, clone_status, created_at, updated_at)
       VALUES ('repo_1', 'g33kz0rd/demo', 'g33kz0rd', 'demo', '/tmp/demo', '', 'ready', ?, ?)`,
    )
    .run(now, now);
  const insert = database.prepare(
    `INSERT INTO agent_sessions
      (id, repo_id, branch, agent_cli, model, state, tmux_name, title, last_agent_message, queued, created_at, updated_at)
     VALUES (?, 'repo_1', 'master', 'cursor-cli', 'grok-4.7', ?, ?, ?, ?, ?, ?, ?)`,
  );
  const stale = isoAgo(AUTO_ARCHIVE_IDLE_MS + 60_000);
  const recent = isoAgo(10 * 60_000);
  const rows: Array<[string, string, string, number, string]> = [
    ["sess_working_old", "working", "", 0, stale],
    ["sess_waiting_old", "waiting", "Worked for 12s", 0, stale],
    ["sess_asking_old", "waiting", askingPane, 0, stale],
    ["sess_queued_old", "waiting", "", 1, stale],
    ["sess_claiming_old", "waiting", "", 2, stale],
    ["sess_finished_old", "finished", "", 0, stale],
    ["sess_suspended_old", "suspended", "", 0, stale],
    ["sess_error_old", "error", "", 0, stale],
    ["sess_waiting_recent", "waiting", "", 0, recent],
    ["sess_finished_recent", "finished", "", 0, recent],
    ["sess_archived_old", "archived", "", 0, stale],
  ];
  for (const [id, state, message, queued, updated] of rows) {
    insert.run(id, state, id, id, message, queued, updated, updated);
  }
  return { dataDir, database };
}

function cleanup(dataDir: string, database: { close: () => void }) {
  database.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

test("auto-archive keeps working, waiting, asking, and queued sessions", () => {
  assert.equal(isAutoArchiveProtected({ state: "working", queued: 0, last_agent_message: "" }), true);
  assert.equal(isAutoArchiveProtected({ state: "waiting", queued: 0, last_agent_message: "Worked for 12s" }), true);
  assert.equal(isAutoArchiveProtected({ state: "waiting", queued: 1, last_agent_message: "" }), true);
  assert.equal(isAutoArchiveProtected({ state: "waiting", queued: 2, last_agent_message: "" }), true);
  assert.equal(isAutoArchiveProtected({ state: "waiting", queued: 0, last_agent_message: askingPane }), true);
  assert.equal(isAutoArchiveProtected({ state: "finished", queued: 0, last_agent_message: askingPane }), true);
  assert.equal(isAutoArchiveProtected({ state: "finished", queued: 0, last_agent_message: "" }), false);
  assert.equal(isAutoArchiveProtected({ state: "suspended", queued: 0, last_agent_message: "" }), false);
  assert.equal(isAutoArchiveProtected({ state: "error", queued: 0, last_agent_message: "" }), false);
});

test("auto-archive waits until a session has been idle for an hour", () => {
  const now = Date.parse("2026-12-26T04:00:00.000Z");
  const hourAgo = new Date(now - AUTO_ARCHIVE_IDLE_MS).toISOString();
  const recent = new Date(now - AUTO_ARCHIVE_IDLE_MS + 1).toISOString();
  assert.equal(
    isStaleForAutoArchive({ state: "finished", queued: 0, last_agent_message: "", updated_at: hourAgo }, now),
    true,
  );
  assert.equal(
    isStaleForAutoArchive({ state: "finished", queued: 0, last_agent_message: "", updated_at: recent }, now),
    false,
  );
  assert.equal(
    isStaleForAutoArchive({ state: "working", queued: 0, last_agent_message: "", updated_at: hourAgo }, now),
    false,
  );
  assert.equal(
    isStaleForAutoArchive({ state: "waiting", queued: 0, last_agent_message: "", updated_at: hourAgo }, now),
    false,
  );
  assert.equal(
    isStaleForAutoArchive({ state: "waiting", queued: 1, last_agent_message: "", updated_at: hourAgo }, now),
    false,
  );
  assert.equal(
    isStaleForAutoArchive({ state: "waiting", queued: 0, last_agent_message: askingPane, updated_at: hourAgo }, now),
    false,
  );
});

test("stale idle sessions archive, protected sessions stay live", async () => {
  const { dataDir, database } = seed();
  try {
    const result = await archiveStaleSessions();
    assert.deepEqual(result.session_ids.sort(), ["sess_error_old", "sess_finished_old", "sess_suspended_old"]);
    const states = Object.fromEntries(
      (database.prepare("SELECT id, state, queued FROM agent_sessions").all() as Array<{
        id: string;
        state: string;
        queued: number;
      }>).map((row) => [row.id, row]),
    );
    assert.equal(states.sess_working_old.state, "working");
    assert.equal(states.sess_waiting_old.state, "waiting");
    assert.equal(states.sess_asking_old.state, "waiting");
    assert.equal(states.sess_queued_old.state, "waiting");
    assert.equal(states.sess_queued_old.queued, 1);
    assert.equal(states.sess_claiming_old.state, "waiting");
    assert.equal(states.sess_claiming_old.queued, 2);
    assert.equal(states.sess_finished_old.state, "archived");
    assert.equal(states.sess_suspended_old.state, "archived");
    assert.equal(states.sess_error_old.state, "archived");
    assert.equal(states.sess_waiting_recent.state, "waiting");
    assert.equal(states.sess_finished_recent.state, "finished");
    assert.equal(states.sess_archived_old.state, "archived");
    const again = await archiveStaleSessions();
    assert.equal(again.archived, 0);
  } finally {
    cleanup(dataDir, database);
  }
});
