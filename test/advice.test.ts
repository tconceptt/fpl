import { afterEach, describe, expect, it, vi } from "vitest";
import { buildClubRuns, buildOutlooks, buildTeamAdvice, bestEleven, freeTransfers, pickPlayers, swapIdeas, type Outlook, type OutlookInput } from "@/services/advice";
import { loadPredictionSources, parseFplCat, parseOnside, predictPoints } from "@/services/predictions";
import type { BootstrapPlayer, PlayerSeasonStats, SeasonFixture } from "@/lib/fpl/types";

const teams = ["Reds", "Blues", "Greens", "Whites"].map((name, i) => ({ id: i + 1, name, short_name: name.slice(0, 3).toUpperCase(), code: i }));
const match = (event: number | null, h: number, a: number, score: [number, number] | null = null, difficulty: [number, number] = [2, 4]): SeasonFixture => ({
  id: 0, event, kickoff_time: "2027-01-01T20:00:00Z", finished: score !== null, team_h: h, team_a: a,
  team_h_score: score?.[0] ?? null, team_a_score: score?.[1] ?? null, team_h_difficulty: difficulty[0], team_a_difficulty: difficulty[1],
});

describe("buildClubRuns", () => {
  const runs = buildClubRuns(teams, [match(1, 2, 3, [3, 1]), match(2, 1, 2), match(2, 3, 1), match(3, 2, 3), match(null, 1, 4)], 2, 2);

  it("lists matches from each side, with doubles, blanks and the opponents' record", () => {
    expect(runs.get(1)).toMatchObject({
      matches: [{ gameweek: 2, opponent: "Blues", home: true, difficulty: 2 }, { gameweek: 2, opponent: "Greens", home: false, difficulty: 4 }],
      doubleGameweeks: [2],
      blankGameweeks: [3],
      averageDifficulty: 3,
      opponentsConcedePerMatch: 2,
      opponentsScorePerMatch: 2,
    });
    expect(runs.get(4)).toMatchObject({ matches: [], averageDifficulty: null, blankGameweeks: [2, 3] });
  });
});

describe("predictions", () => {
  const csv = 'gw,deadline_utc,captured_at,model_version,player_id,player_name,onside_xp\n1,x,2026-08-01T00:00:00Z,v5,7,Old,9\n19,x,2026-12-30T16:00:00Z,v7,7,"Doe, J",4.04\n19,x,2026-12-30T16:00:00Z,v7,8,Roe,\n';
  const onside = parseOnside(csv, 19);
  const fplCat = parseFplCat({ gameweek: 19, players: [{ id: 7, xp: 5.2, start_chance: 0.9, p_haul: null }] }, 19);
  const fit = { ruledOut: false, newsAdded: null };

  it("reads only the gameweek asked for", () => {
    expect(onside).toEqual({ points: { 7: 4.04 }, capturedAt: "2026-12-30T16:00:00Z" });
    expect(parseFplCat({ gameweek: 18, players: [] }, 19)).toEqual({});
    expect(() => parseOnside("a,b\n", 19)).toThrow(/no gw column/);
  });

  it("averages both, and copes with one or none", () => {
    expect(predictPoints(7, { onside, fplCat }, fit)).toMatchObject({ points: 4.6, onside: 4, fplCat: 5.2, startChance: 0.9 });
    expect(predictPoints(7, { onside, fplCat: null }, fit)?.points).toBe(4);
    expect(predictPoints(99, { onside, fplCat }, fit)).toBeNull();
    expect(predictPoints(7, { onside: null, fplCat: null }, fit)).toBeNull();
  });

  it("drops the older prediction after new team news, and gives nothing to a player who is out", () => {
    expect(predictPoints(7, { onside, fplCat }, { ruledOut: false, newsAdded: "2026-12-31T08:00:00Z" })).toMatchObject({ points: 5.2, onside: null });
    expect(predictPoints(7, { onside, fplCat }, { ruledOut: true, newsAdded: null })?.points).toBe(0);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses one source when the other is down", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async (url: string) => (url.includes("onside") ? new Response(csv) : new Response("no", { status: 500 })));
    expect(await loadPredictionSources(19)).toEqual({ onside, fplCat: null });
  });
});

