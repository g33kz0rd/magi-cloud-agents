import { config } from "./context.js";
import { db } from "./db.js";
import { HttpError } from "./errors.js";
import { findRepo, listRepos } from "./repos.js";
import { answerSession, createSession, sessionInfo } from "./sessions.js";
import {
  isAllowedTelegramUser,
  parseTelegramText,
  sessionLabel,
  sessionUrl,
  topicName,
  type ParsedMessage,
} from "./telegram-format.js";
import { flushTelegramNotices, type NotifyTarget, type TelegramSender } from "./telegram-notify.js";

interface TelegramUser {
  id: number;
  username?: string;
  is_bot?: boolean;
}

interface TelegramChat {
  id: number;
  type: string;
}

interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
  reply_to_message?: TelegramMessage;
}

interface TelegramCallback {
  id: string;
  from: TelegramUser;
  data?: string;
  message?: TelegramMessage;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallback;
}

interface PendingSlots {
  repo?: string;
  session?: string;
  prompt?: string;
  title?: string;
  followup?: string;
}

interface InlineButton {
  text: string;
  callback_data: string;
}

let poller: NodeJS.Timeout | null = null;
let notifyTimer: NodeJS.Timeout | null = null;
let polling = false;
let notifyBusy = false;
let botUsername = "";

function setting(key: string): string {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value || "";
}

function setSetting(key: string, value: string): void {
  db()
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, value);
}

function token(): string {
  return config().telegramBotToken;
}

async function call<T>(method: string, body: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as { ok: boolean; result?: T; description?: string };
  if (!payload.ok) throw new Error(payload.description || `telegram ${method} failed`);
  return payload.result as T;
}

function allowed(user: TelegramUser | undefined, chat: TelegramChat | undefined): boolean {
  if (!user || user.is_bot || !chat || chat.type !== "private") return false;
  return isAllowedTelegramUser({
    userId: user.id,
    username: user.username,
    allowedUsername: config().telegramAllowedUsername,
    pinnedUserId: setting("telegram_user_id"),
  });
}

function pinOwner(user: TelegramUser, chat: TelegramChat): void {
  setSetting("telegram_user_id", String(user.id));
  setSetting("telegram_chat_id", String(chat.id));
}

async function sendMessage(
  chatId: string | number,
  text: string,
  options: { threadId?: number; buttons?: InlineButton[][] } = {},
): Promise<TelegramMessage> {
  const body: Record<string, unknown> = {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
  };
  if (options.threadId) body.message_thread_id = options.threadId;
  if (options.buttons?.length) body.reply_markup = { inline_keyboard: options.buttons };
  return call<TelegramMessage>("sendMessage", body);
}

const sendNotice: TelegramSender = async (target, text) => {
  await sendMessage(target.chatId, text, { threadId: target.threadId });
};

function threadOf(message: TelegramMessage | undefined): number {
  if (message?.is_topic_message && message.message_thread_id) return message.message_thread_id;
  return 0;
}

function readPending(chatId: string, threadId: number): { intent: string; slots: PendingSlots } | null {
  const row = db()
    .prepare("SELECT intent, slots FROM telegram_pending WHERE chat_id = ? AND thread_id = ?")
    .get(chatId, threadId) as { intent: string; slots: string } | undefined;
  if (!row) return null;
  try {
    return { intent: row.intent, slots: JSON.parse(row.slots || "{}") as PendingSlots };
  } catch {
    return { intent: row.intent, slots: {} };
  }
}

function writePending(chatId: string, threadId: number, intent: string, slots: PendingSlots): void {
  db()
    .prepare(
      `INSERT INTO telegram_pending (chat_id, thread_id, intent, slots, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(chat_id, thread_id) DO UPDATE SET
         intent = excluded.intent,
         slots = excluded.slots,
         updated_at = excluded.updated_at`,
    )
    .run(chatId, threadId, intent, JSON.stringify(slots), new Date().toISOString());
}

function clearPending(chatId: string, threadId: number): void {
  db().prepare("DELETE FROM telegram_pending WHERE chat_id = ? AND thread_id = ?").run(chatId, threadId);
}

