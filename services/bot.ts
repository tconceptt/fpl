/**
 * Telegram command dispatch (Phase 5.3). `parseCommand` and `parseMessage`
 * are pure; `handleBotCommand` loads what each command needs from the
 * cache-backed services and formats the reply. The webhook has already
 * answered Telegram by then, so a reply may take as long as the function
 * may run; the AI commands (/ask, /roast, /preview, and a /recap whose story
 * isn't written yet) need that.
 */

import * as client from "@/lib/fpl/client";
import { cachedKind } from "@/lib/fpl/cache";
import { escapeHtml } from "@/lib/telegram";
import { chipWindowsFromBootstrap } from "@/lib/chips";
import { getH2HPage } from "@/services/h2h";
import { getLeagueSnapshot, type ManagerSnapshot } from "@/services/league";
import { getPrizes } from "@/services/prizes";
import { aiConfigured } from "@/lib/ai";
import { takeAllowance } from "@/lib/ai-usage";
import { answerQuestion, managersCalled } from "@/services/ai-ask";
import { MAX_NAME_GUESSES } from "@/services/names";
import { findManagers, loadPreviewFacts, loadRoastFacts } from "@/services/ai-facts";
import { recapStory, savedPreview, writePreview, writeRoast } from "@/services/ai-writer";
import { botTeamOrNull, formatBotTeam, getBotTeam, guestLine, hiddenBotTeam } from "@/services/bot-team";
import { getStatsData } from "@/app/stats/getStatData";
import { buildRecap, getRecapInput, recapToTelegramHtml } from "@/services/recap";
import { getSettlement } from "@/services/settled";
import { getTransferFeed, groupTransfersByManager } from "@/services/transfers";
import {
  formatChips,
  formatDeadline,
  formatGwSummary,
  formatH2H,
  formatAiReply,
  formatPreview,
  formatPrizes,
  formatTable,
  formatTransfers,
  formatWinners,
  helpText,
} from "@/services/bot-replies";

export const BOT_COMMANDS = ["table", "gw", "h2h", "chips", "transfers", "recap", "winners", "prizes", "deadline", "ask", "roast", "preview", "botteam", "help", "start"] as const;
export type BotCommand = (typeof BOT_COMMANDS)[number];

export interface ParsedCommand {
  command: BotCommand;
  arg: string | null;
  /** An `ask` that came as a reply or mention, not a command: answered as chat. */
  chat?: boolean;
}

