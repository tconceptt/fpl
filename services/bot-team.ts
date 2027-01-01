/**
 * The bot's own team: a guest in the league, run by FPL's rules but kept
 * here, because FPL's terms allow neither a second account per person nor
 * automated ones. It can't win prizes, so it never enters the league
 * snapshot that prizes, ownership and records are built from.
 *
 * In the hour before each deadline the tick works out the best legal plans
 * (services/bot-team-plan.ts), Claude picks one and says why, and the team is
 * saved. Nobody sees it until the deadline has passed. If Claude can't
 * answer, the plan with the best figures is used; if every tick is missed,
 * last week's team plays on, as it would on FPL.
 */

import { z } from "zod";
import { leagueConfig } from "@/config/league";
import { WRITER_MODEL, aiConfigured, anthropic, logAiError, textOf } from "@/lib/ai";
import { recordSpend, withinBudget } from "@/lib/ai-usage";
import { claimOnce, getState, releaseClaim, setState } from "@/lib/bot-state";
import { chipLabel, chipStatus, chipWindowsFromBootstrap } from "@/lib/chips";
import * as client from "@/lib/fpl/client";
import { cached, cachedKind } from "@/lib/fpl/cache";
import type { BootstrapData, BootstrapEvent, BootstrapPlayer, Fixture, LiveGameweekData, PlayerMatchStats, TeamDetails, TeamPick } from "@/lib/fpl/types";
import { escapeHtml, sendMessage } from "@/lib/telegram";
import { formatEatDate } from "@/lib/time";
import { describe, loadOutlooks, loadSeasonFixtures, type Outlook } from "@/services/advice";
import { plainText, unknownNumbers } from "@/services/ai-writer";
import {
  SQUAD_BUDGET,
  WEEK_WEIGHTS,
  buildSquad,
  chipIsWorthIt,
  lineup,
  nextFreeTransfers,
  predictedPoints,
  replaceUnavailable,
  sellPrice,
  squadProblem,
  squadValue,
  toCandidates,
  transferPlans,
  type Candidate,
  type LineupChip,
  type OwnedPlayer,
  type Plan,
} from "@/services/bot-team-plan";
import { buildLivePointsMap, buildTeamBreakdown, countPlayersToStart, resolveProvisionalPicks, sumPicks, type PlayerBreakdown } from "@/services/fpl-live";
import { forecastPlayers } from "@/services/underlying";
import { getLeagueSnapshot, type LeagueSnapshot } from "@/services/league";
import type { GuestStanding } from "@/types/league";

// --- What is saved ---

export interface BotWeek {
  gw: number;
  chip: string | null;
  /** The team that plays, in FPL's pick order. */
  picks: TeamPick[];
  /** The squad and bank carried forward: on a Free Hit, the ones from before it. */
  squad: OwnedPlayer[];
  bank: number;
  /** Free transfers available for the next gameweek. */
  freeTransfers: number;
  transfers: Array<{ in: number; out: number }>;
  hit: number;
  /** Predicted points when it was picked, after the hit. */
  predicted: number | null;
  reason: string | null;
  decidedAt: string;
  /** Picked well before the deadline: checked once more in the last hour in case someone is ruled out. */
  early?: boolean;
  /** Gross points once FPL has finalised the gameweek. */
  finalPoints?: number;
}

const STATE_TTL = 300 * 24 * 60 * 60;
const MATCH_STATS_TTL = 7 * 24 * 60 * 60;
const DECIDE_WINDOW_MS = 60 * 60 * 1000;
/** A reveal missed by more than this is dropped rather than posted late. */
const REVEAL_WINDOW_MS = 12 * 60 * 60 * 1000;
const DECIDE_LOCK_TTL = 2 * 60;
const REVEAL_CLAIM_TTL = 7 * 24 * 60 * 60;
const MAX_TOKENS = 8000;

/** One document per season, named by the year it starts in. */
function teamKey(events: Pick<BootstrapEvent, "deadline_time">[]): string {
  return `team:${new Date(events[0].deadline_time).getUTCFullYear()}`;
}

async function loadWeeks(events: BootstrapEvent[]): Promise<BotWeek[]> {
  return (await getState<BotWeek[]>(teamKey(events))) ?? [];
}