function readyRepos(): Array<{ id: string; slug: string }> {
  return listRepos()
    .repos.filter((repo) => repo.clone_status === "ready")
    .map((repo) => ({ id: repo.id, slug: repo.slug }));
}

function liveSessions(): Array<{ session_id: string; repo: string; title: string; state: string; asking: boolean }> {
  const out: Array<{ session_id: string; repo: string; title: string; state: string; asking: boolean }> = [];
  for (const repo of listRepos().repos) {
    for (const session of repo.sessions) {
      out.push({
        session_id: session.session_id,
        repo: repo.slug,
        title: session.title || "",
        state: session.state,
        asking: Boolean(session.asking),
      });
    }
    for (const child of repo.children || []) {
      for (const session of child.sessions) {
        out.push({
          session_id: session.session_id,
          repo: repo.slug,
          title: session.title || "",
          state: session.state,
          asking: Boolean(session.asking),
        });
      }
    }
  }
  return out;
}

function resolveRepo(input: string): { id: string; slug: string } | null {
  const key = input.trim();
  if (!key) return null;
  try {
    const repo = findRepo(key);
    return { id: repo.id, slug: repo.slug };
  } catch {
    const lower = key.toLowerCase();
    const matches = readyRepos().filter(
      (repo) => repo.slug.toLowerCase() === lower || repo.slug.toLowerCase().endsWith(`/${lower}`),
    );
    return matches.length === 1 ? matches[0] : null;
  }
}

function resolveSession(input: string): string {
  const key = input.trim();
  if (!key) return "";
  if (/^sess_[A-Za-z0-9]+$/.test(key)) {
    try {
      sessionInfoSync(key);
      return key;
    } catch {
      return "";
    }
  }
  const lower = key.toLowerCase();
  const matches = liveSessions().filter(
    (session) => session.session_id === key || sessionLabel(session.title, session.session_id).toLowerCase() === lower,
  );
  return matches.length === 1 ? matches[0].session_id : "";
}

function sessionInfoSync(id: string) {
  const row = db().prepare("SELECT id FROM agent_sessions WHERE id = ?").get(id) as { id: string } | undefined;
  if (!row) throw new HttpError(404, "Session not found");
  return row;
}

function sessionFromThread(threadId: number): string {
  if (!threadId) return "";
  const row = db().prepare("SELECT session_id FROM telegram_topics WHERE thread_id = ?").get(threadId) as
    | { session_id: string }
    | undefined;
  return row?.session_id || "";
}

async function ensureTopic(sessionId: string, title: string): Promise<NotifyTarget | null> {
  const chatId = setting("telegram_chat_id");
  if (!chatId) return null;
  const existing = db()
    .prepare("SELECT chat_id, thread_id FROM telegram_topics WHERE session_id = ?")
    .get(sessionId) as { chat_id: string; thread_id: number } | undefined;
  if (existing) return { chatId: existing.chat_id, threadId: existing.thread_id };
  try {
    const topic = await call<{ message_thread_id: number }>("createForumTopic", {
      chat_id: chatId,
      name: topicName(title, sessionId),
    });
    db()
      .prepare(
        "INSERT INTO telegram_topics (session_id, chat_id, thread_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET thread_id = excluded.thread_id",
      )
      .run(sessionId, chatId, topic.message_thread_id, new Date().toISOString());
    return { chatId, threadId: topic.message_thread_id };
  } catch (err) {
    console.error("telegram topic:", err instanceof Error ? err.message : err);
    return { chatId };
  }
}

function helpText(): string {
  return [
    "Cloud Agent bot.",
    "/sessions — live sessions",
    "/repos — ready repositories",
    "/status sess_id — session state",
    "/new owner/repo prompt — start a session",
    "/cancel — drop a pending question",
    "Open a session topic to send a follow-up.",
  ].join("\n");
}

async function reply(chatId: string, threadId: number, text: string, buttons?: InlineButton[][]): Promise<void> {
  await sendMessage(chatId, text, { threadId: threadId || undefined, buttons });
}

async function askRepo(chatId: string, threadId: number, slots: PendingSlots): Promise<void> {
  writePending(chatId, threadId, "create", slots);
  const repos = readyRepos();
  if (!repos.length) {
    await reply(chatId, threadId, "No ready repository is available.");
    return;
  }
  await reply(
    chatId,
    threadId,
    "Which repository?",
    repos.slice(0, 20).map((repo) => [{ text: repo.slug, callback_data: `r:${repo.id}` }]),
  );
}

