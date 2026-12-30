import { describe, expect, it } from "vitest";
import { buildPreviewFacts, buildRaceFacts, buildRecapFacts, buildSeasonFacts, findManagers } from "@/services/ai-facts";
import { formatPreview } from "@/services/bot-replies";
import type { BootstrapEvent, H2HMatch } from "@/lib/fpl/types";
import type { ManagerSnapshot } from "@/services/league";
import type { RecapInput, RecapManager } from "@/services/recap";
import type { ChipWindow } from "@/lib/chips";

const people = [
  { player_name: "Eyosyas Kebede", entry_name: "Kebede XI" },
  { player_name: "Abel Tesfaye", entry_name: "Müller Time" },
  { player_name: "Abel Girma", entry_name: "Sons of Eyosyas" },
];

describe("findManagers", () => {
  const names = (q: string) => findManagers(q, people).map((m) => m.player_name);

  it("prefers the strictest match", () => {
    expect(names("eyosyas kebede")).toEqual(["Eyosyas Kebede"]);
    expect(names("girma")).toEqual(["Abel Girma"]);
    expect(names("tesf")).toEqual(["Abel Tesfaye"]);
    expect(names("muller")).toEqual(["Abel Tesfaye"]);
  });

  it("returns everyone an ambiguous name fits, and nobody for no match", () => {
    expect(names("abel")).toEqual(["Abel Tesfaye", "Abel Girma"]);
    expect(names("zlatan")).toEqual([]);
    expect(names("  ")).toEqual([]);
  });
});

function recapManager(name: string, rank: number, net: number, total: number, extra: Partial<RecapManager> = {}): RecapManager {
  return {
    entry: rank, entryName: `${name} FC`, playerName: name, rank, lastRank: rank, netPoints: net, totalPoints: total,
    transferCost: 0, captainName: "Haaland", captainPoints: 5, activeChip: null, benchPoints: 0, ...extra,
  };
}

describe("buildRecapFacts", () => {
  const input: RecapInput = {
    gw: 7,
    leagueName: "Qitawrari",
    provisional: false,
    managers: [
      recapManager("Amy", 1, 70, 500, { captainPoints: 14 }),
      recapManager("Ben", 2, 70, 480, { captainPoints: 1, captainName: "Saka", benchPoints: 12 }),
      recapManager("Cal", 3, 30, 410, { activeChip: "bboost", benchPoints: 20 }),
    ],
    transfers: [],
    matchups: [],
  };

  it("works out ties, gaps and extremes", () => {
    const facts = buildRecapFacts(input);
    expect(facts.winners.map((w) => w.manager)).toEqual(["Amy", "Ben"]);
    expect(facts.qitawrariOfTheWeek).toEqual([{ manager: "Cal", team: "Cal FC", points: 30 }]);
    expect(facts.leagueAverage).toBe(56.7);
    expect(facts.bestCaptains.map((c) => c.manager)).toEqual(["Amy"]);
    expect(facts.worstCaptains).toEqual([{ manager: "Ben", captain: "Saka", playerPointsBeforeDoubling: 1 }]);
    // Bench boost points were scored, not wasted.
    expect(facts.mostPointsLeftOnBench).toEqual([{ manager: "Ben", points: 12 }]);
    expect(facts.table.map((r) => r.behindLeader)).toEqual([0, 20, 90]);
  });
});

type HistoryRow = ManagerSnapshot["history"][number];
function row(event: number, points: number, cost = 0, bench = 0): HistoryRow {
  return { event, points, total_points: 0, event_transfers_cost: cost, event_transfers: 0, rank: 0, overall_rank: 0, points_on_bench: bench };
}

function snapshotManager(entry: number, name: string, rank: number, total: number, history: HistoryRow[], chips: ManagerSnapshot["chips"] = []): ManagerSnapshot {
  return {
    entry, entry_name: `${name} FC`, player_name: name, rank, last_rank: rank, event_total: 0, net_points: 0, total_points: total,
    transfer_cost: 0, captain: null, active_chip: null, players_to_start: 0, h2h_rank: null, history, chips,
  };
}

// GW3 is unsettled: its scores must not count anywhere.
const amy = snapshotManager(1, "Amy", 1, 150, [row(1, 60), row(2, 80), row(3, 99)], [{ name: "wildcard", event: 2, time: "" }]);
const ben = snapshotManager(2, "Ben <b>", 2, 120, [row(1, 70, 8), row(2, 40, 4, 15), row(3, 1)]);
const windows: ChipWindow[] = [
  { name: "wildcard", label: "Wildcard", startEvent: 2, stopEvent: 4 },
  { name: "bboost", label: "Bench Boost", startEvent: 1, stopEvent: 4 },
  { name: "bboost", label: "Bench Boost", startEvent: 5, stopEvent: 38 },
];
const event = (id: number, deadline: string): BootstrapEvent => ({
  id, name: `GW${id}`, deadline_time: deadline, is_previous: false, is_current: id === 3, is_next: id === 4,
  finished: id < 3, data_checked: id < 3, average_entry_score: 50, highest_score: null,
});
const events = [
  event(1, "2026-11-28T11:00:00Z"),
  event(2, "2026-12-05T11:00:00Z"),
  event(3, "2026-12-12T11:00:00Z"),
  event(4, "2026-12-19T11:00:00Z"),
  event(5, "2027-01-02T11:00:00Z"),
];

