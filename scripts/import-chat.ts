/**
 * Loads a Telegram Desktop export (JSON, without media) of the league group
 * into the bot's chat archive:
 *
 *   npx tsx --env-file=.env.local scripts/import-chat.ts path/to/result.json
 *
 * Running it again adds only what is new. Keep exports out of this repository.
 */

import { readFileSync } from "node:fs";
import { getRedis } from "@/lib/fpl/cache";
import { importChat, type ChatMessage } from "@/lib/chat-log";
import { describePost } from "@/services/chat-history";

interface Exported {
  id: number;
  type: string;
  date_unixtime: string;
  from?: string | null;
  from_id?: string;
  text?: string | Array<string | { text?: string }>;
  reply_to_message_id?: number;
  media_type?: string;
  photo?: string;
  file?: string;
  sticker_emoji?: string;
  poll?: { question?: string };
  forwarded_from?: string | null;
}

function toMessage(m: Exported, botId: number | null): ChatMessage | null {
  const userId = Number(/^user(\d+)$/.exec(m.from_id ?? "")?.[1]);
  if (m.type !== "message" || !userId) return null;
  const words = (typeof m.text === "string" ? m.text : (m.text ?? []).map((p) => (typeof p === "string" ? p : (p.text ?? ""))).join("")).trim();
  const media = {
    photo: m.photo,
    sticker: m.media_type === "sticker" ? { emoji: m.sticker_emoji } : undefined,
    animation: m.media_type === "animation" || undefined,
    video: m.media_type === "video_file" || m.media_type === "video_message" || undefined,
    voice: m.media_type === "voice_message" || undefined,
    audio: m.media_type === "audio_file" || undefined,
    document: (!m.media_type && m.file) || undefined,
    poll: m.poll,
  };
  const hasMedia = Object.values(media).some(Boolean);
  const text = describePost(hasMedia ? { ...media, caption: words } : { text: words });
  if (!text) return null;
  return {
    id: m.id,
    at: Number(m.date_unixtime) * 1000,
    userId: userId === botId ? null : userId,
    name: m.from ?? null,
    text: m.forwarded_from ? `[forwarded] ${text}` : text,
    replyTo: m.reply_to_message_id ?? null,
  };
}

async function main() {
  const [path, bot] = process.argv.slice(2);
  if (!path) throw new Error("Usage: import-chat.ts <result.json> [the bot's Telegram id]");
  if (!getRedis()) throw new Error("No Redis configured: run with --env-file=.env.local");
  const botId = Number(bot ?? process.env.TELEGRAM_BOT_TOKEN?.split(":")[0]) || null;
  if (!botId) throw new Error("Give the bot's Telegram id as the second argument, so its own messages are told apart.");
  const { messages } = JSON.parse(readFileSync(path, "utf8")) as { messages: Exported[] };
  const saved = messages.map((m) => toMessage(m, botId)).filter((m) => m !== null);
  await importChat(saved);
  console.log(`Saved ${saved.length} of ${messages.length} entries, ${new Date(saved[0].at).toDateString()} to ${new Date(saved[saved.length - 1].at).toDateString()}.`);
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
);
