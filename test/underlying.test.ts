import { describe, expect, it } from "vitest";
import type { PlayerMatchStats } from "@/lib/fpl/types";
import { buildProfiles, clubsAtTheTime, forecastMinutes, forecastPlayers, rateClubs, type GameweekStats } from "@/services/underlying";

const stats = (fixtures: number[], over: Partial<PlayerMatchStats> = {}): PlayerMatchStats => ({
  fixtures, minutes: 90 * fixtures.length, starts: fixtures.length, goals: 0, assists: 0, xG: 0, xA: 0, saves: 0, bonus: 0, yellows: 0, reds: 0, defensive: 0, ...over,
});

/** Four clubs over six gameweeks. Club 1 creates plenty, club 4 gives plenty away. Player ids are club * 10 + position. */
const rounds = [[1, 2, 3, 4], [3, 1, 4, 2], [1, 4, 2, 3], [2, 1, 4, 3], [1, 3, 2, 4], [4, 1, 3, 2]];
const fixtures = rounds.flatMap(([a, b, c, d], i) => [
  { id: i * 2 + 1, event: i + 1, team_h: a, team_a: b },
  { id: i * 2 + 2, event: i + 1, team_h: c, team_a: d },
]);
const coming = [
  { id: 101, event: 7, team_h: 1, team_a: 4 },
  { id: 102, event: 7, team_h: 2, team_a: 3 },
  { id: 103, event: 7, team_h: 3, team_a: 1 },
];
const players = [1, 2, 3, 4].flatMap((team) => [1, 2, 3, 4].map((element_type) => ({ id: team * 10 + element_type, team, element_type })));
const season = new Map<number, GameweekStats>(
  rounds.map((_, i) => [
    i + 1,
    new Map(
      players.map((p) => {
        const f = fixtures.find((x) => x.event === i + 1 && (x.team_h === p.team || x.team_a === p.team))!;
        const rival = f.team_h === p.team ? f.team_a : f.team_h;
        const chances = (p.team === 1 ? 2 : 1) * (rival === 4 ? 1.6 : 1);
        return [p.id, stats([f.id], { xG: p.element_type === 4 ? 0.7 * chances : p.element_type === 3 ? 0.3 * chances : 0 })];
      })
    ),
  ])
);

describe("rating clubs", () => {
  it("finds the side that creates most and the one that allows most", () => {
    const { clubs } = rateClubs(players, season, fixtures, 7);
    const ids = [1, 2, 3, 4];
    expect(Math.max(...ids.map((id) => clubs.get(id)!.attack))).toBe(clubs.get(1)!.attack);
    expect(Math.max(...ids.map((id) => clubs.get(id)!.defence))).toBe(clubs.get(4)!.defence);
  });

  it("leaves a transferred player's old matches with his old club", () => {
    const moved = players.map((p) => (p.id === 14 ? { ...p, team: 3 } : p));
    const then = clubsAtTheTime(moved, season, fixtures);
    expect([1, 2, 3, 4, 5, 6].map((gw) => then.get(`${gw}:14`)).filter((club) => club !== undefined && club !== 1 && club !== 3)).toEqual([]);
    expect(then.get("1:14")).toBe(1);
  });
});

describe("minutes", () => {
  const regular = Array.from({ length: 6 }, () => stats([1]));

  it("trusts a regular, and doubts someone who has lost his place", () => {
    expect(forecastMinutes(regular, null).start).toBe(1);
    const dropped = forecastMinutes([undefined, undefined, undefined, ...regular], null);
    expect(dropped.start).toBeLessThan(0.55);
    expect(forecastMinutes(regular, 0.5).start).toBe(0.75);
  });

  it("does not read a double gameweek as 180 minutes a match", () => {
    expect(forecastMinutes([stats([1, 2]), ...regular], null).minutes).toBeLessThanOrEqual(90);
  });

  it("copes with a player who has never played", () => {
    expect(forecastMinutes([], null)).toMatchObject({ start: 0, minutes: 0 });
  });
});

describe("expected points", () => {
  const { players: forecast, weaker } = forecastPlayers({ players, stats: season, fixtures: [...fixtures, ...coming], nextGameweek: 7, weeks: 2 });

  it("rates the forward who gets the chances above the one who doesn't", () => {
    expect(forecast.get(14)![0].points).toBeGreaterThan(forecast.get(24)![0].points);
    expect(forecast.get(14)![0].swing).toBeGreaterThan(forecast.get(11)![0].swing);
  });

  it("counts both matches of a double and none in a blank", () => {
    const single = forecastPlayers({ players, stats: season, fixtures: [...fixtures, coming[0], coming[1]], nextGameweek: 7, weeks: 1 }).players;
    expect(forecast.get(14)![0].points).toBeGreaterThan(single.get(14)![0].points * 1.5);
    expect(forecast.get(14)![1].points).toBe(0);
  });

  it("marks the bottom half on underlying numbers as weaker", () => {
    expect(weaker.size).toBe(2);
    expect(weaker.has(1)).toBe(false);
    expect(weaker.has(4)).toBe(true);
  });

  it("gives everyone a finite number, even with no matches played", () => {
    const empty = forecastPlayers({ players, stats: new Map(), fixtures: coming, nextGameweek: 7, weeks: 1 }).players;
    for (const [f] of empty.values()) expect(Number.isFinite(f.points)).toBe(true);
    expect(buildProfiles(players, new Map(), coming, rateClubs(players, new Map(), coming, 7), 7).get(14)!.goals).toBe(0);
  });
});