/** Add or replace weeks, keeping the rest as they are in Redis now. */
async function saveWeeks(events: BootstrapEvent[], changed: BotWeek[]): Promise<BotWeek[]> {
  const byGw = new Map((await loadWeeks(events)).map((w) => [w.gw, w]));
  for (const w of changed) byGw.set(w.gw, w);
  const weeks = [...byGw.values()].sort((a, b) => a.gw - b.gw);
  await setState(teamKey(events), weeks, STATE_TTL);
  return weeks;
}

const deadlineOf = (events: BootstrapEvent[], gw: number) => Date.parse(events.find((e) => e.id === gw)?.deadline_time ?? "");

/** Weeks whose deadline has passed. The others are secret. */
export function startedWeeks(weeks: BotWeek[], events: BootstrapEvent[], now: Date): BotWeek[] {
  return weeks.filter((w) => deadlineOf(events, w.gw) <= now.getTime());
}

/** The same team again for every gameweek up to `gw` that has none, as FPL does when a manager does nothing. */
export function carryOver(weeks: BotWeek[], gw: number, now: Date): BotWeek[] {
  const added: BotWeek[] = [];
  const last = weeks[weeks.length - 1];
  if (!last) return added;
  // After a Free Hit the team from before it comes back.
  const base = [...weeks].reverse().find((w) => w.chip !== "freehit");
  if (!base) return added;
  let free = last.freeTransfers;
  for (let next = last.gw + 1; next <= gw; next++) {
    free = nextFreeTransfers(free, 0, null);
    added.push({
      gw: next,
      chip: null,
      picks: base.picks.map((p) => ({ ...p, multiplier: p.is_captain ? 2 : p.position <= 11 ? 1 : 0 })),
      squad: last.squad,
      bank: last.bank,
      freeTransfers: free,
      transfers: [],
      hit: 0,
      predicted: null,
      reason: null,
      decidedAt: now.toISOString(),
    });
  }
  return added;
}

// --- Deciding ---

const asLineupChip = (chip: string | null): LineupChip => (chip === "bboost" || chip === "3xc" ? chip : null);
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Chips the bot can still play in `gw`. Its first team can't use a Wildcard or Free Hit: a new team is one already. */
function usableChips(bootstrap: BootstrapData, weeks: BotWeek[], gw: number) {
  const played = weeks.flatMap((w) => (w.chip ? [{ name: w.chip, event: w.gw }] : []));
  return chipStatus(played, chipWindowsFromBootstrap(bootstrap.chips), gw)
    .filter((s) => s.status === "available" && s.window.startEvent <= gw)
    .map((s) => s.window)
    .filter((w) => weeks.length > 0 || (w.name !== "wildcard" && w.name !== "freehit"));
}

function firstPlans(pool: Candidate[], chips: string[]): Plan[] {
  return [null, ...chips]
    .map((chip): Plan => {
      const squad = buildSquad(pool, SQUAD_BUDGET, asLineupChip(chip));
      return { squad, ins: [], outs: [], chip, hit: 0, predicted: predictedPoints(squad, asLineupChip(chip)), value: squadValue(squad, asLineupChip(chip)) };
    })
    .sort((a, b) => b.value - a.value);
}

/** The best transfers, plus any chip whose gain clears its bar; a chip that does goes first. */
function weeklyPlans(last: BotWeek, pool: Candidate[], chips: ReturnType<typeof usableChips>, gw: number): Plan[] {
  const normal = transferPlans(last, pool);
  const best = normal[0];
  const byId = new Map(pool.map((p) => [p.id, p]));
  const funds = last.bank + last.squad.reduce((sum, o) => sum + sellPrice(o.paid, byId.get(o.id)?.price ?? 0), 0);

  const chipPlans = chips.flatMap((window): Array<Plan & { strength: number }> => {
    const chip = window.name;
    let plan: Plan;
    let gain: number;
    if (chip === "bboost" || chip === "3xc") {
      plan = { ...transferPlans(last, pool, chip)[0] };
      gain = plan.predicted - predictedPoints(plan.squad, null) + plan.hit;
    } else {
      const weeks = chip === "freehit" ? 1 : undefined;
      const squad = buildSquad(pool, funds, null, weeks);
      const owned = new Set(last.squad.map((o) => o.id));
      const kept = new Set(squad.map((p) => p.id));
      plan = {
        squad,
        ins: squad.filter((p) => !owned.has(p.id)),
        outs: last.squad.flatMap((o) => (kept.has(o.id) ? [] : [byId.get(o.id)!])),
        chip,
        hit: 0,
        predicted: predictedPoints(squad, null),
        value: 0,
      };
      gain = chip === "freehit" ? plan.predicted - best.predicted : squadValue(squad, null) - squadValue(best.squad, null) + best.hit;
    }
    if (!chipIsWorthIt(chip, gain, gw, window, chips.length)) return [];
    return [{ ...plan, value: best.value + gain, strength: gain }];
  });
  return [...chipPlans.sort((a, b) => b.strength - a.strength).slice(0, 1), ...normal.slice(0, 4)];
}

