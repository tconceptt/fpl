/**
 * What FPL's review changed after a gameweek's last match: which players'
 * points moved and why, and what that did to each team. FPL keeps only the
 * final figures, so the tick stores a record at the final whistle and
 * compares it with a second one once FPL has finalised the gameweek.
 */

import * as client from "@/lib/fpl/client";
import { cachedKind } from "@/lib/fpl/cache";
import { getState, setState } from "@/lib/bot-state";
import type { BootstrapPlayer, Fixture, LiveGameweekData, TeamDetails } from "@/lib/fpl/types";
import { buildLiveMetricsMap, buildLivePointsMap, resolveProvisionalPicks } from "@/services/fpl-live";
import type { ManagerSnapshot } from "@/services/league";

/** Scoring item to points, e.g. `{ minutes: 2, bonus: 1 }`. */
type Items = Record<string, number>;

export interface GameweekRecord {
  players: Record<string, { name: string; points: number; items: Items }>;
  /** Manager entry to their team; a pick is a player id and what his points are multiplied by. */
  teams: Record<string, { manager: string; hit: number; picks: Array<[number, number]> }>;
}

export interface GameweekChanges {
  gameweek: number;
  players: Array<{ player: string; before: number; after: number; why: string[] }>;
  managers: Array<{
    entry: number;
    manager: string;
    before: number;
    after: number;
    because: Array<{ player: string; change: number; reason: string }>;
  }>;
}

const CHANGES_TTL = 270 * 24 * 60 * 60;
const RECORD_TTL = 30 * 24 * 60 * 60;

const ITEM_NAMES: Record<string, string> = {
  minutes: "minutes",
  goals_scored: "goals",
  assists: "assists",
  clean_sheets: "clean sheet",
  goals_conceded: "goals conceded",
  own_goals: "own goals",
  penalties_saved: "penalty saves",
  penalties_missed: "missed penalty",
  yellow_cards: "yellow card",
  red_cards: "red card",
  saves: "saves",
  bonus: "bonus",
  defensive_contribution: "defensive contribution",
};

/**
 * Reviews from before the tick kept records, as final points minus points at
 * the whistle. GW18: public snapshots of the FPL API from 30 Dec 2026 23:39
 * and 31 Dec 05:54 UTC (github.com/Randdalf/fplcache), by player id.
 */
const EARLIER_REVIEWS: Record<number, Record<string, Items>> = {
  18: {
    16: { bonus: -1 }, // Madueke
    40: { bonus: -1 }, // Rogers
    254: { defensive_contribution: 2 }, // Robinson
    375: { defensive_contribution: 2 }, // Nyoni
    418: { bonus: 2 }, // Maguire
    422: { bonus: -2 }, // Mazraoui
    423: { defensive_contribution: 2 }, // Shaw
    426: { defensive_contribution: -2 }, // B.Fernandes
    480: { bonus: 1 }, // Gibbs-White
  },
};

export function buildRecord(input: {
  managers: Pick<ManagerSnapshot, "entry" | "player_name">[];
  picks: Map<number, TeamDetails>;
  live: LiveGameweekData;
  fixtures: Fixture[];
  players: Map<number, BootstrapPlayer>;
}): GameweekRecord {
  const points = buildLivePointsMap(input.live);
  const items = buildLiveMetricsMap(input.live);
  const record: GameweekRecord = { players: {}, teams: {} };
  for (const m of input.managers) {
    const details = input.picks.get(m.entry);
    if (!details) continue;
    const resolved = resolveProvisionalPicks(details, input.live, input.fixtures, input.players);
    record.teams[m.entry] = {
      manager: m.player_name,
      hit: details.entry_history.event_transfers_cost,
      picks: resolved.map((p) => [p.element, p.multiplier]),
    };
    for (const { element } of resolved) {
      record.players[element] = {
        name: input.players.get(element)?.web_name ?? "?",
        points: points.get(element) ?? 0,
        items: items.get(element) ?? {},
      };
    }
  }
  return record;
}

const signed = (n: number) => (n > 0 ? `+${n}` : `−${Math.abs(n)}`);

