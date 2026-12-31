import { describe, expect, it } from "vitest";
import { buildCaptainFacts, type CaptainWeek } from "@/services/captains";

const managers = [{ entry: 1, player_name: "Abel" }, { entry: 2, player_name: "Ben" }];
const week = (entry: number, gameweek: number, captain: string, points: number, tripleCaptain = false): CaptainWeek => ({ entry, gameweek, captain, points, tripleCaptain });
const weeks = [week(1, 1, "Haaland", 2), week(2, 1, "Salah", 12), week(1, 2, "Haaland", 13, true), week(2, 2, "Haaland", 13), week(1, 3, "Isak", 1), week(2, 3, "Salah", 5)];

describe("buildCaptainFacts", () => {
  const facts = buildCaptainFacts(managers, weeks, 1);

  it("adds up the season and ranks managers by it", () => {
    expect(facts.gameweeks).toBe("1 to 3");
    expect(facts.managers.map((m) => [m.position, m.manager, m.totalPoints])).toEqual([[1, "Ben", 30], [2, "Abel", 16]]);
    expect(facts.managers[1]).toMatchObject({ averagePerGameweek: 5.3, comparedWithLeagueAverage: -7, gameweeksCaptainGot2OrLess: 2 });
  });

  it("counts who was captained, best, worst and Triple Captain", () => {
    expect(facts.managers[1]).toMatchObject({
      captained: [{ player: "Haaland", times: 2, points: 15 }, { player: "Isak", times: 1, points: 1 }],
      best: { gameweek: 2, captain: "Haaland", points: 13 },
      worst: { gameweek: 3, captain: "Isak", points: 1 },
      tripleCaptain: [{ gameweek: 2, captain: "Haaland", points: 13 }],
    });
  });

  it("says who shares a position", () => {
    const tied = buildCaptainFacts(managers, [week(1, 1, "Haaland", 8), week(2, 1, "Salah", 8)]);
    expect(tied.managers.map((m) => [m.position, m.manager, m.tiedWith])).toEqual([[1, "Abel", ["Ben"]], [1, "Ben", ["Abel"]]]);
    expect(facts.managers[0].tiedWith).toEqual([]);
  });

  it("lists every gameweek only for the manager asked about, and copes with none", () => {
    expect(facts.managers[1]).toHaveProperty("everyGameweek.length", 3);
    expect(facts.managers[0]).not.toHaveProperty("everyGameweek");
    expect(buildCaptainFacts(managers, []).managers[0]).toMatchObject({ totalPoints: 0, averagePerGameweek: null });
  });
});
