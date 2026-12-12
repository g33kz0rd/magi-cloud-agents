import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openDb } from "./db.js";
import { unarchiveSession } from "./sessions.js";

function seed(state: string) {
  const file = path.join(os.tmpdir(), `ca-unarchive-${process.pid}-${Date.now()}-${state}.db`);
  const database = openDb(file);
  const now = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO repos (id, slug, owner, name, local_path, prod_url, clone_status, created_at, updated_at)
       VALUES ('repo_1', 'demo', 'g33kz0rd', 'demo', '/tmp/demo', '', 'ready', ?, ?)`,
    )
    .run(now, now);
  database
    .prepare(
      `INSERT INTO agent_sessions (id, repo_id, branch, agent_cli, model, state, tmux_name, title, created_at, updated_at)
       VALUES ('sess_1', 'repo_1', 'master', 'cursor-cli', 'grok-4.7', ?, 'sess_1', 'Old chat', ?, ?)`,
    )
    .run(state, now, now);
  return { file, database };
}

function cleanup(file: string, database: { close: () => void }) {
  database.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${file}${suffix}`, { force: true });
}

test("unarchive puts an archived session back as suspended", () => {
  const { file, database } = seed("archived");
  try {
    const session = unarchiveSession("sess_1");
    assert.equal(session.state, "suspended");
    assert.equal(session.title, "Old chat");
    assert.equal(unarchiveSession("sess_1").state, "suspended");
  } finally {
    cleanup(file, database);
  }
});

test("unarchive leaves a live session in its current state", () => {
  const { file, database } = seed("working");
  try {
    assert.equal(unarchiveSession("sess_1").state, "working");
  } finally {
    cleanup(file, database);
  }
});