describe("buildOutlooks", () => {
  const player = (id: number, over: Partial<BootstrapPlayer> = {}) =>
    ({ id, web_name: `P${id}`, team: 1, element_type: 3, now_cost: 60, selected_by_percent: "5.0", status: "a", news: "", ...over }) as BootstrapPlayer;
  const stat = (id: number, over: Partial<PlayerSeasonStats> = {}) =>
    ({ id, form: "4.0", points_per_game: "4.0", chance_of_playing_next_round: null, news_added: null, penalties_order: 1, ...over }) as PlayerSeasonStats;
  const input: OutlookInput = {
    bootstrap: { teams, elements: [player(1), player(2, { selected_by_percent: "60" }), player(3, { status: "i", news: "Knee" }), player(4, { team: 4 })] },
    stats: [stat(1), stat(2), stat(3, { chance_of_playing_next_round: 0 }), stat(4)],
    fixtures: [match(2, 1, 2), match(2, 3, 1)],
    sources: { onside: { points: { 1: 5, 2: 6, 3: 5, 4: 5 }, capturedAt: null }, fplCat: null },
    nextGameweek: 2,
    owners: new Map([[1, ["Abel"]]]),
  };
  const [popular, one, injured, blank] = [2, 1, 3, 4].map((id) => buildOutlooks(input).find((o) => o.id === id)!);

  it("marks differentials by ownership here and in FPL", () => {
    expect(one).toMatchObject({ differential: true, leagueOwners: ["Abel"], setPieces: ["penalties"], price: 6 });
    expect(popular.differential).toBe(false);
  });

  it("predicts nothing for an injured player or a blank gameweek", () => {
    expect(injured).toMatchObject({ availability: "Knee", predicted: { points: 0 } });
    expect(blank.predicted?.points).toBe(0);
    expect(pickPlayers(buildOutlooks(input), { limit: 5 }).map((o) => o.name)).toEqual(["P2", "P1"]);
    expect(pickPlayers(buildOutlooks(input), { limit: 5, differentialsOnly: true }).map((o) => o.name)).toEqual(["P1"]);
  });
});

describe("team advice", () => {
  const o = (id: number, position: Outlook["position"], points: number, price = 5, team = id): Outlook => ({
    id, team, name: `P${id}`, club: `C${team}`, position, price, availability: null,
    predicted: { points, onside: points, fplCat: null, startChance: null, haulChance: null },
    fixtures: [], averageDifficulty: 3, ownedByPercent: 1, leagueOwners: [], differential: id % 2 === 0, form: 1, pointsPerMatch: 1,
    seasonPoints: 1, minutes: 1, expectedGoalInvolvementsPer90: 0, defensiveContributionsPer90: 0, setPieces: [],
  });
  const squad = [
    o(1, "goalkeeper", 4), o(2, "goalkeeper", 1),
    ...[5, 4, 1, 1, 1].map((p, i) => o(3 + i, "defender", p)),
    ...[6, 5, 5, 4, 4].map((p, i) => o(8 + i, "midfielder", p)),
    ...[7, 2, 1].map((p, i) => o(13 + i, "forward", p)),
  ];

  it("picks the best legal eleven", () => {
    const eleven = bestEleven(squad);
    expect(eleven).toHaveLength(11);
    expect(eleven.filter((p) => p.position === "defender")).toHaveLength(3);
    expect(eleven.filter((p) => p.position === "goalkeeper")).toHaveLength(1);
  });

  it("suggests only swaps that are affordable, legal and better", () => {
    const market = [o(20, "forward", 6, 5.5), o(21, "forward", 9, 6.5), o(22, "defender", 0.5), o(23, "forward", 5.5, 5)];
    expect(swapIdeas(squad, [...squad, ...market], 0.5, () => true, 3).map((s) => [s.out.name, s.in.name, s.gain])).toEqual([
      ["P15", "P20", 5], ["P15", "P23", 4.5], ["P14", "P20", 4],
    ]);
    const crowded = squad.map((p, i) => (i < 3 ? { ...p, team: 50 } : p));
    expect(swapIdeas(crowded, [o(30, "forward", 9, 5, 50)], 0, () => true, 3)).toEqual([]);
    const advice = buildTeamAdvice(squad, [...squad, ...market], 0.5);
    expect(advice.captainOptions[0].player).toBe("P13");
    expect(advice.differentialIdeas.every((s) => s.in.differential)).toBe(true);
  });

  it("counts free transfers, saved up to five and kept through a Wildcard", () => {
    const history = (used: number[]) => used.map((event_transfers, i) => ({ event: i + 1, event_transfers }));
    expect(freeTransfers(history([0]), [])).toBe(1);
    expect(freeTransfers(history([0, 0, 0]), [])).toBe(3);
    expect(freeTransfers(history([0, 3]), [])).toBe(1);
    expect(freeTransfers(history([0, 0, 0, 0, 0, 0, 0, 0]), [])).toBe(5);
    expect(freeTransfers(history([0, 0, 9]), [{ name: "wildcard", event: 3, time: "" }])).toBe(2);
  });
});
