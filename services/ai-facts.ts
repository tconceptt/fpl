/**
 * Fact sheets for the AI writer. Every number the bot's AI pieces may use is
 * worked out here, by code, before the model sees anything: gaps, averages,
 * bests and worsts included. The writer is told to use only these figures and
 * services/ai-writer.ts rejects text containing any other.
 *
 * Builders are pure; `load*` functions gather their inputs from the cache.
 * FPL ids are left out so they can't be mistaken for scores.
 */

import * as client from "@/lib/fpl/client";
import { cachedKind } from "@/lib/fpl/cache";
import { chipLabel, chipStatus, chipWindowsFromBootstrap, type ChipWindow } from "@/lib/chips";
import { leagueConfig, type SeasonRecord } from "@/config/league";
import { formatEatDate, monthOf } from "@/lib/time";
import { buildLivePointsMap, resolveProvisionalPicks } from "@/services/fpl-live";
import { buildH2HTable, type H2HTableRow } from "@/services/h2h";
import { buildCaptainFacts, loadCaptainWeeks } from "@/services/captains";
import { fetchPicks, getLeagueSnapshot, type LeagueSnapshot, type ManagerSnapshot } from "@/services/league";
import { leaders } from "@/services/midseason";
import { computeManagersOfTheMonth } from "@/services/prizes";
import type { RecapInput, RecapManager } from "@/services/recap";
import { applyProvisionalHistory, getSettlement } from "@/services/settled";
import { isLastGameweekOfMonth } from "@/services/tick";
import { getTransferFeed, groupTransfersByManager, netTransfers, summarizeTransfers, transferGain, type ManagerTransfers } from "@/services/transfers";
import type { BootstrapEvent, H2HMatch } from "@/lib/fpl/types";

const FORM_GAMEWEEKS = 5;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function average(values: number[]): number | null {
  return values.length === 0 ? null : round1(values.reduce((a, b) => a + b, 0) / values.length);
}

/** Everyone sharing the best value of `value`, alphabetically; `sign` -1 finds the worst. */
function extremes<T extends { name: string }>(rows: T[], value: (row: T) => number, sign: 1 | -1 = 1): T[] {
  if (rows.length === 0) return [];
  const best = Math.max(...rows.map((r) => value(r) * sign));
  return rows.filter((r) => value(r) * sign === best).sort((a, b) => a.name.localeCompare(b.name));
}

type HistoryRow = ManagerSnapshot["history"][number];

function net(row: HistoryRow): number {
  return row.points - (row.event_transfers_cost || 0);
}

function settledRows(history: HistoryRow[], settled: Set<number>): HistoryRow[] {
  return history.filter((h) => settled.has(h.event)).sort((a, b) => a.event - b.event);
}

// --- Finding a manager from what someone typed ---

