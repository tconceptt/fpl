/**
 * Facts for advice about gameweeks to come: Premier League fixtures, who is
 * predicted to score, who is a differential in this league, and what a
 * manager could do with their squad. The figures are worked out here;
 * `/ask` only weighs them.
 *
 * Predictions reach one gameweek ahead (services/predictions.ts). Beyond that
 * there are only fixtures, so later weeks are described and never scored.
 */

import * as client from "@/lib/fpl/client";
import { cached, cachedKind } from "@/lib/fpl/cache";
import type { BootstrapData, BootstrapPlayer, BootstrapTeam, PlayerSeasonStats, SeasonFixture, TeamHistory } from "@/lib/fpl/types";
import { formatEatDate } from "@/lib/time";
import { fetchPicks, type LeagueSnapshot } from "@/services/league";
import { loadPredictionSources, predictPoints, type Prediction, type PredictionSources } from "@/services/predictions";

const POSITIONS = ["", "goalkeeper", "defender", "midfielder", "forward"] as const;
export type Position = "goalkeeper" | "defender" | "midfielder" | "forward";
/** How many gameweeks of fixtures to show beside a player. */
const FIXTURES_AHEAD = 4;
/** A differential: owned by at most this many managers here, and not one of the few most of FPL owns. */
export const DIFFERENTIAL_MAX_OWNERS = 2;
export const DIFFERENTIAL_MAX_OWNERSHIP = 25;
const MAX_FREE_TRANSFERS = 5;
const MAX_PER_CLUB = 3;
const SEASON_FIXTURES_TTL = 10 * 60;

const round1 = (n: number) => Math.round(n * 10) / 10;
const average = (values: number[]) => (values.length > 0 ? round1(values.reduce((a, b) => a + b, 0) / values.length) : null);

// --- Fixtures ---

export interface ClubRun {
  club: string;
  shortName: string;
  matches: Array<{ gameweek: number; opponent: string; home: boolean; difficulty: number; kickoff: string | null }>;
  blankGameweeks: number[];
  doubleGameweeks: number[];
  averageDifficulty: number | null;
  /** What the opponents let in and score per match this season: high conceding suits attackers, low scoring suits defenders. */
  opponentsConcedePerMatch: number | null;
  opponentsScorePerMatch: number | null;
}

export function buildClubRuns(teams: BootstrapTeam[], fixtures: SeasonFixture[], from: number, count: number): Map<number, ClubRun> {
  const goals = new Map(teams.map((t) => [t.id, { played: 0, scored: 0, conceded: 0 }]));
  for (const f of fixtures) {
    if (!f.finished || f.team_h_score === null || f.team_a_score === null) continue;
    for (const [team, scored, conceded] of [[f.team_h, f.team_h_score, f.team_a_score], [f.team_a, f.team_a_score, f.team_h_score]]) {
      const g = goals.get(team);
      if (g) goals.set(team, { played: g.played + 1, scored: g.scored + scored, conceded: g.conceded + conceded });
    }
  }
  const perMatch = (team: number, what: "scored" | "conceded") => {
    const g = goals.get(team);
    return g && g.played > 0 ? g[what] / g.played : null;
  };
  const byId = new Map(teams.map((t) => [t.id, t]));
  const gameweeks = Array.from({ length: count }, (_, i) => from + i).filter((gw) => gw <= 38);

  return new Map(
    teams.map((team) => {
      const mine = fixtures
        .filter((f) => f.event !== null && gameweeks.includes(f.event) && (f.team_h === team.id || f.team_a === team.id))
        .sort((a, b) => a.event! - b.event! || (a.kickoff_time ?? "").localeCompare(b.kickoff_time ?? ""));
      const opponents = mine.map((f) => (f.team_h === team.id ? f.team_a : f.team_h));
      const times = (gw: number) => mine.filter((f) => f.event === gw).length;
      const known = (what: "scored" | "conceded") => opponents.map((o) => perMatch(o, what)).filter((v): v is number => v !== null);
      const run: ClubRun = {
        club: team.name,
        shortName: team.short_name,
        matches: mine.map((f, i) => ({
          gameweek: f.event!,
          opponent: byId.get(opponents[i])?.name ?? "?",
          home: f.team_h === team.id,
          difficulty: f.team_h === team.id ? f.team_h_difficulty : f.team_a_difficulty,
          kickoff: f.kickoff_time ? formatEatDate(new Date(f.kickoff_time)) : null,
        })),
        blankGameweeks: gameweeks.filter((gw) => times(gw) === 0),
        doubleGameweeks: gameweeks.filter((gw) => times(gw) > 1),
        averageDifficulty: average(mine.map((f) => (f.team_h === team.id ? f.team_h_difficulty : f.team_a_difficulty))),
        opponentsConcedePerMatch: average(known("conceded")),
        opponentsScorePerMatch: average(known("scored")),
      };
      return [team.id, run];
    })
  );
}