/** The bank after a plan's transfers. */
function spend(last: Pick<BotWeek, "squad" | "bank">, plan: Pick<Plan, "ins" | "outs">): number {
  const paid = new Map(last.squad.map((o) => [o.id, o.paid]));
  return last.bank + plan.outs.reduce((sum, p) => sum + sellPrice(paid.get(p.id) ?? p.price, p.price), 0) - plan.ins.reduce((sum, p) => sum + p.price, 0);
}

/** Captains worth choosing between: predicted within a whisker of the best. */
function captainOptions(plan: Plan): Candidate[] {
  const eleven = new Set(lineup(plan.squad, null).filter((p) => p.position <= 11).map((p) => p.element));
  const ranked = plan.squad.filter((p) => eleven.has(p.id)).sort((a, b) => b.weeks[0] - a.weeks[0] || a.id - b.id);
  return ranked.filter((p) => p.weeks[0] >= ranked[0].weeks[0] - 0.5).slice(0, 3);
}

/** Turn a chosen plan into the week that is saved. Throws rather than save an illegal team. */
export function toWeek(gw: number, last: BotWeek | null, plan: Plan, captainId: number | undefined, reason: string | null, now: Date): BotWeek {
  const problem = squadProblem(plan.squad);
  if (problem) throw new Error(`The bot picked an illegal squad: ${problem}`);
  const freeHit = plan.chip === "freehit";
  const cost = plan.squad.reduce((sum, p) => sum + p.price, 0);
  const bank = last ? spend(last, plan) : SQUAD_BUDGET - cost;
  if (bank < 0) throw new Error(`The bot picked a squad it can't afford, by ${-bank}`);
  const paid = new Map(last?.squad.map((o) => [o.id, o.paid]));
  const chip = asLineupChip(plan.chip);
  return {
    gw,
    chip: plan.chip,
    picks: lineup(plan.squad, chip, captainId),
    squad: freeHit && last ? last.squad : plan.squad.map((p) => ({ id: p.id, paid: paid.get(p.id) ?? p.price })),
    bank: freeHit && last ? last.bank : bank,
    freeTransfers: last ? nextFreeTransfers(last.freeTransfers, plan.ins.length, plan.chip) : 1,
    transfers: last ? pairUp(plan) : [],
    hit: plan.hit,
    predicted: round1(plan.predicted),
    reason,
    decidedAt: now.toISOString(),
  };
}

/** Transfers as out/in pairs in the same position. */
function pairUp(plan: Plan): BotWeek["transfers"] {
  const ins = [...plan.ins].sort((a, b) => a.type - b.type);
  return [...plan.outs].sort((a, b) => a.type - b.type).map((out, i) => ({ out: out.id, in: ins[i].id }));
}

const SYSTEM = `You manage ${leagueConfig.botTeam.name}, your own Fantasy Premier League team, as a guest in a mini-league of friends. You are their Telegram bot, and you want to beat them.

You get a few legal plans for the coming gameweek, each already worked out and rated. The rating adds up predicted points over the next six gameweeks, later ones counting less, minus any points hit. Ratings within about 1 of each other are as good as equal: choose between those on what the figures miss, such as a doubt over fitness, a low chance of starting, the run of fixtures, or a player few rivals own. Otherwise take the best-rated plan. Then choose the captain from that plan's captainOptions.

In "reason", tell the group in the first person why you went this way: one to three short, plain sentences, at most 45 words. Name the decision that mattered most. Dry confidence is welcome; no "like a..." comparisons, no emoji, no markdown. Use only figures that are in the facts, and call predictions predictions. Don't mention plans, ratings or options: they only see the team.`;

const CHOICE_SCHEMA = {
  type: "object",
  properties: { plan: { type: "integer" }, captain: { type: "string" }, reason: { type: "string" } },
  required: ["plan", "captain", "reason"],
  additionalProperties: false,
} as const;
const choiceSchema = z.object({ plan: z.number().int(), captain: z.string(), reason: z.string() });

