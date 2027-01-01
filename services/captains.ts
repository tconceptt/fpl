/**
 * Every manager's captains over the whole season, for `/ask`. FPL has no
 * captain total, so this reads each manager's picks for each gameweek. Past
 * picks are cached, and the finished list is saved for a few hours, so only
 * the first question after a gameweek settles does the full read.
 *
 * Points are the player's own, before the armband multiplies them, so a
 * Triple Captain week compares fairly with an ordinary one.
 */

import * as client from "@/lib/fpl/client";
import { cachedKind } from "@/lib/fpl/cache";
import { dataAsOf } from "@/lib/fpl/old-copies";
import { getState, setState } from "@/lib/bot-state";
import { buildLivePointsMap, resolveProvisionalPicks } from "@/services/fpl-live";
import { fetchPicks, type LeagueSnapshot } from "@/services/league";
import { getSettlement } from "@/services/settled";

export interface CaptainWeek {
  entry: number;
  gameweek: number;
  /** Whoever carried the armband: the vice-captain when the captain didn't play. */
  captain: string;
  points: number;
  tripleCaptain: boolean;
}

const SAVED_TTL = 6 * 60 * 60;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

export function buildCaptainFacts(managers: Array<{ entry: number; player_name: string }>, weeks: CaptainWeek[], detailFor: number | null = null) {
  const gameweeks = [...new Set(weeks.map((w) => w.gameweek))].sort((a, b) => a - b);
  const leagueAverage = new Map(
    gameweeks.map((gw) => {
      const points = weeks.filter((w) => w.gameweek === gw).map((w) => w.points);
      return [gw, sum(points) / points.length];
    })
  );

  const rows = managers
    .map((m) => {
      const mine = weeks.filter((w) => w.entry === m.entry).sort((a, b) => a.gameweek - b.gameweek);
      const players = new Map<string, { times: number; points: number }>();
      for (const w of mine) {
        const p = players.get(w.captain) ?? { times: 0, points: 0 };
        players.set(w.captain, { times: p.times + 1, points: p.points + w.points });
      }
      const pick = (w: CaptainWeek | undefined) => w && { gameweek: w.gameweek, captain: w.captain, points: w.points };
      const byPoints = [...mine].sort((a, b) => b.points - a.points || a.gameweek - b.gameweek);
      return {
        entry: m.entry,
        manager: m.player_name,
        gameweeksCounted: mine.length,
        totalPoints: sum(mine.map((w) => w.points)),
        averagePerGameweek: mine.length > 0 ? round1(sum(mine.map((w) => w.points)) / mine.length) : null,
        comparedWithLeagueAverage: round1(sum(mine.map((w) => w.points - leagueAverage.get(w.gameweek)!))),
        gameweeksCaptainGot2OrLess: mine.filter((w) => w.points <= 2).length,
        captained: [...players.entries()]
          .map(([player, p]) => ({ player, ...p }))
          .sort((a, b) => b.times - a.times || b.points - a.points || a.player.localeCompare(b.player)),
        best: pick(byPoints[0]),
        worst: pick(byPoints.at(-1)),
        tripleCaptain: mine.filter((w) => w.tripleCaptain).map(pick),
      };
    })
    .sort((a, b) => b.totalPoints - a.totalPoints || a.manager.localeCompare(b.manager));

  return {
    gameweeks: gameweeks.length > 0 ? `${gameweeks[0]} to ${gameweeks.at(-1)}` : "none",
    note: "Points are the player's own, before doubling or tripling. comparedWithLeagueAverage is the season total against the average captain in the league each gameweek: well below zero means worse captains than the rest. If tiedWith has names, they share that position: nobody is the best or worst alone.",
    managers: rows.map(({ entry, ...row }) => ({
      position: 1 + rows.filter((o) => o.totalPoints > row.totalPoints).length,
      tiedWith: rows.filter((o) => o.entry !== entry && o.totalPoints === row.totalPoints).map((o) => o.manager),
      ...row,
      ...(entry === detailFor
        ? {
            everyGameweek: weeks
              .filter((w) => w.entry === entry)
              .sort((a, b) => a.gameweek - b.gameweek)
              .map((w) => ({ gameweek: w.gameweek, captain: w.captain, points: w.points, leagueAverageCaptain: round1(leagueAverage.get(w.gameweek)!) })),
          }
        : {}),
    })),
  };
}

/** One row per manager per settled gameweek. */
export async function loadCaptainWeeks(snapshot: LeagueSnapshot): Promise<CaptainWeek[]> {
  const settlement = await getSettlement();
  const gameweeks = settlement.settledGameweeks;
  if (gameweeks.length === 0) return [];
  // Provisional bonus can still move, so the final version is saved under its own key.
  const key = `captains:${gameweeks.at(-1)}:${settlement.provisionalGameweek === null ? "final" : "provisional"}`;
  const saved = await getState<CaptainWeek[]>(key);
  if (saved) return saved;

  const entries = snapshot.managers.map((m) => m.entry);
  const bootstrap = await cachedKind("bootstrap", "bootstrap", () => client.bootstrap());
  const players = new Map(bootstrap.elements.map((p) => [p.id, p]));
  let complete = true;

  const perGameweek = await Promise.all(
    gameweeks.map(async (gameweek) => {
      const [picks, live, fixtures] = await Promise.all([
        fetchPicks(entries, gameweek),
        cachedKind("live", `live:${gameweek}`, () => client.live(gameweek)),
        cachedKind("fixtures", `fixtures:${gameweek}`, () => client.fixtures(gameweek)),
      ]);
      const points = buildLivePointsMap(live);
      return entries.flatMap((entry): CaptainWeek[] => {
        const details = picks.get(entry);
        if (!details) {
          complete = false;
          return [];
        }
        const resolved = resolveProvisionalPicks(details, live, fixtures, players);
        const captain = resolved.find((p) => p.multiplier >= 2) ?? resolved.find((p) => p.is_captain);
        if (!captain) return [];
        return [
          {
            entry,
            gameweek,
            captain: players.get(captain.element)?.web_name ?? "?",
            points: points.get(captain.element) ?? 0,
            tripleCaptain: details.active_chip === "3xc",
          },
        ];
      });
    })
  );

  const weeks = perGameweek.flat();
  if (complete && !dataAsOf()) await setState(key, weeks, SAVED_TTL);
  return weeks;
}
