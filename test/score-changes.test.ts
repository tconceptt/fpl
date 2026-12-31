import { describe, expect, it } from "vitest";
import { diffRecords, undoReview, type GameweekRecord } from "@/services/score-changes";
import { diffScores, formatScoreChanges } from "@/services/tick";

const after: GameweekRecord = {
  players: {
    1: { name: "Cap", points: 8, items: { minutes: 2, bonus: 3, goals_scored: 3 } },
    2: { name: "Sub", points: 4, items: { minutes: 2, bonus: 2 } },
    3: { name: "Out", points: 0, items: {} },
    4: { name: "Same", points: 5, items: { minutes: 5 } },
  },
  teams: {
    10: { manager: "Abel", hit: 4, picks: [[1, 2], [4, 1]] },
    11: { manager: "Ben", hit: 0, picks: [[4, 1], [2, 1], [3, 0]] },
    12: { manager: "Cal", hit: 0, picks: [[4, 2]] },
  },
};
const before: GameweekRecord = {
  players: { ...undoReview(after, { 1: { defensive_contribution: -2 } }).players },
  teams: { ...after.teams, 11: { manager: "Ben", hit: 0, picks: [[4, 1], [3, 1], [2, 0]] } },
};
const changes = diffRecords(5, before, after);

describe("diffRecords", () => {
  it("names the players whose points moved, and why", () => {
    expect(changes.players).toEqual([{ player: "Cap", before: 10, after: 8, why: ["defensive contribution −2"] }]);
  });

  it("explains each manager's change, doubling the captain and leaving out who didn't move", () => {
    expect(changes.managers.map((m) => [m.manager, m.before, m.after])).toEqual([["Ben", 5, 9], ["Abel", 21, 17]]);
    expect(changes.managers[1].because).toEqual([{ player: "Cap", change: -4, reason: "defensive contribution −2, doubled as captain" }]);
    expect(changes.managers[0].because).toEqual([{ player: "Sub", change: 4, reason: "came on as a substitute" }]);
  });

  it("puts the reasons in the group message", () => {
    const diff = diffScores({ 10: { player_name: "Abel", entry_name: "A", net_points: 21 } }, new Map([[10, 17]]));
    const text = formatScoreChanges(5, diff, undefined, new Map(changes.managers.map((m) => [m.entry, m.because])));
    expect(text).toContain("1 score changed");
    expect(text).toContain("Abel: 21 → <b>17</b> (−4)\n   Cap −4: defensive contribution −2, doubled as captain");
  });
});