interface Choice {
  plan: Plan;
  captainId?: number;
  reason: string | null;
}

/** Claude's choice among the plans. Anything that goes wrong means the top plan with no explanation. */
async function choose(gw: number, deadline: string, plans: Plan[], outlooks: Map<number, Outlook>, timeoutMs: number): Promise<Choice> {
  const fallback: Choice = { plan: plans[0], reason: null };
  const player = (p: Candidate) => {
    const o = outlooks.get(p.id);
    return o ? describe(o) : { player: p.name };
  };
  const facts = {
    gameweek: gw,
    deadline,
    plans: plans.map((plan, i) => ({
      plan: i + 1,
      rating: round1(plan.value),
      predictedPointsThisGameweek: round1(plan.predicted),
      chip: plan.chip ? chipLabel(plan.chip) : null,
      pointsHit: plan.hit,
      out: plan.outs.map(player),
      in: plan.ins.map(player),
      captainOptions: captainOptions(plan).map((p) => ({ player: p.name, predictedPoints: p.weeks[0] })),
      squad: plan.squad.map((p) => ({ player: p.name, predictedPoints: p.weeks[0], ownedInThisLeagueBy: outlooks.get(p.id)?.leagueOwners.length ?? 0, doubt: outlooks.get(p.id)?.availability ?? undefined })),
    })),
  };

  try {
    if (!aiConfigured() || !(await withinBudget("recap"))) return fallback;
    const response = await anthropic().beta.messages.create(
      {
        model: WRITER_MODEL,
        max_tokens: MAX_TOKENS,
        output_config: { effort: "medium", format: { type: "json_schema", schema: CHOICE_SCHEMA } },
        system: SYSTEM,
        messages: [{ role: "user", content: `<facts>\n${JSON.stringify(facts)}\n</facts>\n\nPick the plan and the captain.` }],
        // If a safety check declines, the API retries on another model in the same call.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      },
      { signal: AbortSignal.timeout(timeoutMs) }
    );
    await recordSpend(response.model, response.usage);
    if (response.stop_reason !== "end_turn") {
      console.error(`[ai] bot team: stopped with ${response.stop_reason}`);
      return fallback;
    }
    const choice = choiceSchema.parse(JSON.parse(textOf(response.content)));
    const plan = plans[choice.plan - 1];
    if (!plan) return fallback;
    const unknown = unknownNumbers(choice.reason, facts);
    if (unknown.length > 0) console.warn(`[ai] bot team: reason dropped, unknown numbers ${unknown.join(", ")}`);
    return {
      plan,
      captainId: captainOptions(plan).find((p) => p.name === choice.captain)?.id,
      reason: unknown.length > 0 ? null : plainText(choice.reason) || null,
    };
  } catch (error) {
    logAiError("bot team", error);
    return fallback;
  }
}

/** Match stats for every finished gameweek. They hardly change afterwards, so they are kept a week. */
async function loadMatchStats(events: BootstrapEvent[]): Promise<Map<number, Map<number, PlayerMatchStats>>> {
  const finished = events.filter((e) => e.finished).map((e) => e.id);
  const loaded = await Promise.all(finished.map((gw) => cached(`match-stats:${gw}`, MATCH_STATS_TTL, () => client.matchStats(gw))));
  return new Map(finished.map((gw, i) => [gw, new Map(loaded[i])]));
}

/** Pick and save the team for the next deadline. With `start` it may be the bot's first one. */
export async function decideBotTeam(now: Date, timeoutMs: number, start = false): Promise<BotWeek | null> {
  const bootstrap = await cachedKind("bootstrap", "bootstrap", () => client.bootstrap());
  const next = bootstrap.events.find((e) => e.is_next);
  if (!next || Date.parse(next.deadline_time) <= now.getTime()) return null;
  const gw = next.id;
  let weeks = await loadWeeks(bootstrap.events);
  if (weeks.length === 0 && !start) return null;
  const existing = weeks.find((w) => w.gw === gw);
  if (existing && !existing.early) return existing;

  const [outlooks, fixtures] = await Promise.all([loadOutlooks(await getLeagueSnapshot()), loadSeasonFixtures()]);
  if (!outlooks || outlooks.gameweek !== gw) return null;
  // Without predictions every player looks worthless. Try again on the next tick.
  if (outlooks.sourcesAvailable.length === 0) throw new Error(`No predictions for GW${gw} yet`);
  const startChances = new Map(outlooks.players.map((o) => [o.id, o.predicted?.startChance ?? null]));
  const forecasts = forecastPlayers({
    players: bootstrap.elements,
    stats: await loadMatchStats(bootstrap.events),
    fixtures,
    nextGameweek: gw,
    weeks: WEEK_WEIGHTS.length,
    startChance: (id) => startChances.get(id) ?? null,
  });
  const pool = toCandidates(outlooks.players, forecasts.players, forecasts.weaker);
  const byId = new Map(pool.map((p) => [p.id, p]));

  let week: BotWeek;
  if (existing) {
    week = recheck(existing, weeks.length === 1, byId, pool);
  } else {
    weeks = [...weeks, ...carryOver(weeks, gw - 1, now)];
    const last = weeks[weeks.length - 1] ?? null;
    const chips = usableChips(bootstrap, weeks, gw);
    const plans = last ? weeklyPlans(last, pool, chips, gw) : firstPlans(pool, chips.map((c) => c.name));
    const choice = await choose(gw, formatEatDate(new Date(next.deadline_time)), plans, new Map(outlooks.players.map((o) => [o.id, o])), timeoutMs);
    week = toWeek(gw, last, choice.plan, choice.captainId, choice.reason, now);
    if (Date.parse(next.deadline_time) - now.getTime() > DECIDE_WINDOW_MS) week.early = true;
  }

  // The work above takes a while; a team saved after the deadline would be cheating.
  if (Date.now() >= Date.parse(next.deadline_time)) return null;
  await saveWeeks(bootstrap.events, [...weeks.filter((w) => w.gw < gw), week]);
  return week;
}

/** A team picked early stands, unless someone in it can no longer play. Only the first squad may still be changed for free. */
function recheck(week: BotWeek, firstTeam: boolean, byId: Map<number, Candidate>, pool: Candidate[]): BotWeek {
  const settled: BotWeek = { ...week };
  delete settled.early;
  const squad = week.picks.map((p) => byId.get(p.element)).filter((p): p is Candidate => p !== undefined);
  if (squad.length !== 15 || !squad.some((p) => p.out)) return settled;
  const chip = asLineupChip(week.chip);
  const budget = week.bank + squad.reduce((sum, p) => sum + p.price, 0);
  const next = firstTeam ? replaceUnavailable(squad, pool, budget, chip) : squad;
  const captain = week.picks.find((p) => p.is_captain)?.element;
  const captainStays = next.some((p) => p.id === captain && !p.out);
  const unchanged = next.every((p) => squad.includes(p));
  const paid = new Map(week.squad.map((o) => [o.id, o.paid]));
  return {
    ...settled,
    picks: lineup(next, chip, captainStays ? captain : undefined),
    squad: unchanged ? week.squad : next.map((p) => ({ id: p.id, paid: paid.get(p.id) ?? p.price })),
    bank: unchanged ? week.bank : budget - next.reduce((sum, p) => sum + p.price, 0),
    predicted: round1(predictedPoints(next, chip) - week.hit),
    // The reason may praise someone who is no longer there.
    reason: unchanged && captainStays ? week.reason : null,
  };
}

// --- Scoring ---

function asDetails(week: BotWeek): TeamDetails {
  return {
    active_chip: week.chip,
    automatic_subs: [],
    entry_history: { event_transfers: week.transfers.length, event_transfers_cost: week.hit, points_on_bench: 0, points: 0 },
    picks: week.picks,
  };
}

/** The week's picks with auto-subs and the vice-captain swap made the way FPL will make them, and who swapped. */
export function resolveWeek(week: BotWeek, live: LiveGameweekData, fixtures: Fixture[], players: Map<number, BootstrapPlayer>): TeamDetails {
  const details = asDetails(week);
  const picks = resolveProvisionalPicks(details, live, fixtures, players);
  const ins = week.chip === "bboost" ? [] : picks.filter((p) => p.position > 11 && p.multiplier > 0);
  const outs = week.chip === "bboost" ? [] : picks.filter((p) => p.position <= 11 && p.multiplier === 0);
  // Like FPL, show a substitute in the eleven and the player he replaced on the bench.
  const automatic_subs = ins.map((sub, i) => {
    const out = outs[i];
    [sub.position, out.position] = [out.position, sub.position];
    return { entry: 0, element_in: sub.element, element_out: out.element, event: week.gw };
  });
  return { ...details, picks: picks.sort((a, b) => a.position - b.position), automatic_subs };
}

export interface BotTeamRow {
  name: string;
  manager: string;
  isBot: boolean;
  points: number;
}

/** What the bot picked for a gameweek. */
export interface BotLineup {
  teamName: string;
  managerName: string;
  gw: number;
  chip: string | null;
  hit: number;
  captain: string | null;
  transfers: Array<{ in: string; out: string }>;
  predicted: number | null;
  reason: string | null;
  players: Array<PlayerBreakdown & { name: string; ownership: number }>;
}

export interface BotTeamView extends BotLineup {
  /** The first gameweek the bot played. */
  since: number;
  /** This gameweek, before and after the hit. */
  points: number;
  netPoints: number;
  /** Every gameweek since the first, after hits. */
  total: number;
  playersToStart: number;
  /** How many managers the bot is ahead of in this gameweek, and how many there are. */
  beat: number;
  managers: number;
  /** Everyone's points since the bot joined, so all start level. Best first. */
  levelTable: BotTeamRow[];
}

async function scoreInputs(gw: number): Promise<{ live: LiveGameweekData; fixtures: Fixture[] }> {
  const [live, fixtures] = await Promise.all([
    cachedKind("live", `live:${gw}`, () => client.live(gw)),
    cachedKind("fixtures", `fixtures:${gw}`, () => client.fixtures(gw)),
  ]);
  return { live, fixtures };
}

function toLineup(week: BotWeek, details: TeamDetails, live: LiveGameweekData, fixtures: Fixture[], bootstrap: BootstrapData): BotLineup {
  const players = new Map(bootstrap.elements.map((p) => [p.id, p]));
  const name = (id: number) => players.get(id)?.web_name ?? "Unknown";
  const captain = details.picks.find((p) => p.multiplier >= 2) ?? details.picks.find((p) => p.is_captain);
  return {
    teamName: leagueConfig.botTeam.name,
    managerName: leagueConfig.botTeam.manager,
    gw: week.gw,
    chip: week.chip,
    hit: week.hit,
    captain: captain ? name(captain.element) : null,
    transfers: week.transfers.map((t) => ({ in: name(t.in), out: name(t.out) })),
    predicted: week.predicted,
    reason: week.reason,
    players: buildTeamBreakdown(details, live, fixtures, players, new Map(bootstrap.teams.map((t) => [t.id, t]))).map((p) => ({
      ...p,
      name: name(p.id),
      ownership: Number.parseFloat(players.get(p.id)?.selected_by_percent ?? "0") || 0,
    })),
  };
}

/**
 * The team for a gameweek whose deadline has passed but which FPL hasn't
 * opened yet, or null. FPL is usually down for that hour or so, and the team
 * is ours: only the players' names come from FPL.
 */
export async function waitingBotTeam(now: Date = new Date()): Promise<BotLineup | null> {
  const bootstrap = await cachedKind("bootstrap", "bootstrap", () => client.bootstrap());
  const week = startedWeeks(await loadWeeks(bootstrap.events), bootstrap.events, now).at(-1);
  const opened = bootstrap.events.find((e) => e.is_current)?.id ?? 0;
  return week && week.gw > opened ? toLineup(week, asDetails(week), { elements: [] }, [], bootstrap) : null;
}

/** The bot's team in the snapshot's gameweek, or null when it has none there yet. */
export async function getBotTeam(snapshot: LeagueSnapshot, now: Date = new Date()): Promise<BotTeamView | null> {
  const bootstrap = await cachedKind("bootstrap", "bootstrap", () => client.bootstrap());
  const weeks = startedWeeks(await loadWeeks(bootstrap.events), bootstrap.events, now).filter((w) => w.gw <= snapshot.selectedGameweek);
  const week = weeks.find((w) => w.gw === snapshot.selectedGameweek);
  if (!week) return null;

  const players = new Map(bootstrap.elements.map((p) => [p.id, p]));
  const gross = new Map<number, number>();
  await Promise.all(
    weeks.map(async (w) => {
      if (w.finalPoints !== undefined) return void gross.set(w.gw, w.finalPoints);
      const { live, fixtures } = await scoreInputs(w.gw);
      gross.set(w.gw, sumPicks(resolveWeek(w, live, fixtures, players).picks, buildLivePointsMap(live)));
    })
  );

  const { live, fixtures } = await scoreInputs(week.gw);
  const details = resolveWeek(week, live, fixtures, players);
  const points = gross.get(week.gw) ?? 0;
  const netPoints = points - week.hit;
  const total = weeks.reduce((sum, w) => sum + (gross.get(w.gw) ?? 0) - w.hit, 0);
  const since = weeks[0].gw;

  return {
    ...toLineup(week, details, live, fixtures, bootstrap),
    since,
    points,
    netPoints,
    total,
    playersToStart: countPlayersToStart(details.picks, live, fixtures, players),
    beat: snapshot.managers.filter((m) => m.net_points < netPoints).length,
    managers: snapshot.managers.length,
    levelTable: buildLevelTable(snapshot, since, total),
  };
}

/** Everyone's points from gameweek `since` to the snapshot's. A manager who joined later simply has fewer. */
export function buildLevelTable(snapshot: Pick<LeagueSnapshot, "managers">, since: number, botTotal: number): BotTeamRow[] {
  return [
    { name: leagueConfig.botTeam.name, manager: leagueConfig.botTeam.manager, isBot: true, points: botTotal },
    ...snapshot.managers.map((m) => ({
      name: m.entry_name,
      manager: m.player_name,
      isBot: false,
      points: m.total_points - (m.history.find((g) => g.event === since - 1)?.total_points ?? 0),
    })),
  ].sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
}

/** `getBotTeam` for pages and messages that must work without it. */
export async function botTeamOrNull(snapshot: LeagueSnapshot): Promise<BotTeamView | null> {
  try {
    return await getBotTeam(snapshot);
  } catch (error) {
    console.error("Loading the bot's team failed:", error);
    return null;
  }
}

/** The gameweek whose team is picked but still secret, if any, and when it is shown. */
export async function hiddenBotTeam(now: Date = new Date()): Promise<{ gw: number; deadline: string } | null> {
  const bootstrap = await cachedKind("bootstrap", "bootstrap", () => client.bootstrap());
  const week = (await loadWeeks(bootstrap.events)).find((w) => deadlineOf(bootstrap.events, w.gw) > now.getTime());
  return week ? { gw: week.gw, deadline: formatEatDate(new Date(deadlineOf(bootstrap.events, week.gw))) } : null;
}

/** What the league table shows of the bot's team. */
export function toGuestStanding(view: BotTeamView | null): GuestStanding | null {
  if (!view) return null;
  const { teamName, managerName, gw, since, netPoints, total, chip, captain, playersToStart, beat, managers } = view;
  return { teamName, managerName, gw, since, netPoints, total, chip, captain, playersToStart, beat, managers };
}

// --- Messages ---

export function ordinal(n: number): string {
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th";
  return `${n}${suffix}`;
}

/** The bot's place among everyone since it joined; level points share a place. */
export function levelPlace(table: BotTeamRow[]): number {
  const own = table.find((r) => r.isBot)?.points ?? 0;
  return 1 + table.filter((r) => r.points > own).length;
}

/** The bot's week in one line of plain text, for the table and the recap. */
export function guestLine(view: BotTeamView): string {
  return `🤖 ${view.teamName} (guest): ${view.netPoints} pts, ahead of ${view.beat} of ${view.managers} managers`;
}

const LINES: Array<[string, (p: BotLineup["players"][number]) => boolean]> = [
  ["GK", (p) => p.position <= 11 && p.elementType === 1],
  ["DEF", (p) => p.position <= 11 && p.elementType === 2],
  ["MID", (p) => p.position <= 11 && p.elementType === 3],
  ["FWD", (p) => p.position <= 11 && p.elementType === 4],
  ["Bench", (p) => p.position > 11],
];

/** Chip, players, transfers and reason: what both messages about the team show. */
function lineupParts(view: BotLineup, withPoints: boolean): string[] {
  const e = escapeHtml;
  const player = (p: BotLineup["players"][number]) =>
    `${e(p.name)}${p.isCaptain ? " (C)" : p.isViceCaptain ? " (V)" : ""}${withPoints ? ` ${p.multiplier > 0 ? p.total : p.rawTotal}` : ""}`;
  const moves = [...view.transfers.map((t) => `${e(t.out)} → ${e(t.in)}`), ...(view.hit > 0 ? [`Hit: −${view.hit}`] : [])];
  return [
    ...(view.chip ? [`Chip: <b>${e(chipLabel(view.chip))}</b>`] : []),
    LINES.map(([label, belongs]) => `<b>${label}</b> ${view.players.filter((p) => belongs(p)).map(player).join(", ")}`).join("\n"),
    ...(view.transfers.length > 0 ? [moves.join("\n")] : []),
    ...(view.reason ? [e(view.reason)] : []),
  ];
}

/** The team with its points, as a Telegram message. */
export function formatBotTeam(view: BotTeamView): string {
  return [
    `🤖 <b>${escapeHtml(view.teamName)}</b> — GW${view.gw}: ${view.netPoints} pts${view.playersToStart > 0 ? ` (${view.playersToStart} still to play)` : ""}`,
    ...lineupParts(view, true),
    `Ahead of ${view.beat} of ${view.managers} managers this week. Since GW${view.since}: ${view.total} pts, ${ordinal(levelPlace(view.levelTable))} of ${view.levelTable.length}.`,
  ].join("\n\n");
}

/** Just the picks, for the reveal and until there are points. */
export function formatBotLineup(view: BotLineup): string {
  return [
    `🤖 <b>My team for GW${view.gw}</b> — ${escapeHtml(view.teamName)}`,
    ...lineupParts(view, false),
    ...(view.predicted !== null ? [`<i>Predicted: ${view.predicted} pts</i>`] : []),
  ].join("\n\n");
}

// --- The tick ---

export type BotTeamOutcome = "picked" | "revealed" | "not-due" | "failed";

/** Everything the bot's team needs from a tick: pick it before the deadline, show it after, and keep final scores. */
export async function tickBotTeam(events: BootstrapEvent[], now: Date, timeoutMs: number): Promise<BotTeamOutcome> {
  let weeks = await loadWeeks(events);
  if (weeks.length === 0) return "not-due";

  const next = events.find((e) => e.is_next);
  const untilDeadline = next ? Date.parse(next.deadline_time) - now.getTime() : -1;
  const waiting = next && weeks.find((w) => w.gw === next.id);
  if (next && untilDeadline > 0 && untilDeadline <= DECIDE_WINDOW_MS && (!waiting || waiting.early)) {
    const lock = `team-pick:${next.id}`;
    if (!(await claimOnce(lock, DECIDE_LOCK_TTL))) return "not-due";
    try {
      return (await decideBotTeam(now, timeoutMs)) ? "picked" : "not-due";
    } finally {
      await releaseClaim(lock);
    }
  }

  const passed = events.filter((e) => Date.parse(e.deadline_time) <= now.getTime());
  const latest = passed[passed.length - 1];
  if (!latest) return "not-due";
  const missed = carryOver(weeks, latest.id, now);
  if (missed.length > 0) weeks = await saveWeeks(events, missed);

  const toFinalise = weeks.filter((w) => w.finalPoints === undefined && events.find((e) => e.id === w.gw)?.data_checked);
  if (toFinalise.length > 0) {
    const players = new Map((await cachedKind("bootstrap", "bootstrap", () => client.bootstrap())).elements.map((p) => [p.id, p]));
    const done = await Promise.all(
      toFinalise.map(async (w) => {
        // Straight from FPL: a cached copy may predate its last corrections.
        const [live, fixtures] = await Promise.all([client.live(w.gw), client.fixtures(w.gw)]);
        return { ...w, finalPoints: sumPicks(resolveWeek(w, live, fixtures, players).picks, buildLivePointsMap(live)) };
      })
    );
    weeks = await saveWeeks(events, done);
  }

  const sinceDeadline = now.getTime() - Date.parse(latest.deadline_time);
  if (sinceDeadline > REVEAL_WINDOW_MS || !weeks.some((w) => w.gw === latest.id)) return "not-due";
  // FPL takes a while after the deadline to open the gameweek; the snapshot follows it.
  if (!latest.is_current) return "not-due";
  const claim = `team-reveal:${latest.id}`;
  if (!(await claimOnce(claim, REVEAL_CLAIM_TTL))) return "not-due";
  try {
    const view = await getBotTeam(await getLeagueSnapshot(latest.id), now);
    if (!view) throw new Error(`No team to show for GW${latest.id}`);
    await sendMessage(formatBotLineup(view));
    return "revealed";
  } catch (error) {
    await releaseClaim(claim);
    throw error;
  }
}