/** "GW19 Everton (away, difficulty 2)" */
function matchLine(m: ClubRun["matches"][number]): string {
  return `GW${m.gameweek} ${m.opponent} (${m.home ? "home" : "away"}, difficulty ${m.difficulty})`;
}

// --- Players ---

export interface Outlook {
  id: number;
  team: number;
  name: string;
  club: string;
  position: Position;
  price: number;
  /** Null when there is nothing to worry about. */
  availability: string | null;
  predicted: Prediction | null;
  fixtures: string[];
  averageDifficulty: number | null;
  ownedByPercent: number;
  /** Managers in this league who have him in their fifteen. */
  leagueOwners: string[];
  differential: boolean;
  form: number;
  pointsPerMatch: number;
  seasonPoints: number;
  minutes: number;
  expectedGoalInvolvementsPer90: number;
  defensiveContributionsPer90: number;
  setPieces: string[];
}

export interface OutlookInput {
  bootstrap: Pick<BootstrapData, "elements" | "teams">;
  stats: PlayerSeasonStats[];
  fixtures: SeasonFixture[];
  sources: PredictionSources;
  nextGameweek: number;
  /** Player id to the managers here who own him. */
  owners: Map<number, string[]>;
}

function ruledOut(p: BootstrapPlayer, chance: number | null): boolean {
  return ["u", "n"].includes(p.status) || (["i", "s"].includes(p.status) && (chance ?? 0) === 0);
}

export function buildOutlooks(input: OutlookInput): Outlook[] {
  const stats = new Map(input.stats.map((s) => [s.id, s]));
  const runs = buildClubRuns(input.bootstrap.teams, input.fixtures, input.nextGameweek, FIXTURES_AHEAD);
  return input.bootstrap.elements.flatMap((p): Outlook[] => {
    const s = stats.get(p.id);
    const run = runs.get(p.team);
    const position = POSITIONS[p.element_type];
    if (!s || !run || !position) return [];
    const out = ruledOut(p, s.chance_of_playing_next_round);
    const blank = run.blankGameweeks.includes(input.nextGameweek);
    const leagueOwners = input.owners.get(p.id) ?? [];
    const ownedByPercent = Number.parseFloat(p.selected_by_percent) || 0;
    return [
      {
        id: p.id,
        team: p.team,
        name: p.web_name,
        club: run.club,
        position,
        price: p.now_cost / 10,
        availability: p.status === "a" && !p.news ? null : p.news || "not available",
        predicted: predictPoints(p.id, input.sources, { ruledOut: out || blank, newsAdded: p.news ? s.news_added : null }),
        fixtures: run.matches.map(matchLine),
        averageDifficulty: run.averageDifficulty,
        ownedByPercent,
        leagueOwners,
        differential: leagueOwners.length <= DIFFERENTIAL_MAX_OWNERS && ownedByPercent < DIFFERENTIAL_MAX_OWNERSHIP,
        form: Number.parseFloat(s.form) || 0,
        pointsPerMatch: Number.parseFloat(s.points_per_game) || 0,
        seasonPoints: s.total_points,
        minutes: s.minutes,
        expectedGoalInvolvementsPer90: s.expected_goal_involvements_per_90,
        defensiveContributionsPer90: s.defensive_contribution_per_90,
        setPieces: [
          ...(s.penalties_order === 1 ? ["penalties"] : []),
          ...(s.corners_and_indirect_freekicks_order === 1 ? ["corners"] : []),
          ...(s.direct_freekicks_order === 1 ? ["free kicks"] : []),
        ],
      },
    ];
  });
}

const points = (o: Outlook) => o.predicted?.points ?? 0;
const byPrediction = (a: Outlook, b: Outlook) => points(b) - points(a) || b.form - a.form || a.name.localeCompare(b.name);