async function askSession(chatId: string, threadId: number, intent: string, slots: PendingSlots): Promise<void> {
  writePending(chatId, threadId, intent, slots);
  const sessions = liveSessions().filter((session) => !slots.repo || session.repo === slots.repo);
  if (!sessions.length) {
    await reply(chatId, threadId, "No live session matches that.");
    return;
  }
  await reply(
    chatId,
    threadId,
    "Which session?",
    sessions.slice(0, 20).map((session) => [
      {
        text: `${session.repo} - ${sessionLabel(session.title, session.session_id)}`.slice(0, 64),
        callback_data: `s:${session.session_id}`,
      },
    ]),
  );
}

async function finishCreate(chatId: string, threadId: number, slots: PendingSlots): Promise<void> {
  const repo = resolveRepo(slots.repo || "");
  if (!repo) {
    await askRepo(chatId, threadId, slots);
    return;
  }
  if (!slots.prompt?.trim()) {
    writePending(chatId, threadId, "create", { ...slots, repo: repo.slug });
    await reply(chatId, threadId, "What should the session do?");
    return;
  }
  clearPending(chatId, threadId);
  const started = await createSession({
    repo: repo.slug,
    prompt: slots.prompt.trim(),
    title: slots.title || null,
  });
  await ensureTopic(started.session_id, slots.title || slots.prompt.trim());
  const queued = started.queued ? "queued" : "started";
  await reply(
    chatId,
    threadId,
    `${repo.slug} - ${sessionLabel(slots.title || "", started.session_id)} - ${queued}\n${sessionUrl(config().publicUrl, repo.slug, started.session_id)}`,
  );
}

async function finishStatus(chatId: string, threadId: number, slots: PendingSlots): Promise<void> {
  const sessionId = resolveSession(slots.session || "") || sessionFromThread(threadId);
  if (!sessionId) {
    await askSession(chatId, threadId, "status", slots);
    return;
  }
  clearPending(chatId, threadId);
  const session = await sessionInfo(sessionId);
  const asking = session.asking ? " · follow up info required" : "";
  await reply(
    chatId,
    threadId,
    `${session.repo} - ${sessionLabel(session.title, session.session_id)} - ${session.state}${asking}\n${sessionUrl(config().publicUrl, session.repo, session.session_id)}`,
  );
}

async function deliverFollowup(chatId: string, threadId: number, sessionId: string, text: string): Promise<void> {
  const session = await sessionInfo(sessionId);
  if (session.state === "working") {
    writePending(chatId, threadId, "followup", { session: sessionId, followup: text });
    await reply(chatId, threadId, `${session.repo} - ${sessionLabel(session.title, session.session_id)} - working`, [
      [
        { text: "Queue", callback_data: "q:queue" },
        { text: "Wait", callback_data: "q:wait" },
      ],
    ]);
    return;
  }
  if (session.asking || session.state === "waiting") {
    await answerSession(sessionId, text);
    await reply(
      chatId,
      threadId,
      `${session.repo} - ${sessionLabel(session.title, session.session_id)} - follow up sent`,
    );
    return;
  }
  await reply(
    chatId,
    threadId,
    `${session.repo} - ${sessionLabel(session.title, session.session_id)} - ${session.state}`,
  );
}

async function flushFollowups(): Promise<void> {
  const rows = db().prepare("SELECT session_id, text FROM telegram_followups").all() as Array<{
    session_id: string;
    text: string;
  }>;
  for (const row of rows) {
    try {
      const session = await sessionInfo(row.session_id);
      if (!(session.asking || session.state === "waiting")) continue;
      await answerSession(row.session_id, row.text);
      db().prepare("DELETE FROM telegram_followups WHERE session_id = ?").run(row.session_id);
      const chatId = setting("telegram_chat_id");
      if (!chatId) continue;
      const topic = await ensureTopic(row.session_id, session.title);
      await sendMessage(topic?.chatId || chatId, `${session.repo} - ${sessionLabel(session.title, session.session_id)} - follow up sent`, {
        threadId: topic?.threadId,
      });
    } catch (err) {
      console.error("telegram follow-up:", err instanceof Error ? err.message : err);
    }
  }
}

