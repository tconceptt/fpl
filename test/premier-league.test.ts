import { describe, expect, it } from "vitest";
import { buildTable, describeMatch, pickMatches } from "@/services/premier-league";
import type { Match } from "@/lib/fpl/types";

const clubs = ["Reds", "Blues", "Greens", "Whites"].map((name, i) => ({ id: i + 1, name }));
const names = new Map(clubs.map((c) => [c.id, c.name]));
const players = new Map([[10, "Abel"], [11, "Kidus"], [20, "Yonas"]]);

let id = 0;
const match = (event: number | null, h: number, a: number, score: [number, number] | null, more: Partial<Match> = {}): Match => ({
  id: ++id, event, kickoff_time: event === null ? null : `2027-01-0${event}T15:00:00Z`, started: score !== null, finished: score !== null, finished_provisional: score !== null,
  minutes: score ? 90 : 0, team_h: h, team_a: a, team_h_score: score?.[0] ?? null, team_a_score: score?.[1] ?? null, stats: [], ...more,
});
const playing: Partial<Match> = { finished: false, finished_provisional: false, minutes: 63 };

describe("the Premier League table", () => {
  it("adds up results and orders by points, goal difference, then goals", () => {
    const table = buildTable(clubs, [match(1, 1, 2, [3, 1]), match(1, 3, 4, [2, 0]), match(2, 2, 3, [0, 0]), match(2, 4, 1, null), match(null, 1, 3, null)]);
    expect(table.map((r) => [r.position, r.club, r.played, r.goalDifference, r.points, r.form])).toEqual([
      [1, "Greens", 2, 2, 4, "DW"],
      [2, "Reds", 1, 2, 3, "W"],
      [3, "Blues", 2, -2, 1, "DL"],
      [4, "Whites", 1, -2, 0, "L"],
    ]);
  });

  it("counts a match being played as it stands, without calling it form", () => {
    const [top] = buildTable(clubs, [match(1, 2, 1, [0, 1], playing)]);
    expect(top).toMatchObject({ club: "Reds", played: 1, points: 3, form: "", playingNow: "1-0 against Blues, minute 63" });
  });

  it("gives clubs that can't be separated the same position", () => {
    expect(buildTable(clubs, []).map((r) => r.position)).toEqual([1, 1, 1, 1]);
  });
});

describe("matches", () => {
  it("credits an own goal to the other side and names scorers and assists", () => {
    const stats = [
      { identifier: "goals_scored", h: [{ element: 10, value: 2 }], a: [] },
      { identifier: "assists", h: [{ element: 11, value: 1 }], a: [] },
      { identifier: "own_goals", h: [{ element: 11, value: 1 }], a: [] },
      { identifier: "red_cards", h: [], a: [{ element: 20, value: 1 }] },
    ];
    expect(describeMatch(match(1, 1, 2, [2, 1], { ...playing, stats }), names, players)).toMatchObject({
      status: "being played, minute 63",
      home: { club: "Reds", goals: 2, scorers: ["Abel x2"], assists: ["Kidus"] },
      away: { club: "Blues", goals: 1, scorers: ["Kidus (own goal)"], assists: [], redCards: ["Yonas"] },
    });
  });

  it("gives no score before kick-off, and says when there is no date", () => {
    expect(describeMatch(match(3, 1, 2, null), names, players)).toMatchObject({ status: "not started", home: "Reds", away: "Blues" });
    expect(describeMatch(match(null, 1, 2, null), names, players)).toMatchObject({ status: "postponed, no date yet", kickoff: null });
  });

  it("picks a gameweek, a club's latest, or every meeting of two clubs", () => {
    const all = [match(3, 1, 4, null), match(2, 3, 1, [1, 1]), match(1, 1, 2, [3, 1]), match(4, 2, 1, null)];
    const events = (filter: Parameters<typeof pickMatches>[1]) => pickMatches(all, filter, 2).map((m) => m.event);
    expect(events({ last: 5 })).toEqual([2]);
    expect(events({ gameweek: 3, last: 5 })).toEqual([3]);
    expect(events({ club: 1, last: 1 })).toEqual([2]);
    expect(events({ club: 1, last: 5 })).toEqual([1, 2]);
    expect(events({ club: 1, opponent: 2, last: 5 })).toEqual([1, 4]);
  });
});
