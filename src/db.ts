import Database from "better-sqlite3";

let database: Database.Database | null = null;

export function openDb(file: string): Database.Database {
  database = new Database(file);
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  migrate(database);
  return database;
}

export function db(): Database.Database {
  if (!database) throw new Error("database is not open");
  return database;
}

function migrate(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS web_sessions (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS oauth_states (
      state TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS repos (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      local_path TEXT NOT NULL,
      prod_url TEXT NOT NULL,
      dev_url TEXT,
      clone_status TEXT NOT NULL,
      clone_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY,
      repo_id TEXT NOT NULL,
      branch TEXT NOT NULL,
      agent_cli TEXT NOT NULL,
      model TEXT NOT NULL,
      state TEXT NOT NULL,
      tmux_name TEXT NOT NULL,
      last_agent_message TEXT NOT NULL DEFAULT '',
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (repo_id) REFERENCES repos(id)
    );

    CREATE INDEX IF NOT EXISTS agent_sessions_repo ON agent_sessions(repo_id, state);

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      repo_id TEXT,
      status TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      key_iv BLOB,
      key_tag BLOB,
      key_data BLOB,
      meta TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mcp_keys (
      id TEXT PRIMARY KEY,
      prefix TEXT NOT NULL,
      hash TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL DEFAULT '',
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );

    CREATE TABLE IF NOT EXISTS telegram_notices (
      session_id TEXT PRIMARY KEY,
      asking INTEGER NOT NULL DEFAULT 0,
      asking_fp TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT '',
      error_fp TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS telegram_topics (
      session_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      thread_id INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS telegram_pending (
      chat_id TEXT NOT NULL,
      thread_id INTEGER NOT NULL DEFAULT 0,
      intent TEXT NOT NULL,
      slots TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (chat_id, thread_id)
    );

    CREATE TABLE IF NOT EXISTS telegram_followups (
      session_id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  const columns = database.prepare("PRAGMA table_info(agent_sessions)").all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("title")) database.exec("ALTER TABLE agent_sessions ADD COLUMN title TEXT NOT NULL DEFAULT ''");
  if (!names.has("agent_session_id")) {
    database.exec("ALTER TABLE agent_sessions ADD COLUMN agent_session_id TEXT NOT NULL DEFAULT ''");
  }
  if (!names.has("queued")) {
    database.exec("ALTER TABLE agent_sessions ADD COLUMN queued INTEGER NOT NULL DEFAULT 0");
  }
  if (!names.has("workdir")) {
    database.exec("ALTER TABLE agent_sessions ADD COLUMN workdir TEXT NOT NULL DEFAULT ''");
  }
  if (!names.has("title_locked")) {
    database.exec("ALTER TABLE agent_sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0");
  }
  const legacy = database.prepare("SELECT meta FROM providers WHERE id = 'ergo'").get() as { meta: string } | undefined;
  if (legacy) {
    let meta: { region?: string } = {};
    try {
      meta = JSON.parse(legacy.meta || "{}") as { region?: string };
    } catch {
      meta = {};
    }
    if (!meta.region || meta.region === "us-east-1") meta.region = "us-east-2";
    database.prepare("UPDATE providers SET id = 'mantle', meta = ? WHERE id = 'ergo'").run(JSON.stringify(meta));
  }
  const setting = database.prepare("SELECT value FROM settings WHERE key = 'default_model'").get() as
    | { value: string }
    | undefined;
  if (setting?.value.startsWith("amazon-ergo/")) {
    database.prepare("UPDATE settings SET value = ? WHERE key = 'default_model'").run("bedrock-mantle-oss/moonshot.kimi-k3");
  } else if (setting?.value === "xai/grok-3") {
    database.prepare("UPDATE settings SET value = ? WHERE key = 'default_model'").run("grok-4.7");
  } else if (setting?.value === "composer/composer-1") {
    database.prepare("UPDATE settings SET value = ? WHERE key = 'default_model'").run("composer-2.5");
  }
  const agent = database.prepare("SELECT value FROM settings WHERE key = 'default_agent'").get() as
    | { value: string }
    | undefined;
  if (!agent) {
    database.prepare("INSERT INTO settings (key, value) VALUES ('default_agent', 'cursor-cli')").run();
  } else if (agent.value !== "opencode" && agent.value !== "cursor-cli") {
    database.prepare("UPDATE settings SET value = 'cursor-cli' WHERE key = 'default_agent'").run();
  }
  database.prepare("UPDATE agent_sessions SET model = 'bedrock-mantle-oss/moonshot.kimi-k3' WHERE model LIKE 'amazon-ergo/%'").run();
  database.prepare("UPDATE agent_sessions SET model = 'grok-4.7' WHERE model = 'xai/grok-3'").run();
  database.prepare("UPDATE agent_sessions SET model = 'composer-2.5' WHERE model = 'composer/composer-1'").run();
}
