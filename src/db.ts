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
  `);
  const columns = database.prepare("PRAGMA table_info(agent_sessions)").all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("title")) database.exec("ALTER TABLE agent_sessions ADD COLUMN title TEXT NOT NULL DEFAULT ''");
  if (!names.has("agent_session_id")) {
    database.exec("ALTER TABLE agent_sessions ADD COLUMN agent_session_id TEXT NOT NULL DEFAULT ''");
  }
}
