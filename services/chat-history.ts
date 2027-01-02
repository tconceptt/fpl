/**
 * The group chat as the bot reads it: what to save of an incoming message,
 * and saved messages written out as a transcript for Claude. People go by what
 * the group memory says they are called, else by their manager name when they
 * are linked to an FPL team, else by their first name on Telegram.
 */

import { chatBetween, rememberChat, type ChatMessage } from "@/lib/chat-log";
import { dayKey, formatEat } from "@/lib/time";
import type { GroupMember } from "@/services/group-memory";
import { similarity, soundOf } from "@/services/names";
import { identify, type Links, type TelegramUser } from "@/services/people";

/** The parts of a Telegram message that say what was posted. */
export interface PostedContent {
  text?: string;
  caption?: string;
  photo?: unknown;
  sticker?: { emoji?: string };
  animation?: unknown;
  video?: unknown;
  video_note?: unknown;
  voice?: unknown;
  audio?: unknown;
  document?: unknown;
  poll?: { question?: string };
}

/** A message in words: its text, or a label such as "[photo] the caption". Null for service messages. */
export function describePost(message: PostedContent): string | null {
  if (message.text) return message.text;
  const label = message.sticker
    ? `[sticker ${message.sticker.emoji ?? ""}`.trim() + "]"
    : message.poll
      ? `[poll] ${message.poll.question ?? ""}`
      : message.photo
        ? "[photo]"
        : message.animation
          ? "[GIF]"
          : message.video || message.video_note
            ? "[video]"
            : message.voice
              ? "[voice message]"
              : message.audio
                ? "[audio]"
                : message.document
                  ? "[file]"
                  : null;
  return label && [label, message.caption].filter(Boolean).join(" ").trim();
}

/** Save what someone posted. The bot's own messages are saved when it sends them. */
export async function rememberPost(
  message: PostedContent & { message_id: number; date?: number; from?: TelegramUser; reply_to_message?: { message_id?: number } }
): Promise<void> {
  const text = describePost(message);
  if (!text || !message.from || message.from.is_bot) return;
  await rememberChat({
    id: message.message_id,
    at: message.date ? message.date * 1000 : Date.now(),
    userId: message.from.id,
    name: message.from.first_name ?? null,
    text,
    replyTo: message.reply_to_message?.message_id ?? null,
  });
}

interface Manager {
  entry: number;
  player_name: string;
  entry_name: string;
}

/** What is needed to put a name to a message. */
export interface People {
  managers: Manager[];
  links: Links;
  members: GroupMember[];
}

function speakerName(m: ChatMessage, { managers, links, members }: People): string {
  if (m.userId === null) return "You";
  const known = members.find((p) => p.userId === m.userId);
  if (known) return known.name;
  const who = identify({ id: m.userId, first_name: m.name ?? undefined }, managers, links);
  return who?.sure ? who.manager.player_name : (m.name ?? "Someone");
}

/**
 * One line per message: "[Sat 3:05 PM] Abel (replying to you): text". `dated`
 * is for older chats: the date and the message's number. `all` is where to
 * look for the messages replied to.
 */
export function transcript(messages: ChatMessage[], people: People, { dated = false, maxText = 300, all = messages } = {}): string[] {
  const byId = new Map(all.map((m) => [m.id, m]));
  return messages.map((m) => {
    const parent = m.replyTo === null ? undefined : byId.get(m.replyTo);
    const reply = parent ? ` (replying to ${parent.userId === null ? "you" : speakerName(parent, people)})` : "";
    // On one line, so nobody can write what looks like someone else's message.
    const text = m.text.replace(/<\/?\w+>/g, " ").replace(/\s+/g, " ").trim();
    const when = dated ? `#${m.id} ${dayKey(new Date(m.at))} ${formatEat(new Date(m.at))}` : formatEat(new Date(m.at));
    return `[${when}] ${speakerName(m, people)}${reply}: ${text.length > maxText ? `${text.slice(0, maxText)}…` : text}`;
  });
}

/** Stricter than for names: "shro" is "shiro" (0.92), "share" isn't (0.84). */
const SAME_WORD = 0.87;
/** Words this long are also found inside longer ones. */
const MIN_PART = 5;

/**
 * Whether a message contains any of `words`, as typed or as they sound, so
 * that Amharic finds the same word in English letters and the reverse.
 */
export function wordFinder(words: string[]): (text: string) => boolean {
  const typed = words.map((w) => w.trim().toLowerCase()).filter(Boolean);
  const sounds = typed.map(soundOf).filter((s) => s.length >= 3);
  const seen = new Map<string, boolean>();
  const soundsRight = (word: string) => {
    let hit = seen.get(word);
    if (hit === undefined) {
      hit = sounds.some((s) => similarity(soundOf(word), s) > SAME_WORD);
      seen.set(word, hit);
    }
    return hit;
  };
  return (text) => {
    const lower = text.toLowerCase();
    // Short ones only as whole words: "bet" is inside half of Amharic typed in English letters.
    const inText: string[] = lower.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
    if (typed.some((w) => (w.length < MIN_PART ? inText.includes(w) : lower.includes(w)))) return true;
    if (sounds.some((s) => s.includes(" ") && soundOf(lower).includes(s))) return true;
    return inText.some(soundsRight);
  };
}

const PAGE = 200;
const MAX_HITS = 80;
const AROUND = 15;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ChatSearch {
  /** EAT days, "2026-09-04". */
  from?: string;
  to?: string;
  person?: string;
  words?: string[];
  /** The number of a message to read the conversation around. */
  around?: number;
}

/** The saved chat, for the read_chat tool. `beforeId` is the message being answered. */
export async function searchChat(search: ChatSearch, people: People, beforeId: number | null, now = Date.now()) {
  const filtered = Boolean(search.person?.trim() || search.words?.length || search.around);
  const day = (text: string | undefined) => (text ? Date.parse(`${text}T00:00:00+03:00`) : NaN);
  const from = day(search.from);
  const to = day(search.to) + DAY_MS;
  const all = (await chatBetween(Number.isNaN(from) ? now - (filtered ? 400 : 3) * DAY_MS : from, Number.isNaN(to) ? now : to)).filter(
    (m) => beforeId === null || m.id < beforeId
  );
  const lines = (messages: ChatMessage[]) => transcript(messages, people, { dated: true, all });

  if (search.around) {
    const i = all.findIndex((m) => m.id >= search.around!);
    return { messages: i < 0 ? [] : lines(all.slice(Math.max(0, i - AROUND), i + AROUND + 1)) };
  }

  const found = search.words?.length ? wordFinder(search.words) : () => true;
  const isPerson = search.person?.trim() ? wordFinder([search.person]) : () => true;
  const hits = all.filter((m) => isPerson(`${speakerName(m, people)} ${m.name ?? ""}`) && found(m.text));
  const shown = hits.slice(-(filtered ? MAX_HITS : PAGE));
  const perMonth: Record<string, number> = {};
  for (const m of hits) {
    const month = new Date(m.at).toISOString().slice(0, 7);
    perMonth[month] = (perMonth[month] ?? 0) + 1;
  }
  return {
    found: hits.length,
    ...(hits.length > shown.length ? { perMonth, note: "Only the latest are shown. Narrow the dates for earlier ones." } : {}),
    messages: lines(shown),
  };
}
