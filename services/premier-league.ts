/**
 * The real Premier League: its table and its matches, with who scored and
 * who assisted. Both are worked out from FPL's match list, because the
 * positions FPL gives for clubs wait until a round is over and these have to
 * move with a match being played.
 */

import * as client from "@/lib/fpl/client";
import { cached } from "@/lib/fpl/cache";
import type { BootstrapTeam, Match } from "@/lib/fpl/types";
import { formatEatDate } from "@/lib/time";

/** As fresh as the live points. It is only fetched when somebody asks. */
const MATCHES_TTL = 60;
const FORM_LENGTH = 5;

type Club = Pick<BootstrapTeam, "id" | "name">;
type Names = Map<number, string>;

export function loadMatches(): Promise<Match[]> {
  return cached("matches:season:v1", MATCHES_TTL, () => client.matches());
}

const hasScore = (m: Match) => m.started && m.team_h_score !== null && m.team_a_score !== null;
const isOver = (m: Match) => m.finished || m.finished_provisional;
const byKickoff = (a: Match, b: Match) => (a.kickoff_time ?? "9").localeCompare(b.kickoff_time ?? "9") || a.id - b.id;

export interface TableRow {
  position: number;
  club: string;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  goalDifference: number;
  points: number;
  /** Latest first, such as "WWDLW". */
  form: string;
  /** Set while the club is on the pitch: its match counts here as it stands. */
  playingNow?: string;
}

/** The table as it stands, matches being played included. Clubs level on points, difference and goals share a place. */
export function buildTable(clubs: Club[], matches: Match[]): TableRow[] {
  const nameOf = new Map(clubs.map((c) => [c.id, c.name]));
  const counted = matches.filter(hasScore).sort(byKickoff);
  const rows = clubs.map((club) => {
    const row: TableRow = { position: 0, club: club.name, played: 0, won: 0, drawn: 0, lost: 0, goalsFor: 0, goalsAgainst: 0, goalDifference: 0, points: 0, form: "" };
    for (const m of counted) {
      if (m.team_h !== club.id && m.team_a !== club.id) continue;
      const home = m.team_h === club.id;
      const scored = (home ? m.team_h_score : m.team_a_score)!;
      const conceded = (home ? m.team_a_score : m.team_h_score)!;
      row.played++;
      row.goalsFor += scored;
      row.goalsAgainst += conceded;
      if (scored > conceded) row.won++;
      else if (scored === conceded) row.drawn++;
      else row.lost++;
      if (isOver(m)) row.form = (scored > conceded ? "W" : scored === conceded ? "D" : "L") + row.form;
      else row.playingNow = `${scored}-${conceded} against ${nameOf.get(home ? m.team_a : m.team_h)}, minute ${m.minutes}`;
    }
    row.goalDifference = row.goalsFor - row.goalsAgainst;
    row.points = row.won * 3 + row.drawn;
    row.form = row.form.slice(0, FORM_LENGTH);
    return row;
  });
  const order = (a: TableRow, b: TableRow) => b.points - a.points || b.goalDifference - a.goalDifference || b.goalsFor - a.goalsFor;
  rows.sort((a, b) => order(a, b) || a.club.localeCompare(b.club));
  return rows.map((row) => ({ ...row, position: 1 + rows.findIndex((other) => order(row, other) === 0) }));
}

function side(m: Match, home: boolean, clubs: Map<number, string>, players: Names) {
  const [own, other] = home ? (["h", "a"] as const) : (["a", "h"] as const);
  const list = (identifier: string, from: "h" | "a", note = "") =>
    (m.stats.find((s) => s.identifier === identifier)?.[from] ?? []).map(
      ({ element, value }) => `${players.get(element) ?? "unknown player"}${value > 1 ? ` x${value}` : ""}${note}`
    );
  const redCards = list("red_cards", own);
  const penaltiesMissed = list("penalties_missed", own);
  return {
    club: clubs.get(home ? m.team_h : m.team_a) ?? "unknown club",
    goals: home ? m.team_h_score : m.team_a_score,
    // FPL lists an own goal under the club of whoever put it in.
    scorers: [...list("goals_scored", own), ...list("own_goals", other, " (own goal)")],
    assists: list("assists", own),
    ...(redCards.length > 0 ? { redCards } : {}),
    ...(penaltiesMissed.length > 0 ? { penaltiesMissed } : {}),
  };
}

/** One match as the bot reads it. */
export function describeMatch(m: Match, clubs: Map<number, string>, players: Names) {
  const base = { gameweek: m.event, kickoff: m.kickoff_time ? formatEatDate(new Date(m.kickoff_time)) : null };
  if (!hasScore(m)) {
    return { ...base, status: m.kickoff_time ? "not started" : "postponed, no date yet", home: clubs.get(m.team_h), away: clubs.get(m.team_a) };
  }
  return {
    ...base,
    status: isOver(m) ? "full time" : `being played, minute ${m.minutes}`,
    home: side(m, true, clubs, players),
    away: side(m, false, clubs, players),
  };
}

export interface MatchFilter {
  club?: number;
  opponent?: number;
  gameweek?: number;
  /** With a club and no gameweek: how many of its latest matches. */
  last: number;
}

/** A gameweek's matches, every meeting of two clubs, or one club's latest matches, in order of kick-off. */
export function pickMatches(matches: Match[], filter: MatchFilter, currentGameweek: number): Match[] {
  const plays = (m: Match, club: number | undefined) => club === undefined || m.team_h === club || m.team_a === club;
  const fits = matches.filter((m) => plays(m, filter.club) && plays(m, filter.opponent)).sort(byKickoff);
  if (filter.gameweek !== undefined) return fits.filter((m) => m.event === filter.gameweek);
  if (filter.club === undefined && filter.opponent === undefined) return fits.filter((m) => m.event === currentGameweek);
  if (filter.club !== undefined && filter.opponent !== undefined) return fits;
  return fits.filter(hasScore).slice(-filter.last);
}
