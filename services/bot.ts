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
import { dataAsOf, withOldCopies, within } from "@/lib/fpl/old-copies";
import { escapeHtml, isGroupAdmin } from "@/lib/telegram";
import { chipWindowsFromBootstrap } from "@/lib/chips";
import { getH2HPage } from "@/services/h2h";
import { getLeagueSnapshot, type ManagerSnapshot } from "@/services/league";
import { getPrizes } from "@/services/prizes";
import { identify, loadLinks, nameMentions, ownerOf, saveLink, type Mention, type TelegramUser } from "@/services/people";
import { aiConfigured } from "@/lib/ai";
import { takeAllowance } from "@/lib/ai-usage";
import { answerQuestion, managersCalled } from "@/services/ai-ask";
import { recentChat } from "@/lib/chat-log";
import { describePost, transcript, type PostedContent } from "@/services/chat-history";
import { loadGroupMemory } from "@/services/group-memory";
import { MAX_NAME_GUESSES } from "@/services/names";
import { loadPreviewFacts, loadRoastFacts } from "@/services/ai-facts";
import { recapStory, savedPreview, writePreview, writeRoast } from "@/services/ai-writer";
import { botTeamOrNull, formatBotLineup, formatBotTeam, getOwnTeam, guestLine } from "@/services/bot-team";
import { getStatsData } from "@/app/stats/getStatData";
import { buildRecap, getRecapInput, recapToTelegramHtml } from "@/services/recap";
import { getSettlement } from "@/services/settled";
import { getTransferFeed, groupTransfersByManager } from "@/services/transfers";
import {
  formatChips,
  formatDataAge,
  formatDeadline,
  formatGwSummary,
  formatH2H,
  formatAiReply,
  formatPreview,
  formatPrizes,
  formatTable,
  formatTransfers,
  formatWho,
  formatWinners,
  helpText,
} from "@/services/bot-replies";

export const BOT_COMMANDS = ["table", "gw", "h2h", "chips", "transfers", "recap", "winners", "prizes", "deadline", "ask", "roast", "preview", "botteam", "iam", "thisis", "who", "help", "start"] as const;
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
export interface IncomingMessage extends PostedContent {
  message_id?: number;
  from?: TelegramUser;
  reply_to_message?: PostedContent & { message_id?: number; from?: TelegramUser };
  entities?: Array<{ type: string; offset: number; length: number; user?: TelegramUser }>;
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

/**
 * Who asked, and what they were replying to. Accounts are not sent to Claude:
 * people go by their FPL manager or, unlinked and in the chat history only,
 * their first name.
 */
export interface CommandContext {
  from: TelegramUser | null;
  /** The bot's own message being replied to. */
  repliedTo: string | null;
  /** The person whose message is being replied to. */
  repliedToUser: TelegramUser | null;
  /** What that person's message said. */
  repliedToText: string | null;
  mentions: Mention[];
  /** The message itself, so the chat history can stop just before it. */
  messageId: number | null;
}

const NO_CONTEXT: CommandContext = { from: null, repliedTo: null, repliedToUser: null, repliedToText: null, mentions: [], messageId: null };

export function commandContext(message: IncomingMessage, botId: number | null): CommandContext {
  const parent = message.reply_to_message;
  const toPerson = parent?.from && !parent.from.is_bot && parent.from.id !== botId;
  return {
    from: message.from ?? null,
    messageId: message.message_id ?? null,
    repliedToUser: toPerson ? parent.from! : null,
    repliedToText: toPerson ? describePost(parent)?.slice(0, MAX_REPLIED_TO) ?? null : null,
    mentions: (message.entities ?? []).flatMap((en) =>
      en.type === "text_mention" && en.user ? [{ text: message.text?.slice(en.offset, en.offset + en.length) ?? "", user: en.user }] : []
    ),
    repliedTo: botId !== null && parent?.from?.id === botId ? parent.text?.slice(0, MAX_REPLIED_TO) ?? null : null,
  };
}

const MAX_QUESTION = 500;
const MAX_REPLIED_TO = 2000;
/** Messages given with every question. The bot can look further back itself. */
const CHAT_SHOWN = 40;
/** How long a question waits for the league before it is answered without it. */
const LEAGUE_TIMEOUT_MS = 10_000;
/** Leaves room for FPL loading and the send inside the route's 60 seconds. */
const AI_TIMEOUT_MS = 40_000;
const AI_OFF = "The AI commands aren't switched on yet.";
const SAY_WHO = "Send /iam followed by your FPL name once, and I'll remember you.";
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
  const userId = ctx.from?.id ?? null;