/** Every changed player among this league's teams, and every team whose score or line-up it moved. */
export function diffRecords(gameweek: number, before: GameweekRecord, after: GameweekRecord): GameweekChanges {
  const why = (id: string): string[] => {
    const [a, b] = [before.players[id]?.items ?? {}, after.players[id]?.items ?? {}];
    return [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .filter((item) => (a[item] ?? 0) !== (b[item] ?? 0))
      .map((item) => `${ITEM_NAMES[item] ?? item.replaceAll("_", " ")} ${signed((b[item] ?? 0) - (a[item] ?? 0))}`);
  };
  const players = Object.keys(after.players)
    .filter((id) => before.players[id] && before.players[id].points !== after.players[id].points)
    .map((id) => ({ player: after.players[id].name, before: before.players[id].points, after: after.players[id].points, why: why(id) }))
    .sort((a, b) => b.after - b.before - (a.after - a.before) || a.player.localeCompare(b.player));

  const managers = Object.entries(after.teams).flatMap(([entry, team]) => {
    const old = before.teams[entry];
    if (!old) return [];
    const score = (record: GameweekRecord, t: typeof team) =>
      t.picks.reduce((sum, [id, times]) => sum + (record.players[id]?.points ?? 0) * times, 0) - t.hit;
    const [was, is] = [new Map(old.picks), new Map(team.picks)];
    const because = [...new Set([...was.keys(), ...is.keys()])].flatMap((id) => {
      const [timesBefore, timesAfter] = [was.get(id) ?? 0, is.get(id) ?? 0];
      const change = (after.players[id]?.points ?? 0) * timesAfter - (before.players[id]?.points ?? 0) * timesBefore;
      if (change === 0) return [];
      const reasons = why(String(id));
      if (timesAfter > 1 && timesBefore === timesAfter) reasons.push(timesAfter === 3 ? "tripled as captain" : "doubled as captain");
      if (timesBefore !== timesAfter) {
        reasons.push(timesBefore === 0 ? "came on as a substitute" : timesAfter === 0 ? "substituted out" : "the armband moved");
      }
      return [{ player: after.players[id]?.name ?? before.players[id]?.name ?? "?", change, reason: reasons.join(", ") }];
    });
    const [scoreBefore, scoreAfter] = [score(before, old), score(after, team)];
    if (scoreBefore === scoreAfter && because.length === 0) return [];
    return [{ entry: Number(entry), manager: team.manager, before: scoreBefore, after: scoreAfter, because }];
  });
  managers.sort((a, b) => b.after - b.before - (a.after - a.before) || a.manager.localeCompare(b.manager));
  return { gameweek, players, managers };
}

/** The record as it stood before `review`, given the final one. */
export function undoReview(final: GameweekRecord, review: Record<string, Items>): GameweekRecord {
  return {
    teams: final.teams,
    players: Object.fromEntries(
      Object.entries(final.players).map(([id, p]) => {
        const items = { ...p.items };
        let points = p.points;
        for (const [item, change] of Object.entries(review[id] ?? {})) {
          items[item] = (items[item] ?? 0) - change;
          points -= change;
        }
        return [id, { ...p, items, points }];
      })
    ),
  };
}

/** Read straight from FPL: a cached copy from just before the review would hide it. */
async function fetchRecord(gameweek: number, managers: Pick<ManagerSnapshot, "entry" | "player_name">[]): Promise<GameweekRecord> {
  const [bootstrap, live, fixtures, details] = await Promise.all([
    cachedKind("bootstrap", "bootstrap", () => client.bootstrap()),
    client.live(gameweek),
    client.fixtures(gameweek),
    Promise.all(managers.map(async (m) => [m.entry, await client.picks(m.entry, gameweek)] as const)),
  ]);
  return buildRecord({ managers, picks: new Map(details), live, fixtures, players: new Map(bootstrap.elements.map((p) => [p.id, p])) });
}

const recordKey = (gameweek: number) => `record:${gameweek}`;
const changesKey = (gameweek: number) => `changes:${gameweek}`;

/** At the final whistle. */
export async function saveRecord(gameweek: number, managers: Pick<ManagerSnapshot, "entry" | "player_name">[]): Promise<void> {
  await setState(recordKey(gameweek), await fetchRecord(gameweek, managers), RECORD_TTL);
}

/** Once FPL has finalised the gameweek. Null when nothing was recorded at the whistle. */
export async function saveChanges(gameweek: number): Promise<GameweekChanges | null> {
  const before = await getState<GameweekRecord>(recordKey(gameweek));
  if (!before) return null;
  const managers = Object.entries(before.teams).map(([entry, t]) => ({ entry: Number(entry), player_name: t.manager }));
  const changes = diffRecords(gameweek, before, await fetchRecord(gameweek, managers));
  await setState(changesKey(gameweek), changes, CHANGES_TTL);
  return changes;
}

/** Null when the scores before the review are not known. */
export async function loadChanges(gameweek: number, managers: Pick<ManagerSnapshot, "entry" | "player_name">[]): Promise<GameweekChanges | null> {
  const saved = await getState<GameweekChanges>(changesKey(gameweek));
  if (saved) return saved;
  const review = EARLIER_REVIEWS[gameweek];
  if (!review) return null;
  const final = await fetchRecord(gameweek, managers);
  const changes = diffRecords(gameweek, undoReview(final, review), final);
  await setState(changesKey(gameweek), changes, CHANGES_TTL);
  return changes;
}