/** The parts of an outlook worth showing the model. */
export function describe(o: Outlook) {
  const { predicted } = o;
  return {
    player: o.name,
    club: o.club,
    position: o.position,
    price: o.price,
    ...(o.availability ? { availability: o.availability } : {}),
    predictedPoints: predicted?.points ?? null,
    ...(predicted ? { predictionBySource: { onside: predicted.onside, fplCat: predicted.fplCat } } : {}),
    ...(predicted?.startChance != null ? { startChance: `${Math.round(predicted.startChance * 100)}%` } : {}),
    ...(predicted?.haulChance != null ? { chanceOf10OrMore: `${Math.round(predicted.haulChance * 100)}%` } : {}),
    nextFixtures: o.fixtures,
    ownedByPercentOfFpl: o.ownedByPercent,
    ownedInThisLeagueBy: o.leagueOwners,
    differential: o.differential,
    form: o.form,
    pointsPerMatch: o.pointsPerMatch,
    expectedGoalInvolvementsPer90: o.expectedGoalInvolvementsPer90,
    ...(o.position !== "goalkeeper" ? { defensiveContributionsPer90: o.defensiveContributionsPer90 } : {}),
    ...(o.setPieces.length > 0 ? { firstChoiceFor: o.setPieces } : {}),
  };
}

/** A player already in the squad: enough to judge whether he stays. */
function brief(o: Outlook) {
  return {
    player: o.name,
    club: o.club,
    position: o.position,
    price: o.price,
    ...(o.availability ? { availability: o.availability } : {}),
    predictedPoints: o.predicted?.points ?? null,
    nextFixtures: o.fixtures,
    form: o.form,
    differential: o.differential,
  };
}

export interface PlayerFilter {
  position?: Position;
  maxPrice?: number;
  team?: number;
  differentialsOnly?: boolean;
  sortBy?: "predicted" | "form" | "fixtures";
  limit: number;
}

export function pickPlayers(outlooks: Outlook[], filter: PlayerFilter): Outlook[] {
  const found = outlooks.filter(
    (o) =>
      points(o) > 0 &&
      (!filter.position || o.position === filter.position) &&
      (filter.maxPrice === undefined || o.price <= filter.maxPrice) &&
      (filter.team === undefined || o.team === filter.team) &&
      (!filter.differentialsOnly || o.differential)
  );
  if (filter.sortBy === "form") found.sort((a, b) => b.form - a.form || byPrediction(a, b));
  else if (filter.sortBy === "fixtures") {
    // An easy run is no use from someone who isn't expected to do anything with it.
    const useful = found.sort(byPrediction).slice(0, 60);
    return useful.sort((a, b) => (a.averageDifficulty ?? 9) - (b.averageDifficulty ?? 9) || byPrediction(a, b)).slice(0, filter.limit);
  } else found.sort(byPrediction);
  return found.slice(0, filter.limit);
}

// --- One manager's squad ---

/**
 * Free transfers for the next deadline. One arrives each gameweek up to five
 * saved, and a Wildcard or Free Hit leaves the saved ones as they were. This
 * explains every hit taken in this league over the first 18 gameweeks.
 */
export function freeTransfers(history: Pick<TeamHistory["current"][number], "event" | "event_transfers">[], chips: TeamHistory["chips"]): number {
  let free = 1;
  for (const [i, gw] of [...history].sort((a, b) => a.event - b.event).entries()) {
    if (i === 0) continue;
    if (chips.some((c) => c.event === gw.event && (c.name === "wildcard" || c.name === "freehit"))) continue;
    free = Math.min(MAX_FREE_TRANSFERS, Math.max(0, free - gw.event_transfers) + 1);
  }
  return free;
}

export interface Swap {
  out: Outlook;
  in: Outlook;
  gain: number;
}

/** Affordable like-for-like swaps, best first: at most two per player going out. */
export function swapIdeas(squad: Outlook[], all: Outlook[], bank: number, accept: (o: Outlook) => boolean, limit: number): Swap[] {
  const owned = new Set(squad.map((o) => o.id));
  const swaps = squad.flatMap((out) => {
    const clubCount = (team: number) => squad.filter((o) => o.team === team && o.id !== out.id).length;
    return all
      .filter((o) => !owned.has(o.id) && o.position === out.position && accept(o) && o.price <= out.price + bank + 1e-9 && clubCount(o.team) < MAX_PER_CLUB)
      .map((o) => ({ out, in: o, gain: round1(points(o) - points(out)) }))
      .filter((s) => s.gain > 0)
      .sort((a, b) => b.gain - a.gain || byPrediction(a.in, b.in))
      .slice(0, 2);
  });
  return swaps.sort((a, b) => b.gain - a.gain || byPrediction(a.in, b.in)).slice(0, limit);
}