describe("buildPreviewFacts", () => {
  const match = { id: 1, event: 4, entry_1_entry: 1, entry_1_name: "Amy FC", entry_1_player_name: "Amy", entry_1_points: 0, entry_2_entry: null, entry_2_name: "AVERAGE", entry_2_player_name: "AVERAGE", entry_2_points: 0, is_bye: true } as H2HMatch;
  const facts = buildPreviewFacts({
    leagueName: "L", next: events[3], events, settledGameweeks: new Set([1, 2]), currentGameweek: 3,
    managers: [amy, ben], matches: [match], h2hTable: [], chipWindows: windows,
  });

  it("averages form over settled gameweeks only, net of hits", () => {
    expect(facts.form.best).toEqual([{ name: "Amy", average: 70 }, { name: "Ben <b>", average: 49 }]);
    expect(facts.previousGameweekStillInPlay).toBe(true);
  });

  it("counts the month from its settled gameweeks and knows when it is decided", () => {
    expect(facts.managerOfTheMonth).toEqual({
      month: "December 2026",
      decidedThisGameweek: true,
      raceSoFar: [{ manager: "Amy", gameweekWins: 1, points: 80 }],
    });
  });

  it("lists only unused chips that expire at this deadline", () => {
    expect(facts.chipsExpiringAtThisDeadline).toEqual([
      { manager: "Amy", chips: ["Bench Boost"] },
      { manager: "Ben <b>", chips: ["Wildcard", "Bench Boost"] },
    ]);
  });

  it("formats with and without the written part, escaping names", () => {
    const plain = formatPreview(facts, null);
    expect(plain).toContain("Amy (#1) v League average");
    expect(plain).toContain("Ben &lt;b&gt;: Wildcard, Bench Boost");
    expect(formatPreview(facts, "A < B")).toContain("A &lt; B");
  });
});

describe("buildSeasonFacts", () => {
  it("sums hits and bench, and finds the weeks on top and at the bottom", () => {
    const facts = buildSeasonFacts({
      manager: ben, managers: [amy, ben], settledGameweeks: [1, 2], currentGameweek: 3, captains: [], transfers: [],
      h2h: undefined, chipWindows: windows, records: [{ season: "2023/24", qitawrari: "ben b" }],
    });
    expect(facts.behindLeader).toBe(30);
    expect(facts.managerAbove).toEqual({ manager: "Amy", pointsAhead: 30 });
    expect(facts.managerBelow).toBeNull();
    expect(facts.gameweeksWithTopScore).toEqual({ count: 1, gameweeks: [1] });
    expect(facts.gameweeksWithLowestScore).toEqual({ count: 1, gameweeks: [2] });
    expect(facts.transferHits).toEqual({ gameweeksWithHit: 2, totalPointsSpent: 12 });
    expect(facts.pointsLeftOnBench).toEqual({ season: 15, worst: { gameweek: 2, points: 15 } });
    expect(facts.worstGameweek).toEqual({ gameweek: 2, points: 36 });
    expect(facts).toHaveProperty("pastSeasonsAsQitawrari", ["2023/24"]);
    // The records have gaps, so an empty list must not read as "never won it".
    expect(facts).not.toHaveProperty("pastSeasonsAsChampion");
  });
});

describe("buildRaceFacts", () => {
  const windows: ChipWindow[] = [
    { name: "bboost", label: "Bench Boost", startEvent: 1, stopEvent: 4 },
    { name: "3xc", label: "Triple Captain", startEvent: 1, stopEvent: 4 },
    { name: "bboost", label: "Bench Boost", startEvent: 5, stopEvent: 8 },
  ];
  const amy = { ...snapshotManager(1, "Amy", 1, 130, [row(1, 55), row(2, 55)], [{ name: "bboost", event: 1 }, { name: "3xc", event: 2 }] as ManagerSnapshot["chips"]), players_to_start: 0 };
  const ben = { ...snapshotManager(2, "Ben", 2, 110, [row(1, 45), row(2, 65)]), players_to_start: 11 };
  const facts = buildRaceFacts({ managers: [ben, amy], settledGameweeks: new Set([1, 2]), currentGameweek: 3, lastGameweek: 8, chipWindows: windows });

  it("allows for players still to play when it estimates the gap", () => {
    // Ben's eleven are worth his average of 55, which takes him past Amy.
    expect(facts.managers.map((m) => [m.manager, m.behindLeaderRightNow, m.predictedGapOnceThisGameweekEnds])).toEqual([["Amy", 0, 35], ["Ben", 20, 0]]);
  });

  it("counts only the chips that can still be played in time, one a gameweek", () => {
    expect(facts.managers[0].chipsLeft).toEqual([]);
    expect(facts.managers[1].chipsLeft).toEqual([
      { chip: "Bench Boost", playableInGameweeks: "4 to 4" },
      { chip: "Triple Captain", playableInGameweeks: "4 to 4" },
    ]);
    expect(facts.managers[1].howManyOfThoseCanBePlayedInTime).toBe(1);
    expect(facts.everyoneAlsoGetsNewChipsFromGameweek).toBe(5);
  });

  it("measures each chip against the rest of the league that gameweek", () => {
    expect(facts.averagePointsAboveLeagueWhenChipPlayed).toEqual([
      { chip: "Bench Boost", timesPlayed: 1, points: 10 },
      { chip: "Triple Captain", timesPlayed: 1, points: -10 },
    ]);
  });
});
