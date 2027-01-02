/**
 * Telegram webhook (Phase 5.3). Registered with `setWebhook` and a
 * `secret_token`; every update must carry that token in
 * `X-Telegram-Bot-Api-Secret-Token`. Only messages from the league group
 * (`TELEGRAM_CHAT_ID`) are read — anything else is acknowledged and dropped
 * so Telegram doesn't retry it. Every group message is saved for about a
 * year, so the bot can follow and search the conversation (lib/chat-log.ts).
 *
 * Telegram gets its 200 at once and the reply is worked out in `after()`,
 * because an AI answer takes longer than Telegram waits before delivering
 * the update again. Each update is also claimed once, so a redelivery never
 * repeats a reply.
 */

import { NextResponse, after } from "next/server";
import { claimOnce } from "@/lib/bot-state";
import { botUserId, botUsername, sendMessage, withTyping } from "@/lib/telegram";
import { withUpstreamCounter, logTelemetry } from "@/lib/fpl/telemetry";
import { rememberPost } from "@/services/chat-history";
import { commandContext, handleBotCommand, parseMessage, type IncomingMessage, type ParsedCommand } from "@/services/bot";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

const UPDATE_CLAIM_TTL = 24 * 60 * 60;

interface TelegramUpdate {
  update_id?: number;
  message?: IncomingMessage & {
    message_id: number;
    date?: number;
    chat: { id: number | string; type: string };
  };
}

/** False only when this update was certainly handled already; without Redis it is better to answer twice than never. */
async function firstDelivery(updateId: number | undefined): Promise<boolean> {
  if (updateId === undefined) return true;
  try {
    return await claimOnce(`update:${updateId}`, UPDATE_CLAIM_TTL);
  } catch (error) {
    console.error("Could not claim Telegram update:", error);
    return true;
  }
}

async function reply(message: NonNullable<TelegramUpdate["message"]>, parsed: ParsedCommand, botId: number | null): Promise<void> {
  await withUpstreamCounter(async () => {
    let text: string;
    try {
      text = await withTyping(message.chat.id, () => handleBotCommand(parsed, commandContext(message, botId)));
    } catch (error) {
      console.error(`Bot command /${parsed.command} failed:`, error);
      text = "Couldn't reach FPL just now — try again in a minute.";
    } finally {
      logTelemetry(`/api/telegram/webhook (${parsed.command})`);
    }

    try {
      await sendMessage(text, { chatId: message.chat.id, replyToMessageId: message.message_id });
    } catch (error) {
      console.error("Telegram sendMessage failed:", error);
    }
  });
}

export async function POST(request: Request) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret || request.headers.get("x-telegram-bot-api-secret-token") !== secret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
  } catch {
    return NextResponse.json({ ok: true, ignored: "bad json" });
  }

  const message = update.message;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!message || !chatId || String(message.chat.id) !== String(chatId)) {
    return NextResponse.json({ ok: true, ignored: "chat" });
  }

  const botId = botUserId();
  const mayMention = message.text?.includes("@") && !message.text.startsWith("/");
  const parsed = parseMessage(message, { id: botId, username: mayMention ? await botUsername() : null });
  if (!parsed) {
    after(() => rememberPost(message));
    return NextResponse.json({ ok: true, ignored: "not addressed to the bot" });
  }
  if (!(await firstDelivery(update.update_id))) {
    return NextResponse.json({ ok: true, ignored: "duplicate" });
  }

  after(async () => {
    await rememberPost(message);
    await reply(message, parsed, botId);
  });
  return NextResponse.json({ ok: true, command: parsed.command });
}