/** "/recap@QitawrariBot 3" -> { command: "recap", arg: "3" }; null for anything that isn't a known command. */
export function parseCommand(text: string | undefined): ParsedCommand | null {
  if (!text) return null;
  const match = /^\/([a-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const command = match[1].toLowerCase();
  if (!(BOT_COMMANDS as readonly string[]).includes(command)) return null;
  const arg = match[2]?.trim() || null;
  return { command: command as BotCommand, arg };
}

/** The parts of a Telegram message the bot reads. */
export interface IncomingMessage {
  text?: string;
  from?: { id: number; is_bot?: boolean; first_name?: string; last_name?: string };
  reply_to_message?: { text?: string; from?: { id: number } };
}

/**
 * What a message asks of the bot, or null when it isn't addressed to it.
 * Besides commands, two things count: mentioning the bot, and replying to
 * any of its messages in words. Both are answered as chat.
 */
export function parseMessage(message: IncomingMessage, bot: { id: number | null; username: string | null }): ParsedCommand | null {
  const text = message.text?.trim();
  if (!text || message.from?.is_bot) return null;
  if (text.startsWith("/")) return parseCommand(text);

  if (bot.username) {
    const mention = new RegExp(`@${bot.username}(?!\\w)`, "gi");
    if (mention.test(text)) return { command: "ask", arg: text.replace(mention, " ").replace(/\s+/g, " ").trim() || null, chat: true };
  }

  const parent = message.reply_to_message;
  if (parent?.text && bot.id !== null && parent.from?.id === bot.id && /\p{L}/u.test(text)) {
    return { command: "ask", arg: text, chat: true };
  }
  return null;
}

/** Who asked, and what they were replying to. Only the AI commands use it. */
export interface CommandContext {
  userId: number | null;
  /** Telegram display name, for "/roast me". Never sent to Claude. */
  userName: string | null;
  /** The bot's own message being replied to. */
  repliedTo: string | null;
}

const NO_CONTEXT: CommandContext = { userId: null, userName: null, repliedTo: null };

export function commandContext(message: IncomingMessage, botId: number | null): CommandContext {
  const parent = message.reply_to_message;
  return {
    userId: message.from?.id ?? null,
    userName: [message.from?.first_name, message.from?.last_name].filter(Boolean).join(" ") || null,
    repliedTo: botId !== null && parent?.from?.id === botId ? parent.text?.slice(0, MAX_REPLIED_TO) ?? null : null,
  };
}

const MAX_QUESTION = 500;
const MAX_REPLIED_TO = 2000;
/** Leaves room for FPL loading and the send inside the route's 60 seconds. */
const AI_TIMEOUT_MS = 40_000;
const AI_OFF = "The AI commands aren't switched on yet.";
const AI_FAILED = "My brain froze on that one. Try again in a minute.";

function fullName(m: ManagerSnapshot): string {
  return `${m.player_name} (${m.entry_name})`;
}

/** `/roast [name]`: the named manager, "me", or whoever had the lowest score in the latest settled gameweek. */
async function roast(arg: string | null, ctx: CommandContext): Promise<string> {
  if (!aiConfigured()) return AI_OFF;
  const snapshot = await getLeagueSnapshot();
  let chosen: ManagerSnapshot[];
  let note: string | null = null;

  if (arg) {
    const aboutSelf = arg.toLowerCase() === "me";
    const query = aboutSelf ? ctx.userName ?? "" : arg.replace(/^@/, "");
    let hits = findManagers(query, snapshot.managers);
    let guessed = false;
    if (aboutSelf && hits.length === 0) hits = findManagers(query.split(" ")[0], snapshot.managers);
    if (!aboutSelf) ({ hits, guessed } = managersCalled(query, snapshot.managers));
    if (aboutSelf && hits.length === 0) return "I can't tell which manager you are. Try /roast followed by your FPL name.";
    if (hits.length > MAX_NAME_GUESSES) return `That fits ${hits.length} people. Which one? ${hits.map((m) => escapeHtml(m.player_name)).join(", ")}`;

    const typed = query.slice(0, 50);
    if (hits.length === 0) return `No manager called "${escapeHtml(typed)}" in the league. See /table for names.`;

    const refused = await takeAllowance(ctx.userId);
    if (refused) return refused;
    if (hits.length > 1) note = `"${typed}" could be ${hits.map(fullName).join(" or ")}, so here is one for each.`;
    else if (guessed) note = `Taking "${typed}" as ${fullName(hits[0])}.`;
    chosen = hits;
  } else {
    const input = await getRecapInput(await defaultRecapGameweek());
    if (input.managers.length === 0) return "Nobody has a score to roast yet.";
    const { entry } = [...input.managers].sort((a, b) => a.netPoints - b.netPoints || b.rank - a.rank)[0];
    const refused = await takeAllowance(ctx.userId);
    if (refused) return refused;
    chosen = snapshot.managers.filter((m) => m.entry === entry);
  }

  const texts = await Promise.all(chosen.map(async (m) => writeRoast(m.entry, await loadRoastFacts(snapshot, m.entry), AI_TIMEOUT_MS)));
  if (texts.every((t) => t === null)) return AI_FAILED;
  const roasts = texts.map((t, i) => t ?? `Nothing came to mind for ${chosen[i].player_name}. Try again in a minute.`);
  return formatAiReply([...(note ? [note] : []), ...roasts].join("\n\n"));
}

/** `/preview` always answers with the fixtures; the written part joins them when AI is available. */
async function preview(ctx: CommandContext): Promise<string> {
  const facts = await loadPreviewFacts();
  if (!facts) return "No gameweek left to preview. The season is over.";
  let story: string | null = null;
  if (aiConfigured()) {
    try {
      story = await savedPreview(facts.gameweek);
      if (!story && (await takeAllowance(ctx.userId)) === null) story = await writePreview(facts, AI_TIMEOUT_MS);
    } catch (error) {
      console.error("Preview story failed:", error);
    }
  }
  return formatPreview(facts, story);
}

async function ask(question: string | null, ctx: CommandContext, chat: boolean): Promise<string> {
  if (!aiConfigured()) return AI_OFF;
  if (!question) return "Ask me anything about the league, e.g. /ask who has taken the most hits?";
  if (question.length > MAX_QUESTION) return `That's a long one. Keep it under ${MAX_QUESTION} characters.`;
  const refused = await takeAllowance(ctx.userId);
  if (refused) return refused;
  const answer = await answerQuestion({ question, previousAnswer: ctx.repliedTo, chat }, AI_TIMEOUT_MS);
  if (!answer) return AI_FAILED;
  return chat ? escapeHtml(answer) : formatAiReply(answer);
}

/** `/botteam`: the bot's own team. A team that is picked but not yet locked in by the deadline stays secret. */
async function botTeam(): Promise<string> {
  const [view, hidden] = await Promise.all([getLeagueSnapshot().then((s) => getBotTeam(s)), hiddenBotTeam()]);
  const secret = hidden && `My GW${hidden.gw} team is picked. You'll see it after the deadline: ${hidden.deadline}.`;
  if (view) return [formatBotTeam(view), ...(secret ? [secret] : [])].join("\n\n");
  return secret ?? "Nothing to show yet. My team appears here once FPL opens the gameweek.";
}

/**
 * The gameweek `/recap` means with no argument: the latest settled one —
 * the current gameweek once its last match has been played, else the one
 * before it (services/settled.ts).
 */
export async function defaultRecapGameweek(): Promise<number | undefined> {
  const settlement = await getSettlement();
  return settlement.settledGameweeks[settlement.settledGameweeks.length - 1];
}

export async function handleBotCommand(parsed: ParsedCommand, ctx: CommandContext = NO_CONTEXT): Promise<string> {
  switch (parsed.command) {
    case "table": {
      const snapshot = await getLeagueSnapshot();
      const guest = await botTeamOrNull(snapshot);
      return [formatTable(snapshot), ...(guest ? [escapeHtml(guestLine(guest))] : [])].join("\n\n");
    }
    case "gw": {
      const snapshot = await getLeagueSnapshot();
      return formatGwSummary(snapshot);
    }
    case "h2h": {
      const page = await getH2HPage();
      return formatH2H(page);
    }
    case "chips": {
      const [snapshot, bootstrap] = await Promise.all([
        getLeagueSnapshot(undefined, { includePicks: false }),
        cachedKind("bootstrap", "bootstrap", () => client.bootstrap()),
      ]);
      return formatChips(snapshot.managers, chipWindowsFromBootstrap(bootstrap.chips), snapshot.currentGameweek);
    }
    case "transfers": {
      const snapshot = await getLeagueSnapshot(undefined, { includePicks: false });
      const feed = await getTransferFeed(snapshot.currentGameweek);
      return formatTransfers(groupTransfersByManager(feed.rows), snapshot.currentGameweek);
    }
    case "recap": {
      let gw: number | undefined;
      if (parsed.arg) {
        const parsedGw = Number.parseInt(parsed.arg, 10);
        if (!/^[0-9]+$/.test(parsed.arg) || parsedGw < 1) return "Usage: /recap [gameweek], e.g. /recap 3";
        gw = parsedGw;
      } else {
        gw = await defaultRecapGameweek();
      }
      const input = await getRecapInput(gw);
      return recapToTelegramHtml(buildRecap(input), await recapStory(input, "command", AI_TIMEOUT_MS));
    }
    case "winners": {
      const stats = await getStatsData();
      return formatWinners(
        stats.stats.map((t) => ({
          player_name: t.managerName,
          entry_name: t.name,
          wins: t.wins,
          gameweeks: t.gameweekWins.map((w) => w.gameweek),
        })),
        stats.finishedGameweeks,
        stats.unresolvedTies.map((t) => ({ gameweeks: t.gameweeks, names: t.tiedTeams.map((x) => x.managerName) }))
      );
    }
    case "prizes": {
      return formatPrizes(await getPrizes());
    }
    case "deadline": {
      const bootstrap = await cachedKind("bootstrap", "bootstrap", () => client.bootstrap());
      const next = bootstrap.events.find((e) => e.is_next) ?? bootstrap.events.find((e) => e.is_current && !e.finished);
      return formatDeadline(next);
    }
    case "ask":
      return ask(parsed.arg, ctx, parsed.chat ?? false);
    case "roast":
      return roast(parsed.arg, ctx);
    case "preview":
      return preview(ctx);
    case "botteam":
      return botTeam();
    case "help":
    case "start":
      return helpText();
  }
}
