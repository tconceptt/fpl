/**
 * Telegram Bot API over `fetch` (Phase 5.2). One group chat, HTML parse
 * mode, messages split at Telegram's 4096-character limit on line breaks,
 * and a retry on 429 that honours `retry_after`.
 *
 * `sendMessage` throws when Telegram is not configured or the send fails
 * after retries, so callers that must not double-post (the tick route) can
 * release their once-only claim.
 */

import { rememberChat } from "@/lib/chat-log";

const MAX_MESSAGE_LENGTH = 4096;
const MAX_ATTEMPTS = 3;

export interface SendMessageOptions {
  /** Defaults to `TELEGRAM_CHAT_ID`. */
  chatId?: string | number;
  replyToMessageId?: number;
  disableNotification?: boolean;
}

export function telegramConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
}

/** Escape the three characters Telegram's HTML parse mode treats specially. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** What the reader sees of a message in Telegram's HTML: no tags, and the escaped characters back. */
export function htmlToText(html: string): string {
  return html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * Split `text` into chunks of at most `max` characters, breaking on the
 * last line break before the limit so a line (and its tags) is never cut
 * in half. A single line longer than `max` is hard-cut as a last resort.
 */
export function splitMessage(text: string, max = MAX_MESSAGE_LENGTH): string[] {
  const chunks: string[] = [];
  let rest = text;

  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut <= 0) cut = max;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\n+/, "");
  }

  if (rest.length > 0 || chunks.length === 0) chunks.push(rest);
  return chunks;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface TelegramErrorBody {
  ok?: boolean;
  description?: string;
  parameters?: { retry_after?: number };
}

/** Returns the id Telegram gave the message, if it said. */
async function postChunk(token: string, body: Record<string, unknown>): Promise<number | null> {
  let lastError: unknown;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (response.ok) {
      // It is sent: an unreadable answer must not look like a failure and send it again.
      const sent = (await response.json().catch(() => null)) as { result?: { message_id?: number } } | null;
      return sent?.result?.message_id ?? null;
    }

    let parsed: TelegramErrorBody = {};
    try {
      parsed = (await response.json()) as TelegramErrorBody;
    } catch {
      // Non-JSON error body; fall through with the status alone.
    }

    lastError = new Error(`Telegram ${response.status}: ${parsed.description ?? "sendMessage failed"}`);

    if (response.status === 429 && attempt < MAX_ATTEMPTS - 1) {
      const retryAfter = parsed.parameters?.retry_after ?? 1;
      await sleep(retryAfter * 1000);
      continue;
    }

    if (response.status >= 500 && attempt < MAX_ATTEMPTS - 1) {
      await sleep(500 * (attempt + 1));
      continue;
    }

    throw lastError;
  }

  throw lastError instanceof Error ? lastError : new Error("Telegram sendMessage failed");
}

/** Send an HTML message to the league group, in as many chunks as it needs. */
export async function sendMessage(text: string, opts: SendMessageOptions = {}): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = opts.chatId ?? process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    throw new Error("Telegram is not configured: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.");
  }

  const chunks = splitMessage(text);
  for (let i = 0; i < chunks.length; i++) {
    const id = await postChunk(token, {
      chat_id: chatId,
      text: chunks[i],
      parse_mode: "HTML",
      disable_web_page_preview: true,
      disable_notification: opts.disableNotification ?? false,
      // Only the first chunk replies to the command; the rest just follow it.
      ...(i === 0 && opts.replyToMessageId ? { reply_to_message_id: opts.replyToMessageId } : {}),
    });
    if (id !== null && String(chatId) === String(process.env.TELEGRAM_CHAT_ID)) {
      await rememberChat({ id, at: Date.now(), userId: null, name: null, text: htmlToText(chunks[i]), replyTo: (i === 0 && opts.replyToMessageId) || null });
    }
  }
}

/** The bot's own user id: the part of its token before the colon. */
export function botUserId(): number | null {
  const id = Number.parseInt(process.env.TELEGRAM_BOT_TOKEN?.split(":")[0] ?? "", 10);
  return Number.isFinite(id) ? id : null;
}

let cachedUsername: string | undefined;

/** The bot's @username (without the @), asked of Telegram once per instance; null if it can't be read. */
export async function botUsername(): Promise<string | null> {
  if (cachedUsername) return cachedUsername;
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(5000) });
    const body = (await response.json()) as { result?: { username?: string; can_read_all_group_messages?: boolean } };
    cachedUsername = body.result?.username;
    if (body.result?.can_read_all_group_messages === false) {
      console.warn("[bot] Telegram's privacy mode is on: unless the bot is a group admin, it only gets messages addressed to it (docs/BOT.md)");
    }
  } catch {
    // Not logged with its error: a failed fetch can carry the URL, token included.
    console.error("Telegram getMe failed");
  }
  return cachedUsername ?? null;
}

/** Whether someone is an admin of the league group; false when Telegram can't be asked. */
export async function isGroupAdmin(userId: number): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return false;
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/getChatMember`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, user_id: userId }),
      signal: AbortSignal.timeout(5000),
    });
    const body = (await response.json()) as { result?: { status?: string } };
    return body.result?.status === "creator" || body.result?.status === "administrator";
  } catch {
    // Not logged with its error: a failed fetch can carry the URL, token included.
    console.error("Telegram getChatMember failed");
    return false;
  }
}

const TYPING_INTERVAL_MS = 4500;

/** Show "typing…" in the chat while `fn` runs. Telegram clears it after 5 seconds, so it is repeated. */
export async function withTyping<T>(chatId: string | number, fn: () => Promise<T>): Promise<T> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const ping = () => {
    if (!token) return;
    fetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action: "typing" }),
    }).catch(() => {});
  };
  ping();
  const timer = setInterval(ping, TYPING_INTERVAL_MS);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}