async function handleParsed(chatId: string, threadId: number, parsed: ParsedMessage, raw: string): Promise<void> {
  const pending = readPending(chatId, threadId);
  if (parsed.intent === "cancel") {
    clearPending(chatId, threadId);
    await reply(chatId, threadId, "Cancelled.");
    return;
  }
  if (pending && parsed.intent === "unknown") {
    const slots = { ...pending.slots };
    if (pending.intent === "create") {
      if (!slots.repo) slots.repo = resolveRepo(raw)?.slug || raw;
      else if (!slots.prompt) slots.prompt = raw;
      await finishCreate(chatId, threadId, slots);
      return;
    }
    if (pending.intent === "status") {
      slots.session = resolveSession(raw) || raw;
      await finishStatus(chatId, threadId, slots);
      return;
    }
  }

  const topicSession = sessionFromThread(threadId);
  if (topicSession && (parsed.intent === "unknown" || parsed.intent === "followup")) {
    await deliverFollowup(chatId, threadId, topicSession, raw);
    return;
  }

  if (parsed.intent === "help") {
    await reply(chatId, threadId, helpText());
    return;
  }
  if (parsed.intent === "repos") {
    const repos = readyRepos();
    await reply(chatId, threadId, repos.length ? repos.map((repo) => repo.slug).join("\n") : "No ready repositories.");
    return;
  }
  if (parsed.intent === "sessions") {
    const sessions = liveSessions();
    await reply(
      chatId,
      threadId,
      sessions.length
        ? sessions
            .map((session) => {
              const extra = session.asking ? " · follow up info required" : "";
              return `${session.repo} - ${sessionLabel(session.title, session.session_id)} - ${session.state}${extra}`;
            })
            .join("\n")
        : "No live sessions.",
    );
    return;
  }
  if (parsed.intent === "status") {
    await finishStatus(chatId, threadId, { session: parsed.session, repo: parsed.repo });
    return;
  }
  if (parsed.intent === "create") {
    await finishCreate(chatId, threadId, { repo: parsed.repo, prompt: parsed.prompt, title: parsed.title });
    return;
  }

  writePending(chatId, threadId, "choose", { prompt: raw });
  await reply(chatId, threadId, "I need a bit more. What should I do?", [
    [
      { text: "Start a session", callback_data: "i:create" },
      { text: "Session status", callback_data: "i:status" },
    ],
    [
      { text: "List sessions", callback_data: "i:sessions" },
      { text: "List repos", callback_data: "i:repos" },
    ],
  ]);
}

async function handleCallback(query: TelegramCallback): Promise<void> {
  const chat = query.message?.chat;
  if (!allowed(query.from, chat) || !chat) return;
  const chatId = String(chat.id);
  const threadId = threadOf(query.message);
  const data = query.data || "";
  await call("answerCallbackQuery", { callback_query_id: query.id }).catch(() => undefined);
  const pending = readPending(chatId, threadId) || { intent: "", slots: {} };

  if (data.startsWith("r:")) {
    const repo = resolveRepo(data.slice(2));
    await finishCreate(chatId, threadId, { ...pending.slots, repo: repo?.slug || data.slice(2) });
    return;
  }
  if (data.startsWith("s:")) {
    const session = data.slice(2);
    if (pending.intent === "followup") {
      await deliverFollowup(chatId, threadId, session, pending.slots.followup || pending.slots.prompt || "");
      return;
    }
    await finishStatus(chatId, threadId, { ...pending.slots, session });
    return;
  }
  if (data === "i:create") {
    await finishCreate(chatId, threadId, { prompt: pending.slots.prompt });
    return;
  }
  if (data === "i:status") {
    await finishStatus(chatId, threadId, pending.slots);
    return;
  }
  if (data === "i:sessions") {
    clearPending(chatId, threadId);
    await handleParsed(chatId, threadId, parseTelegramText("/sessions"), "/sessions");
    return;
  }
  if (data === "i:repos") {
    clearPending(chatId, threadId);
    await handleParsed(chatId, threadId, parseTelegramText("/repos"), "/repos");
    return;
  }
  if (data === "q:wait") {
    clearPending(chatId, threadId);
    await reply(chatId, threadId, "Waiting until the session is idle.");
    return;
  }
  if (data === "q:queue") {
    const sessionId = pending.slots.session || "";
    const text = pending.slots.followup || "";
    clearPending(chatId, threadId);
    if (!sessionId || !text) {
      await reply(chatId, threadId, "Nothing to queue.");
      return;
    }
    db()
      .prepare(
        "INSERT INTO telegram_followups (session_id, text, created_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET text = excluded.text, created_at = excluded.created_at",
      )
      .run(sessionId, text, new Date().toISOString());
    await reply(chatId, threadId, "Queued. I will send it when the session is idle.");
  }
}

