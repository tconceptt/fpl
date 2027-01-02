/**
 * The group's messages of the past year. Telegram gives bots no way to look
 * back, so each message is saved as it arrives (the webhook) or is sent
 * (`sendMessage`), one Redis key a month; `scripts/import-chat.ts` adds what
 * was said before. Deleting a message in Telegram doesn't remove it here:
 * bots aren't told.
 */

import { appendToLog, readLog } from "@/lib/bot-state";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A month goes this long after its last message. */
const KEEP_SECONDS = 400 * 24 * 60 * 60;
/** How far back "the latest messages" may reach in a quiet week. */
const RECENT_MS = 3 * DAY_MS;
const MAX_TEXT = 1000;
const IMPORT_BATCH = 500;

export interface ChatMessage {
  /** Telegram's message id. Higher is later. */
  id: number;
  /** Milliseconds. */
  at: number;
  /** Null for the bot itself. */
  userId: number | null;
  /** First name on Telegram. */
  name: string | null;
  text: string;
  replyTo: number | null;
}

const monthKey = (at: number) => `chat:${new Date(at).toISOString().slice(0, 7)}`;
const trimmed = (message: ChatMessage): ChatMessage => ({ ...message, text: message.text.slice(0, MAX_TEXT) });

/** In order, each message once. One that was both imported and saved live differs slightly, so it is matched by id. */
function inOrder(messages: ChatMessage[]): ChatMessage[] {
  return [...new Map(messages.map((m) => [m.id, m])).values()].sort((a, b) => a.id - b.id);
}

/** Save a message. Never throws: a gap in the history is better than a lost reply. */
export async function rememberChat(message: ChatMessage): Promise<void> {
  try {
    await appendToLog(monthKey(message.at), [{ at: message.at, value: trimmed(message) }], KEEP_SECONDS);
  } catch (error) {
    console.error("Could not save a chat message:", error);
  }
}

/** Save many at once, from an export. Running it again adds nothing. */
export async function importChat(messages: ChatMessage[]): Promise<void> {
  const months = new Map<string, ChatMessage[]>();
  for (const m of messages) months.set(monthKey(m.at), [...(months.get(monthKey(m.at)) ?? []), m]);
  for (const [key, inMonth] of months) {
    for (let i = 0; i < inMonth.length; i += IMPORT_BATCH) {
      await appendToLog(key, inMonth.slice(i, i + IMPORT_BATCH).map((m) => ({ at: m.at, value: trimmed(m) })), KEEP_SECONDS);
    }
  }
}

/** Up to `count` of the latest messages sent before message `beforeId`, oldest first. Empty when they can't be read. */
export async function recentChat(beforeId: number | null, count: number, now = Date.now()): Promise<ChatMessage[]> {
  try {
    const since = now - RECENT_MS;
    // A few extra, for messages that arrived after the one being answered.
    const keys = [...new Set([monthKey(since), monthKey(now)])];
    const saved = (await Promise.all(keys.map((key) => readLog<ChatMessage>(key, count + 20)))).flat();
    return inOrder(saved)
      .filter((m) => m.at >= since && (beforeId === null || m.id < beforeId))
      .slice(-count);
  } catch (error) {
    console.error("Could not read the chat history:", error);
    return [];
  }
}

const PAST_MONTH_MS = 10 * 60 * 1000;
const pastMonths = new Map<string, { at: number; messages: Promise<ChatMessage[]> }>();

/** A whole month. One that is over no longer changes, so it is kept for the next search. */
function readMonth(key: string): Promise<ChatMessage[]> {
  if (key === monthKey(Date.now())) return readLog<ChatMessage>(key);
  const kept = pastMonths.get(key);
  if (kept && Date.now() - kept.at < PAST_MONTH_MS) return kept.messages;
  const messages = readLog<ChatMessage>(key);
  pastMonths.set(key, { at: Date.now(), messages });
  messages.catch(() => pastMonths.delete(key));
  return messages;
}

/** Test hook: forget the months kept for the next search. */
export function resetChatMonths(): void {
  pastMonths.clear();
}

/** Everything said between two moments, oldest first. */
export async function chatBetween(from: number, to: number): Promise<ChatMessage[]> {
  const keys: string[] = [];
  const month = new Date(from);
  month.setUTCDate(1);
  month.setUTCHours(0, 0, 0, 0);
  for (; month.getTime() <= to; month.setUTCMonth(month.getUTCMonth() + 1)) keys.push(monthKey(month.getTime()));
  const saved = (await Promise.all(keys.map(readMonth))).flat();
  return inOrder(saved).filter((m) => m.at >= from && m.at <= to);
}
