import { paneAsksQuestion } from "./activity.js";
import { config } from "./context.js";
import { db } from "./db.js";
import {
  noticeEvents,
  notificationText,
  sessionUrl,
  snapshotFor,
  type NoticeSnapshot,
  type NotifySession,
} from "./telegram-format.js";

export interface NotifyTarget {
  chatId: string;
  threadId?: number;
}

export type TelegramSender = (target: NotifyTarget, text: string) => Promise<void>;

interface SessionScanRow {
  session_id: string;
  title: string;
  state: string;
  last_agent_message: string;
  error_message: string | null;
  repo: string;
}

function setting(key: string): string {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value || "";
}

function listNotifySessions(): NotifySession[] {
  const rows = db()
    .prepare(
      `SELECT s.id AS session_id, s.title, s.state, s.last_agent_message, s.error_message, r.slug AS repo
       FROM agent_sessions s
       JOIN repos r ON r.id = s.repo_id
       WHERE s.state != 'archived'`,
    )
    .all() as SessionScanRow[];
  return rows.map((row) => ({
    session_id: row.session_id,
    repo: row.repo,
    title: row.title || "",
    state: row.state,
    asking: paneAsksQuestion(row.last_agent_message || ""),
    last_agent_message: row.last_agent_message || "",
    error_message: row.error_message,
  }));
}

function readSnapshot(sessionId: string): NoticeSnapshot | null {
  const row = db()
    .prepare("SELECT asking, asking_fp, state, error_fp FROM telegram_notices WHERE session_id = ?")
    .get(sessionId) as NoticeSnapshot | undefined;
  return row || null;
}

function writeSnapshot(sessionId: string, snapshot: NoticeSnapshot): void {
  db()
    .prepare(
      `INSERT INTO telegram_notices (session_id, asking, asking_fp, state, error_fp, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         asking = excluded.asking,
         asking_fp = excluded.asking_fp,
         state = excluded.state,
         error_fp = excluded.error_fp,
         updated_at = excluded.updated_at`,
    )
    .run(sessionId, snapshot.asking, snapshot.asking_fp, snapshot.state, snapshot.error_fp, new Date().toISOString());
}

export function seedTelegramNotices(): void {
  if (setting("telegram_notify_seeded") === "1") return;
  for (const session of listNotifySessions()) writeSnapshot(session.session_id, snapshotFor(session));
  db()
    .prepare(
      "INSERT INTO settings (key, value) VALUES ('telegram_notify_seeded', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run();
}

export async function flushTelegramNotices(
  send: TelegramSender,
  topicFor: (session: NotifySession) => Promise<NotifyTarget | null>,
): Promise<number> {
  seedTelegramNotices();
  const chatId = setting("telegram_chat_id");
  if (!chatId) return 0;
  let sent = 0;
  for (const session of listNotifySessions()) {
    const previous = readSnapshot(session.session_id);
    const events = noticeEvents(session, previous);
    if (!events.length) {
      writeSnapshot(session.session_id, snapshotFor(session));
      continue;
    }
    const target = (await topicFor(session)) || { chatId };
    for (const event of events) {
      const text = notificationText({
        repo: session.repo,
        title: session.title,
        sessionId: session.session_id,
        status: event.status,
        url: sessionUrl(config().publicUrl, session.repo, session.session_id),
        error: session.error_message,
      });
      await send(target, text);
      sent += 1;
    }
    writeSnapshot(session.session_id, snapshotFor(session));
  }
  return sent;
}
