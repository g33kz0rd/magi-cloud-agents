import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setConfig } from "./context.js";
import { openDb } from "./db.js";
import {
  isAllowedTelegramUser,
  notificationText,
  noticeEvents,
  parseTelegramText,
  snapshotFor,
} from "./telegram-format.js";
import { flushTelegramNotices, seedTelegramNotices } from "./telegram-notify.js";

function stubConfig(dataDir: string) {
  setConfig({
    host: "127.0.0.1",
    port: 4000,
    publicUrl: "https://magi.marcopaolantonio.com",
    allowedEmail: "test@example.com",
    googleClientId: "",
    googleClientSecret: "",
    masterKey: Buffer.alloc(32),
    dataDir,
    reposRoot: path.join(dataDir, "repos"),
    internalToken: "test",
    lanPassword: "",
    sessionTtlMs: 60_000,
    secureCookies: true,
    telegramBotToken: "",
    telegramAllowedUsername: "g33kz0rd",
  });
}

function seedDb() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ca-telegram-"));
  stubConfig(dataDir);
  const file = path.join(dataDir, "cloud-agent.db");
  const database = openDb(file);
  const now = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO repos (id, slug, owner, name, local_path, prod_url, clone_status, created_at, updated_at)
       VALUES ('repo_1', 'g33kz0rd/magi-cloud-agents', 'g33kz0rd', 'magi-cloud-agents', '/tmp/demo', '', 'ready', ?, ?)`,
    )
    .run(now, now);
  database
    .prepare(
      `INSERT INTO agent_sessions (id, repo_id, branch, agent_cli, model, state, tmux_name, title, last_agent_message, created_at, updated_at)
       VALUES ('sess_abc123', 'repo_1', 'master', 'cursor-cli', 'grok-4.7', 'waiting', 'sess_abc123', 'Play a sound and notify', '', ?, ?)`,
    )
    .run(now, now);
  return { dataDir, file, database };
}

function cleanup(dataDir: string, database: { close: () => void }) {
  database.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

const askingPane = `
Ask: Waiting for answers

Type your answer here
`;

test("notifications use repo - session - status", () => {
  assert.equal(
    notificationText({
      repo: "g33kz0rd/magi-cloud-agents",
      title: "Play a sound and notify",
      sessionId: "sess_abc123",
      status: "follow up info required",
    }),
    "g33kz0rd/magi-cloud-agents - Play a sound and notify - follow up info required",
  );
  assert.equal(
    notificationText({
      repo: "g33kz0rd/magi-cloud-agents",
      title: "Play a sound and notify",
      sessionId: "sess_abc123",
      status: "completed",
    }),
    "g33kz0rd/magi-cloud-agents - Play a sound and notify - completed",
  );
  assert.equal(
    notificationText({
      repo: "g33kz0rd/record-everything",
      title: "",
      sessionId: "sess_a8f1a46b",
      status: "error",
    }),
    "g33kz0rd/record-everything - sess_a8f1a46b - error",
  );
});

test("allowlist accepts g33kz0rd, then only the pinned id", () => {
  assert.equal(
    isAllowedTelegramUser({
      userId: 42,
      username: "G33kz0rd",
      allowedUsername: "g33kz0rd",
      pinnedUserId: "",
    }),
    true,
  );
  assert.equal(
    isAllowedTelegramUser({
      userId: 99,
      username: "someone",
      allowedUsername: "g33kz0rd",
      pinnedUserId: "",
    }),
    false,
  );
  assert.equal(
    isAllowedTelegramUser({
      userId: 42,
      username: "renamed",
      allowedUsername: "g33kz0rd",
      pinnedUserId: "42",
    }),
    true,
  );
  assert.equal(
    isAllowedTelegramUser({
      userId: 99,
      username: "g33kz0rd",
      allowedUsername: "g33kz0rd",
      pinnedUserId: "42",
    }),
    false,
  );
});

test("parseTelegramText reads commands and missing repo prompts", () => {
  assert.equal(parseTelegramText("/sessions").intent, "sessions");
  assert.equal(parseTelegramText("/status sess_abc123").session, "sess_abc123");
  const created = parseTelegramText("/new g33kz0rd/magi-cloud-agents Fix the login redirect");
  assert.equal(created.intent, "create");
  assert.equal(created.repo, "g33kz0rd/magi-cloud-agents");
  assert.equal(created.prompt, "Fix the login redirect");
  const missing = parseTelegramText("start a session to fix login");
  assert.equal(missing.intent, "create");
  assert.equal(missing.repo, "");
  assert.equal(missing.prompt, "fix login");
});

test("noticeEvents fires once for follow-up, completed, and error", () => {
  const asking = {
    session_id: "sess_abc123",
    repo: "g33kz0rd/magi-cloud-agents",
    title: "Play a sound and notify",
    state: "waiting",
    asking: true,
    last_agent_message: askingPane,
    error_message: null,
  };
  assert.deepEqual(
    noticeEvents(asking, snapshotFor({ ...asking, asking: false, last_agent_message: "" })).map((event) => event.status),
    ["follow up info required"],
  );
  assert.deepEqual(noticeEvents(asking, snapshotFor(asking)), []);
  const finished = { ...asking, asking: false, state: "finished", last_agent_message: "" };
  assert.deepEqual(noticeEvents(finished, snapshotFor(asking)).map((event) => event.status), ["completed"]);
  const failed = { ...asking, asking: false, state: "error", error_message: "tmux session ended" };
  assert.deepEqual(noticeEvents(failed, snapshotFor(asking)).map((event) => event.status), ["error"]);
});

test("flushTelegramNotices seeds existing sessions, then sends each new event once", async () => {
  const { dataDir, database } = seedDb();
  const sent: string[] = [];
  try {
    database.prepare("INSERT INTO settings (key, value) VALUES ('telegram_chat_id', '42')").run();
    seedTelegramNotices();
    assert.equal(
      await flushTelegramNotices(
        async (_target, text) => {
          sent.push(text);
        },
        async () => ({ chatId: "42" }),
      ),
      0,
    );
    database
      .prepare("UPDATE agent_sessions SET last_agent_message = ?, state = 'waiting' WHERE id = 'sess_abc123'")
      .run(askingPane);
    assert.equal(
      await flushTelegramNotices(
        async (_target, text) => {
          sent.push(text);
        },
        async () => ({ chatId: "42" }),
      ),
      1,
    );
    assert.equal(
      sent[0],
      "g33kz0rd/magi-cloud-agents - Play a sound and notify - follow up info required\nhttps://magi.marcopaolantonio.com/g33kz0rd/magi-cloud-agents/sess_abc123",
    );
    assert.equal(
      await flushTelegramNotices(
        async (_target, text) => {
          sent.push(text);
        },
        async () => ({ chatId: "42" }),
      ),
      0,
    );
    database.prepare("UPDATE agent_sessions SET last_agent_message = '', state = 'finished' WHERE id = 'sess_abc123'").run();
    assert.equal(
      await flushTelegramNotices(
        async (_target, text) => {
          sent.push(text);
        },
        async () => ({ chatId: "42" }),
      ),
      1,
    );
    assert.match(sent[1] || "", / - completed\n/);
  } finally {
    cleanup(dataDir, database);
  }
});