  if (arg?.toLowerCase() === "me") {
    const me = identify(ctx.from, snapshot.managers, await loadLinks());
    if (!me) return `I don't know which manager you are. ${SAY_WHO}`;
    const refused = await takeAllowance(userId);
    if (refused) return refused;
    if (!me.sure) note = `Taking you for ${fullName(me.manager)}. If that's wrong, send /iam and your FPL name.`;
    chosen = [me.manager];
  } else if (arg) {
    const links = await loadLinks();
    const query = nameMentions(arg, ctx.mentions, snapshot.managers, links).replace(/^@/, "");
    const { hits, guessed } = managersCalled(query, snapshot.managers, links);
    if (hits.length > MAX_NAME_GUESSES) return `That fits ${hits.length} people. Which one? ${hits.map((m) => escapeHtml(m.player_name)).join(", ")}`;

    const typed = query.slice(0, 50);
    if (hits.length === 0) return `No manager called "${escapeHtml(typed)}" in the league. See /table for names.`;

    const refused = await takeAllowance(userId);
    if (refused) return refused;
    if (hits.length > 1) note = `"${typed}" could be ${hits.map(fullName).join(" or ")}, so here is one for each.`;
    else if (guessed) note = `Taking "${typed}" as ${fullName(hits[0])}.`;
    chosen = hits;
  } else {
    const input = await getRecapInput(await defaultRecapGameweek());
    if (input.managers.length === 0) return "Nobody has a score to roast yet.";
    const { entry } = [...input.managers].sort((a, b) => a.netPoints - b.netPoints || b.rank - a.rank)[0];
    const refused = await takeAllowance(userId);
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
      if (!story && (await takeAllowance(ctx.from?.id ?? null)) === null) story = await writePreview(facts, AI_TIMEOUT_MS);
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
  const refused = await takeAllowance(ctx.from?.id ?? null);
  if (refused) return refused;
  const started = Date.now();
  const [league, links, history, memory] = await Promise.all([
    // Small talk and the bot's own team don't need it.
    within(getLeagueSnapshot(), LEAGUE_TIMEOUT_MS).catch((error) => {
      console.error("Answering without the league:", error);
      return null;
    }),
    loadLinks(),
    recentChat(ctx.messageId, CHAT_SHOWN),
    loadGroupMemory(),
  ]);
  const managers = league?.managers ?? [];
  const members = memory?.members ?? [];
  const called = (user: TelegramUser | null) => members.find((m) => m.userId === user?.id)?.name ?? null;
  const answer = await answerQuestion(
    {
      league,
      question: nameMentions(question, ctx.mentions, managers, links),
      previousAnswer: ctx.repliedTo,
      chat,
      asker: identify(ctx.from, managers, links),
      links,
      repliedToPerson: ctx.repliedToUser?.id === ctx.from?.id ? null : identify(ctx.repliedToUser, managers, links),
      repliedToText: ctx.repliedToText,
      names: { asker: called(ctx.from), repliedTo: called(ctx.repliedToUser) },
      recentChat: transcript(history, { managers, links, members }),
      memory,
      messageId: ctx.messageId,
    },
    Math.max(1, AI_TIMEOUT_MS - (Date.now() - started))
  );
  if (!answer) return AI_FAILED;
  return chat ? escapeHtml(answer) : formatAiReply(answer);
}

/**
 * `/iam [name]` links the sender's Telegram account to a manager; `/thisis
 * [name]`, sent by an admin as a reply, links the person replied to. A team
 * that is already someone's can only be moved by an admin.
 */
async function link(command: "iam" | "thisis", arg: string | null, ctx: CommandContext): Promise<string> {
  const { from } = ctx;
  if (!from) return "I can't see who sent that.";
  const self = command === "iam";
  const user = self ? from : ctx.repliedToUser;
  if (!user) return "Reply to a message from the person you mean with /thisis and their FPL name.";
  if (!self && !(await isGroupAdmin(from.id))) return "Only a group admin can do that. Everyone can link themselves with /iam and their FPL name.";

  const [{ managers }, links] = await Promise.all([getLeagueSnapshot(undefined, { includePicks: false }), loadLinks()]);
  if (!arg) {
    if (!self) return "Add their FPL name, e.g. /thisis Abel";
    const me = identify(from, managers, links);
    if (!me) return `I don't know which manager you are. ${SAY_WHO}`;
    if (!me.sure) return escapeHtml(`I think you are ${fullName(me.manager)}, going by your Telegram name. Send /iam and your FPL name to make it certain.`);
    return escapeHtml(`You are ${fullName(me.manager)}. If that's wrong, send /iam and the right name.`);
  }

  const query = arg.replace(/^@/, "");
  const { hits } = managersCalled(query, managers);
  if (hits.length === 0) return `No manager called "${escapeHtml(query.slice(0, 50))}" in the league. See /table for names.`;
  if (hits.length > 1) return `That fits ${hits.length} people. Use the full name: ${hits.map((m) => escapeHtml(m.player_name)).join(", ")}`;

  const [manager] = hits;
  if (self && ownerOf(manager.entry, links, from.id) && !(await isGroupAdmin(from.id))) {
    return escapeHtml(`Someone else is already linked to ${fullName(manager)}. If that's wrong, ask an admin to reply to one of your messages with /thisis ${manager.player_name}`);
  }
  await saveLink(user, manager.entry, links);
  return escapeHtml(self ? `Got it, you are ${fullName(manager)}. Ask me about "my team" any time.` : `Got it, that is ${fullName(manager)}.`);
}

/** `/botteam`: the bot's own team. A team that is picked but not yet locked in by the deadline stays secret. */
async function botTeam(): Promise<string> {
  const { picks, scored, fplFailed, hidden } = await getOwnTeam();
  const secret = hidden && `My GW${hidden.gw} team is picked. You'll see it after the deadline: ${hidden.deadline}.`;
  const team = scored
    ? formatBotTeam(scored) + formatDataAge(dataAsOf())
    : picks && `${formatBotLineup(picks)}\n\n<i>${fplFailed ? "FPL is down right now, so I can't see the points." : "No points yet: FPL hasn't opened the gameweek."}</i>`;
  if (team) return [team, ...(secret ? [secret] : [])].join("\n\n");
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

/** Replies whose figures go out of date, so they say so when FPL is down. /ask and /botteam see to it themselves. */
const SHOWS_FIGURES: ReadonlySet<BotCommand> = new Set(["table", "gw", "h2h", "chips", "transfers", "recap", "winners", "prizes", "preview"]);

/** The reply to a command. While FPL is down it is worked out from the last data it gave. */
export function handleBotCommand(parsed: ParsedCommand, ctx: CommandContext = NO_CONTEXT): Promise<string> {
  return withOldCopies(async () => {
    const text = await runCommand(parsed, ctx);
    return SHOWS_FIGURES.has(parsed.command) ? text + formatDataAge(dataAsOf()) : text;
  });
}

async function runCommand(parsed: ParsedCommand, ctx: CommandContext): Promise<string> {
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
    case "iam":
    case "thisis":
      return link(parsed.command, parsed.arg, ctx);
    case "who": {
      const [{ managers }, links] = await Promise.all([getLeagueSnapshot(undefined, { includePicks: false }), loadLinks()]);
      return formatWho(managers, links);
    }
    case "help":
    case "start":
      return helpText();
  }
}