async function handleMessage(message: TelegramMessage): Promise<void> {
  if (!allowed(message.from, message.chat) || !message.from) return;
  const chatId = String(message.chat.id);
  const threadId = threadOf(message);
  const text = (message.text || "").trim();
  if (!text) return;
  if (!setting("telegram_user_id")) pinOwner(message.from, message.chat);
  else setSetting("telegram_chat_id", chatId);

  if (/^\/start(?:@\w+)?(?:\s|$)/.test(text)) {
    pinOwner(message.from, message.chat);
    await reply(chatId, threadId, helpText());
    return;
  }
  await handleParsed(chatId, threadId, parseTelegramText(text), text);
}

async function pollOnce(): Promise<void> {
  const offset = Number(setting("telegram_offset") || "0");
  const updates = await call<TelegramUpdate[]>("getUpdates", {
    timeout: 25,
    offset: offset || undefined,
    allowed_updates: ["message", "callback_query"],
  });
  for (const update of updates) {
    setSetting("telegram_offset", String(update.update_id + 1));
    try {
      if (update.callback_query) await handleCallback(update.callback_query);
      else if (update.message) await handleMessage(update.message);
    } catch (err) {
      console.error("telegram update:", err instanceof Error ? err.message : err);
    }
  }
}

async function pollLoop(): Promise<void> {
  if (polling) return;
  polling = true;
  while (polling && token()) {
    try {
      await pollOnce();
    } catch (err) {
      console.error("telegram poll:", err instanceof Error ? err.message : err);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

async function notifyTick(): Promise<void> {
  if (notifyBusy || !token()) return;
  notifyBusy = true;
  try {
    await flushFollowups();
    await flushTelegramNotices(sendNotice, async (session) => ensureTopic(session.session_id, session.title));
  } catch (err) {
    console.error("telegram notify:", err instanceof Error ? err.message : err);
  } finally {
    notifyBusy = false;
  }
}

export async function startTelegram(): Promise<void> {
  if (!token()) {
    console.log("telegram not configured");
    return;
  }
  try {
    await call("deleteWebhook", { drop_pending_updates: false });
    const me = await call<{ username?: string }>("getMe");
    botUsername = me.username || "";
    await call("setMySettings", {
      can_join_groups: false,
      has_topics_enabled: true,
      allows_users_to_create_topics: false,
      has_topic_sidebar: true,
    }).catch((err) => console.error("telegram settings:", err instanceof Error ? err.message : err));
    await call("setMyCommands", {
      commands: [
        { command: "start", description: "Connect this chat" },
        { command: "help", description: "Show commands" },
        { command: "sessions", description: "List live sessions" },
        { command: "repos", description: "List ready repositories" },
        { command: "status", description: "Show a session state" },
        { command: "new", description: "Start a session" },
        { command: "cancel", description: "Cancel a pending question" },
      ],
    });
    console.log(`telegram bot ${botUsername ? `@${botUsername}` : "ready"}`);
  } catch (err) {
    console.error("telegram start:", err instanceof Error ? err.message : err);
    return;
  }
  void pollLoop();
  if (!notifyTimer) {
    notifyTimer = setInterval(() => {
      void notifyTick();
    }, 4000);
    notifyTimer.unref();
  }
  void notifyTick();
}

export function stopTelegram(): void {
  polling = false;
  if (poller) clearInterval(poller);
  if (notifyTimer) clearInterval(notifyTimer);
  poller = null;
  notifyTimer = null;
}