function normalise(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Managers matching `query` by name or team name, using the strictest rule
 * that matches anyone: the full name, then a whole word, then the start of a
 * word, then any part. More than one result means the query was ambiguous.
 */
export function findManagers<T extends { player_name: string; entry_name: string }>(query: string, managers: T[]): T[] {
  const q = normalise(query);
  if (!q) return [];
  const rules: Array<(name: string) => boolean> = [
    (name) => name === q,
    (name) => ` ${name} `.includes(` ${q} `),
    // A single letter, or two inside a word, is a coincidence and not a name.
    (name) => q.length >= 2 && ` ${name}`.includes(` ${q}`),
    (name) => q.length >= 3 && name.includes(q),
  ];
  for (const rule of rules) {
    const hits = managers.filter((m) => rule(normalise(m.player_name)) || rule(normalise(m.entry_name)));
    if (hits.length > 0) return hits;
  }
  return [];
}

// --- Recap ---

export function buildRecapFacts(input: RecapInput) {
  const byRank = [...input.managers].sort((a, b) => a.rank - b.rank || a.playerName.localeCompare(b.playerName));
  const leaderTotal = byRank[0]?.totalPoints ?? 0;
  const named = byRank.map((m) => ({ ...m, name: m.playerName }));
  const captained = named.filter((m): m is RecapManager & { name: string; captainName: string; captainPoints: number } =>
    m.captainName !== null && m.captainPoints !== null
  );
  const captainLine = (m: (typeof captained)[number]) => ({
    manager: m.name,
    captain: m.captainName,
    playerPointsBeforeDoubling: m.captainPoints,
  });
  const benched = named.filter((m) => m.benchPoints > 0 && m.activeChip !== "bboost");
  const { best, worst } = summarizeTransfers(input.transfers.flatMap((t) => netTransfers(t.rows)));
  const chipOf = new Map(named.map((m) => [m.name, m.activeChip]));
  const transferLine = (row: NonNullable<typeof best>) => ({
    manager: row.managerName,
    // On these chips the whole squad changes at once, so "sold X for Y" is only one swap of many.
    madeOnChip: ["wildcard", "freehit"].includes(chipOf.get(row.managerName) ?? "") ? chipLabel(chipOf.get(row.managerName)!) : null,
    in: row.playerIn?.name ?? "?",
    inPoints: row.playerInPoints,
    out: row.playerOut?.name ?? "?",
    outPoints: row.playerOutPoints,
    gain: transferGain(row),
  });

  return {
    league: input.leagueName,
    gameweek: input.gw,
    winners: extremes(named, (m) => m.netPoints).map((m) => ({ manager: m.name, team: m.entryName, points: m.netPoints })),
    qitawrariOfTheWeek: extremes(named, (m) => m.netPoints, -1).map((m) => ({ manager: m.name, team: m.entryName, points: m.netPoints })),
    leagueAverage: average(named.map((m) => m.netPoints)),
    bestCaptains: extremes(captained, (m) => m.captainPoints).map(captainLine),
    worstCaptains: extremes(captained, (m) => m.captainPoints, -1).map(captainLine),
    mostPointsLeftOnBench: extremes(benched, (m) => m.benchPoints).map((m) => ({ manager: m.name, points: m.benchPoints })),
    bestTransfer: best && transferLine(best),
    worstTransfer: worst && transferLine(worst),
    transferHits: input.transfers
      .filter((t) => t.hitCost > 0)
      .map((t) => ({ manager: t.managerName, hitCost: t.hitCost, pointsGainedByTransfers: t.net, resultAfterHit: t.net - t.hitCost })),
    headToHead: input.matchups
      .filter((m) => !m.isBye)
      .map((m) => ({ home: m.home.playerName, homePoints: m.home.points, away: m.away.playerName, awayPoints: m.away.points })),
    table: byRank.map((m) => ({
      rank: m.rank,
      rankBefore: m.lastRank,
      manager: m.playerName,
      team: m.entryName,
      gameweekPoints: m.netPoints,
      seasonPoints: m.totalPoints,
      behindLeader: leaderTotal - m.totalPoints,
      captain: m.captainName,
      chip: m.activeChip ? chipLabel(m.activeChip) : null,
    })),
  };
}

export type RecapFacts = ReturnType<typeof buildRecapFacts>;

// --- Preview ---

export interface PreviewInput {
  leagueName: string;
  next: Pick<BootstrapEvent, "id" | "deadline_time">;
  events: BootstrapEvent[];
  settledGameweeks: Set<number>;
  currentGameweek: number;
  managers: ManagerSnapshot[];
  matches: H2HMatch[];
  h2hTable: H2HTableRow[];
  chipWindows: ChipWindow[];
}

export function buildPreviewFacts(input: PreviewInput) {
  const { managers, next, settledGameweeks } = input;
  const byRank = [...managers].sort((a, b) => a.rank - b.rank);
  const leaderTotal = byRank[0]?.total_points ?? 0;

  const form = new Map(
    managers.map((m) => [m.entry, average(settledRows(m.history, settledGameweeks).slice(-FORM_GAMEWEEKS).map(net))])
  );
  const formRows = managers
    .map((m) => ({ name: m.player_name, average: form.get(m.entry) ?? null }))
    .filter((r): r is { name: string; average: number } => r.average !== null)
    .sort((a, b) => b.average - a.average || a.name.localeCompare(b.name));

  const rankOf = new Map(managers.map((m) => [m.entry, m.rank]));
  const h2hOf = new Map(input.h2hTable.filter((r) => r.entry !== null).map((r) => [r.entry, r]));
  const side = (entry: number | null, name: string) => ({
    manager: entry === null ? "League average" : name,
    leagueRank: entry === null ? null : rankOf.get(entry) ?? null,
    formAverage: entry === null ? null : form.get(entry) ?? null,
    h2hRank: entry === null ? null : h2hOf.get(entry)?.rank ?? null,
    h2hPoints: entry === null ? null : h2hOf.get(entry)?.total ?? null,
  });

  const month = monthOf(new Date(next.deadline_time));
  const playedThisMonth = input.events.filter(
    (e) => settledGameweeks.has(e.id) && monthOf(new Date(e.deadline_time)).key === month.key
  );
  const race = computeManagersOfTheMonth(managers, playedThisMonth, settledGameweeks)[0];

  const prize = leagueConfig.midseasonPrize;
  const chipsExpiring = managers
    .map((m) => ({
      manager: m.player_name,
      chips: chipStatus(m.chips, input.chipWindows, input.currentGameweek)
        .filter((s) => s.status === "available" && s.window.stopEvent === next.id)
        .map((s) => s.window.label),
    }))
    .filter((r) => r.chips.length > 0)
    .sort((a, b) => a.manager.localeCompare(b.manager));

  return {
    league: input.leagueName,
    gameweek: next.id,
    deadline: `${formatEatDate(new Date(next.deadline_time))} EAT`,
    previousGameweekStillInPlay: !settledGameweeks.has(input.currentGameweek),
    headToHead: [...input.matches]
      .sort((a, b) => a.id - b.id)
      .map((m) => ({
        home: side(m.entry_1_entry, m.entry_1_player_name),
        away: side(m.entry_2_entry, m.entry_2_player_name),
      })),
    form: { gameweeksCounted: FORM_GAMEWEEKS, best: formRows.slice(0, 3), worst: formRows.slice(-3).reverse() },
    titleRace: byRank.slice(0, 5).map((m) => ({
      rank: m.rank,
      manager: m.player_name,
      seasonPoints: m.total_points,
      behindLeader: leaderTotal - m.total_points,
    })),
    bottom: byRank.slice(-3).map((m) => ({ rank: m.rank, manager: m.player_name, seasonPoints: m.total_points })),
    managerOfTheMonth: {
      month: month.label,
      decidedThisGameweek: isLastGameweekOfMonth(input.events, next.id),
      raceSoFar: (race?.standings ?? [])
        .filter((s) => s.wins > 0)
        .slice(0, 5)
        .map((s) => ({ manager: s.player_name, gameweekWins: s.wins, points: s.points })),
    },
    chipsExpiringAtThisDeadline: chipsExpiring,
    ...(prize && next.id <= prize.gameweek
      ? { midseasonPrize: { amountBirr: prize.amountBirr, wonByLeaderAfterGameweek: prize.gameweek, decidedThisGameweek: next.id === prize.gameweek } }
      : {}),
  };
}

export type PreviewFacts = ReturnType<typeof buildPreviewFacts>;

async function loadH2H(gw: number): Promise<{ matches: H2HMatch[]; table: H2HTableRow[] }> {
  const leagueId = process.env.FPL_H2H_LEAGUE_ID;
  if (!leagueId) return { matches: [], table: [] };
  try {
    const [matches, standings] = await Promise.all([
      cachedKind("h2h", `h2h-matches:${leagueId}:${gw}`, () => client.h2hMatches(leagueId, gw)),
      cachedKind("h2h", `h2h:${leagueId}`, () => client.h2hStandings(leagueId)),
    ]);
    return { matches, table: buildH2HTable(standings) };
  } catch (error) {
    console.error(`Failed to load H2H for GW${gw}:`, error);
    return { matches: [], table: [] };
  }
}

/** Facts for the next deadline, or null once the season is over. */
export async function loadPreviewFacts(): Promise<PreviewFacts | null> {
  const [bootstrap, settlement, snapshot] = await Promise.all([
    cachedKind("bootstrap", "bootstrap", () => client.bootstrap()),
    getSettlement(),
    getLeagueSnapshot(),
  ]);
  const next = bootstrap.events.find((e) => e.is_next);
  if (!next) return null;
  const h2h = await loadH2H(next.id);
  return buildPreviewFacts({
    leagueName: snapshot.leagueName,
    next,
    events: bootstrap.events,
    settledGameweeks: new Set(settlement.settledGameweeks),
    currentGameweek: snapshot.currentGameweek,
    managers: applyProvisionalHistory(snapshot),
    matches: h2h.matches,
    h2hTable: h2h.table,
    chipWindows: chipWindowsFromBootstrap(bootstrap.chips),
  });
}

// --- Who can still catch whom (/ask) ---

/** The mid-season prize: how much is left to play before it is decided, or who won it. */
export function midseasonPrizeFacts(managers: ManagerSnapshot[], settled: Set<number>, currentGameweek: number) {
  const prize = leagueConfig.midseasonPrize;
  if (!prize) return null;
  const { gameweek, amountBirr } = prize;
  const decided = settled.has(gameweek);
  return {
    amountBirr,
    goesTo: `the leader of the league table at the end of gameweek ${gameweek}`,
    decided,
    wonBy: decided
      ? leaders(managers.map((m) => ({ name: m.player_name, total: settledRows(m.history, settled).filter((h) => h.event <= gameweek).reduce((sum, h) => sum + net(h), 0) })))
      : null,
    fullGameweeksLeftBeforeItIsDecided: decided ? 0 : Math.max(0, gameweek - currentGameweek),
  };
}

export interface RaceInput {
  managers: ManagerSnapshot[];
  settledGameweeks: Set<number>;
  currentGameweek: number;
  lastGameweek: number;
  chipWindows: ChipWindow[];
}

/** Everything a "who can catch the leader" answer should weigh, not just the points gap. */
export function buildRaceFacts(input: RaceInput) {
  const { managers, settledGameweeks, currentGameweek, chipWindows } = input;
  const byRank = [...managers].sort((a, b) => a.rank - b.rank);
  const leaderTotal = byRank[0]?.total_points ?? 0;
  const inPlay = !settledGameweeks.has(currentGameweek);

  // Mid-gameweek the live gap flatters whoever's players kicked off first, so
  // allow each player still to come an eleventh of the manager's average.
  const seasonAverage = (m: ManagerSnapshot) => average(settledRows(m.history, settledGameweeks).map(net)) ?? 0;
  const projected = (m: ManagerSnapshot) => m.total_points + (inPlay ? (m.players_to_start * seasonAverage(m)) / 11 : 0);
  const projectedBest = Math.max(...managers.map(projected));

  // How far above the league's average that gameweek a manager scored when playing each chip.
  // Not the wildcard: what it is worth shows over the weeks after it.
  const gains = new Map<string, number[]>();
  for (const m of managers) {
    for (const chip of m.chips) {
      const row = m.history.find((h) => h.event === chip.event);
      if (!row || chip.name === "wildcard" || !settledGameweeks.has(chip.event)) continue;
      const others = managers
        .filter((o) => o.entry !== m.entry)
        .flatMap((o) => o.history.filter((h) => h.event === chip.event).map(net));
      if (others.length === 0) continue;
      const gain = net(row) - others.reduce((a, b) => a + b, 0) / others.length;
      gains.set(chipLabel(chip.name), [...(gains.get(chipLabel(chip.name)) ?? []), gain]);
    }
  }

  // The current gameweek's deadline has passed, so a chip closing with it can't be played any more.
  const open = chipWindows.filter((w) => w.startEvent <= currentGameweek + 1 && w.stopEvent > currentGameweek);
  const later = chipWindows.filter((w) => w.startEvent > currentGameweek + 1);

  return {
    currentGameweek,
    currentGameweekStillInPlay: inPlay,
    midseasonPrize: midseasonPrizeFacts(managers, settledGameweeks, currentGameweek),
    howPredictedGapsAreMade: "A guess, not a score: points so far, plus each player still to play scoring this manager's usual average per player.",
    gameweeksLeftAfterThisOne: input.lastGameweek - currentGameweek,
    managers: byRank.map((m) => {
      const rows = settledRows(m.history, settledGameweeks).map(net);
      const left = chipStatus(m.chips, open, currentGameweek).filter((s) => s.status === "available");
      return {
        seasonRank: m.rank,
        manager: m.player_name,
        seasonPoints: m.total_points,
        behindLeaderRightNow: leaderTotal - m.total_points,
        // Named so the model can't mistake it for a score.
        predictedGapOnceThisGameweekEnds: inPlay ? Math.round(projectedBest - projected(m)) : null,
        currentGameweekPoints: m.net_points,
        playersStillToPlayThisGameweek: m.players_to_start,
        averageLast5Gameweeks: average(rows.slice(-FORM_GAMEWEEKS)),
        averageThisSeason: average(rows),
        chipsLeft: left.map((s) => ({
          chip: s.window.label,
          playableInGameweeks: `${Math.max(s.window.startEvent, currentGameweek + 1)} to ${s.window.stopEvent}`,
        })),
        // One chip a gameweek: four chips with one gameweek to go are worth one.
        howManyOfThoseCanBePlayedInTime: Math.min(
          left.length,
          left.length === 0 ? 0 : Math.max(...left.map((s) => s.window.stopEvent)) - currentGameweek
        ),
      };
    }),
    everyoneAlsoGetsNewChipsFromGameweek: later.length > 0 ? Math.min(...later.map((w) => w.startEvent)) : null,
    averagePointsAboveLeagueWhenChipPlayed: [...gains.entries()]
      .map(([chip, values]) => ({ chip, timesPlayed: values.length, points: average(values) }))
      .sort((a, b) => a.chip.localeCompare(b.chip)),
  };
}

export async function loadRaceFacts(snapshot: LeagueSnapshot) {
  const [bootstrap, settlement] = await Promise.all([
    cachedKind("bootstrap", "bootstrap", () => client.bootstrap()),
    getSettlement(),
  ]);
  return buildRaceFacts({
    managers: applyProvisionalHistory(snapshot),
    settledGameweeks: new Set(settlement.settledGameweeks),
    currentGameweek: snapshot.currentGameweek,
    lastGameweek: Math.max(...bootstrap.events.map((e) => e.id)),
    chipWindows: chipWindowsFromBootstrap(bootstrap.chips),
  });
}

// --- One manager's season (the roast, and /ask) ---

export interface CaptainPick {
  gameweek: number;
  captain: string;
  playerPointsBeforeDoubling: number;
}

export interface SeasonInput {
  manager: ManagerSnapshot;
  managers: ManagerSnapshot[];
  settledGameweeks: number[];
  currentGameweek: number;
  captains: CaptainPick[];
  transfers: Array<{ gameweek: number; group: ManagerTransfers }>;
  h2h: H2HTableRow | undefined;
  chipWindows: ChipWindow[];
  records: SeasonRecord[];
}

/** Left out when empty: the records have gaps, so no entry doesn't mean it never happened. */
function pastTitles(key: string, records: SeasonRecord[]): Record<string, string[]> {
  return records.length > 0 ? { [key]: records.map((r) => r.season) } : {};
}

/** Full names of managers whose first name alone would be ambiguous. */
function sharedFirstNames(managers: ManagerSnapshot[]): string[] {
  const first = (m: ManagerSnapshot) => normalise(m.player_name).split(/\s+/)[0];
  return managers.filter((m) => managers.some((o) => o.entry !== m.entry && first(o) === first(m))).map((m) => m.player_name);
}

export function buildSeasonFacts(input: SeasonInput) {
  const { manager, managers } = input;
  const settled = new Set(input.settledGameweeks);
  const rows = settledRows(manager.history, settled);
  const weeks = rows.map((r) => ({ name: "", gameweek: r.event, points: net(r), bench: r.points_on_bench || 0 }));
  const byRank = [...managers].sort((a, b) => a.rank - b.rank);
  const index = byRank.findIndex((m) => m.entry === manager.entry);
  const above = byRank[index - 1];
  const below = byRank[index + 1];

  const won: number[] = [];
  const last: number[] = [];
  const positions = new Map<number, number>();
  for (const gw of input.settledGameweeks) {
    const scores = managers.flatMap((m) => {
      const row = m.history.find((h) => h.event === gw);
      return row ? [{ entry: m.entry, points: net(row) }] : [];
    });
    const mine = scores.find((s) => s.entry === manager.entry)?.points;
    if (mine === undefined) continue;
    const all = scores.map((s) => s.points);
    positions.set(gw, 1 + all.filter((p) => p > mine).length);
    if (mine === Math.max(...all)) won.push(gw);
    else if (mine === Math.min(...all)) last.push(gw);
  }

  const status = chipStatus(manager.chips, input.chipWindows, input.currentGameweek);
  const is = (name: string | undefined) => name !== undefined && normalise(name) === normalise(manager.player_name);
  const week = (w: (typeof weeks)[number] | undefined) => w && { gameweek: w.gameweek, points: w.points };

  return {
    manager: manager.player_name,
    team: manager.entry_name,
    seasonRank: manager.rank,
    managersInLeague: managers.length,
    sharedFirstNames: sharedFirstNames(managers),
    seasonPoints: manager.total_points,
    behindLeader: (byRank[0]?.total_points ?? 0) - manager.total_points,
    managerAbove: above ? { manager: above.player_name, pointsAhead: above.total_points - manager.total_points } : null,
    managerBelow: below ? { manager: below.player_name, pointsBehind: manager.total_points - below.total_points } : null,
    averagePerGameweek: average(weeks.map((w) => w.points)),
    leagueAveragePerGameweek: average(managers.flatMap((m) => settledRows(m.history, settled).map(net))),
    gameweekScores: weeks.map(({ gameweek, points }) => ({ gameweek, points, positionThatGameweek: positions.get(gameweek) ?? null })),
    bestGameweek: week(extremes(weeks, (w) => w.points)[0]),
    worstGameweek: week(extremes(weeks, (w) => w.points, -1)[0]),
    gameweeksWithTopScore: { count: won.length, gameweeks: won },
    gameweeksWithLowestScore: { count: last.length, gameweeks: last },
    transferHits: {
      gameweeksWithHit: rows.filter((r) => r.event_transfers_cost > 0).length,
      totalPointsSpent: rows.reduce((sum, r) => sum + (r.event_transfers_cost || 0), 0),
    },
    pointsLeftOnBench: {
      season: weeks.reduce((sum, w) => sum + w.bench, 0),
      worst: extremes(weeks, (w) => w.bench).map((w) => ({ gameweek: w.gameweek, points: w.bench }))[0] ?? null,
    },
    captainsInLatestGameweeksOnly: input.captains,
    transfersInLatestGameweeksOnly: input.transfers.map(({ gameweek, group }) => ({
      gameweek,
      chip: group.activeChip ? chipLabel(group.activeChip) : null,
      hitCost: group.hitCost,
      pointsGained: group.net,
      moves: netTransfers(group.rows).map((r) => ({
        out: r.playerOut?.name ?? "?",
        outPoints: r.playerOutPoints,
        in: r.playerIn?.name ?? "?",
        inPoints: r.playerInPoints,
      })),
    })),
    headToHead: input.h2h
      ? { rank: input.h2h.rank, won: input.h2h.won, drawn: input.h2h.drawn, lost: input.h2h.lost, points: input.h2h.total }
      : null,
    chipsPlayed: manager.chips.map((c) => ({ chip: chipLabel(c.name), gameweek: c.event })),
    chipsWasted: status.filter((s) => s.status === "expired").map((s) => s.window.label),
    ...pastTitles("pastSeasonsAsChampion", input.records.filter((r) => is(r.champion))),
    ...pastTitles("pastSeasonsAsQitawrari", input.records.filter((r) => is(r.qitawrari))),
  };
}

export type SeasonFacts = ReturnType<typeof buildSeasonFacts>;

const RECENT_CAPTAINS = 5;
const RECENT_TRANSFERS = 3;

export async function loadSeasonFacts(snapshot: LeagueSnapshot, entry: number): Promise<SeasonFacts> {
  const managers = applyProvisionalHistory(snapshot);
  const manager = managers.find((m) => m.entry === entry);
  if (!manager) throw new Error(`Entry ${entry} is not in the league`);

  const [bootstrap, settlement, h2h] = await Promise.all([
    cachedKind("bootstrap", "bootstrap", () => client.bootstrap()),
    getSettlement(),
    loadH2H(snapshot.currentGameweek),
  ]);
  const settled = settlement.settledGameweeks;
  const playersMap = new Map(bootstrap.elements.map((p) => [p.id, p]));

  const captains = await Promise.all(
    settled.slice(-RECENT_CAPTAINS).map(async (gw): Promise<CaptainPick | null> => {
      const [picks, live, fixtures] = await Promise.all([
        fetchPicks([entry], gw),
        cachedKind("live", `live:${gw}`, () => client.live(gw)),
        cachedKind("fixtures", `fixtures:${gw}`, () => client.fixtures(gw)),
      ]);
      const details = picks.get(entry);
      if (!details) return null;
      const resolved = resolveProvisionalPicks(details, live, fixtures, playersMap);
      const captain = resolved.find((p) => p.multiplier >= 2) ?? resolved.find((p) => p.is_captain);
      if (!captain) return null;
      return {
        gameweek: gw,
        captain: playersMap.get(captain.element)?.web_name ?? "?",
        playerPointsBeforeDoubling: buildLivePointsMap(live).get(captain.element) ?? 0,
      };
    })
  );

  const transfers = await Promise.all(
    settled.slice(-RECENT_TRANSFERS).map(async (gw) => ({
      gameweek: gw,
      group: groupTransfersByManager((await getTransferFeed(gw, entry)).rows)[0] as ManagerTransfers | undefined,
    }))
  );

  return buildSeasonFacts({
    manager,
    managers,
    settledGameweeks: settled,
    currentGameweek: snapshot.currentGameweek,
    captains: captains.filter((c): c is CaptainPick => c !== null),
    transfers: transfers.filter((t): t is { gameweek: number; group: ManagerTransfers } => t.group !== undefined),
    h2h: h2h.table.find((r) => r.entry === entry),
    chipWindows: chipWindowsFromBootstrap(bootstrap.chips),
    records: leagueConfig.records,
  });
}

/** For `/roast`: the season facts, plus every captain so far instead of only the latest few. */
export async function loadRoastFacts(snapshot: LeagueSnapshot, entry: number) {
  const [season, weeks] = await Promise.all([loadSeasonFacts(snapshot, entry), loadCaptainWeeks(snapshot)]);
  const captains = buildCaptainFacts(snapshot.managers, weeks, entry);
  return {
    ...season,
    captainsThisSeason: {
      note: captains.note,
      managersCompared: captains.managers.length,
      ...captains.managers.find((row) => "everyGameweek" in row),
    },
  };
}

export type RoastFacts = Awaited<ReturnType<typeof loadRoastFacts>>;