/** The best legal eleven by prediction, to show who should start. */
export function bestEleven(squad: Outlook[]): Outlook[] {
  const sorted = [...squad].sort(byPrediction);
  const of = (position: Position) => sorted.filter((o) => o.position === position);
  const eleven = [...of("goalkeeper").slice(0, 1), ...of("defender").slice(0, 3), ...of("midfielder").slice(0, 2), ...of("forward").slice(0, 1)];
  for (const o of sorted) {
    if (eleven.length === 11) break;
    if (o.position !== "goalkeeper" && !eleven.includes(o)) eleven.push(o);
  }
  return eleven;
}

export function buildTeamAdvice(squad: Outlook[], all: Outlook[], bank: number) {
  const eleven = bestEleven(squad);
  const swap = (s: Swap) => ({ out: s.out.name, in: describe(s.in), predictedGainNextGameweek: s.gain });
  return {
    injuredOrDoubtful: squad.filter((o) => o.availability).map((o) => ({ player: o.name, news: o.availability })),
    predictedPointsOfBestEleven: round1(eleven.reduce((total, o) => total + points(o), 0)),
    startingEleven: eleven.map(brief),
    bench: squad.filter((o) => !eleven.includes(o)).map(brief),
    captainOptions: [...eleven].sort(byPrediction).slice(0, 4).map((o) => ({ player: o.name, predictedPoints: points(o), ownedInThisLeagueBy: o.leagueOwners.length })),
    transferIdeas: swapIdeas(squad, all, bank, () => true, 6).map(swap),
    differentialIdeas: swapIdeas(squad, all, bank, (o) => o.differential, 5).map(swap),
  };
}

// --- Loading ---

export interface Outlooks {
  gameweek: number;
  deadline: string;
  teams: BootstrapTeam[];
  players: Outlook[];
  /** Manager entry to the player ids they carry into the next gameweek. */
  squads: Map<number, { players: number[]; bank: number }>;
  sourcesAvailable: string[];
}

export function loadSeasonFixtures(): Promise<SeasonFixture[]> {
  return cached("fixtures:season:v2", SEASON_FIXTURES_TTL, () => client.allFixtures());
}

/** Everyone's fifteen as they stand for the next deadline: a Free Hit team goes back to the one before it. */
async function loadSquads(current: LeagueSnapshot): Promise<Outlooks["squads"]> {
  const gw = current.currentGameweek;
  const entries = current.managers.map((m) => m.entry);
  const latest = await fetchPicks(entries, gw);
  const onFreeHit = entries.filter((e) => latest.get(e)?.active_chip === "freehit" && gw > 1);
  const before = onFreeHit.length > 0 ? await fetchPicks(onFreeHit, gw - 1) : new Map<number, never>();
  return new Map(
    entries.flatMap((entry) => {
      const details = before.get(entry) ?? latest.get(entry);
      return details ? [[entry, { players: details.picks.map((p) => p.element), bank: (details.entry_history.bank ?? 0) / 10 }] as const] : [];
    })
  );
}

/** Null once the season is over. */
export async function loadOutlooks(current: LeagueSnapshot): Promise<Outlooks | null> {
  const bootstrap = await cachedKind("bootstrap", "bootstrap", () => client.bootstrap());
  const next = bootstrap.events.find((e) => e.is_next);
  if (!next) return null;
  const [stats, fixtures, sources, squads] = await Promise.all([
    cachedKind("bootstrap", "player-stats", () => client.playerStats()),
    loadSeasonFixtures(),
    loadPredictionSources(next.id),
    loadSquads(current),
  ]);
  const owners = new Map<number, string[]>();
  for (const m of current.managers) {
    for (const id of squads.get(m.entry)?.players ?? []) owners.set(id, [...(owners.get(id) ?? []), m.player_name]);
  }
  return {
    gameweek: next.id,
    deadline: formatEatDate(new Date(next.deadline_time)),
    teams: bootstrap.teams,
    players: buildOutlooks({ bootstrap, stats, fixtures, sources, nextGameweek: next.id, owners }),
    squads,
    sourcesAvailable: [
      ...(sources.onside && Object.keys(sources.onside.points).length > 0 ? ["Onside"] : []),
      ...(sources.fplCat && Object.keys(sources.fplCat).length > 0 ? ["FPL Cat"] : []),
    ],
  };
}
