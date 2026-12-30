import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EntryTransfer, LeagueStandings, LiveGameweekData, SlimBootstrap, TeamDetails } from "@/lib/fpl/types";
import bootstrapSlim from "./fixtures/bootstrap-slim.json";
import liveGw2 from "./fixtures/live-gw2.json";
import picksGw2Bboost from "./fixtures/picks-gw2-bboost.json";

vi.mock("@/lib/fpl/client", () => ({
  bootstrap: vi.fn(),
  classicStandings: vi.fn(),
  fixtures: vi.fn(),
  live: vi.fn(),
  picks: vi.fn(),
  history: vi.fn(),
  entry: vi.fn(),
  entryTransfers: vi.fn(),
  h2hStandings: vi.fn(),
  h2hMatches: vi.fn(),
  eventStatus: vi.fn(),
  FplNotFoundError: class FplNotFoundError extends Error {},
}));

import * as client from "@/lib/fpl/client";
import {
  clubsYetToPlay,
  getTransferFeed,
  groupTransfersByManager,
  netTransfers,
  summarizeTransfers,
  transferGain,
  type TransferRow,
} from "@/services/transfers";

const bootstrap = bootstrapSlim as unknown as SlimBootstrap;
const live = liveGw2 as unknown as LiveGameweekData;
const bboostPicks = picksGw2Bboost as unknown as TeamDetails;

function row(entry: number, managerName: string, inPts: number, outPts: number, hitCost = 0, inName = "In"): TransferRow {
  return {
    entry,
    entryName: `Team ${entry}`,
    managerName,
    event: 2,
    playerIn: { id: 1, name: inName, team: 1, teamShortName: "ARS", teamCode: 3, elementType: 3, price: 60 },
    playerOut: { id: 2, name: "Out", team: 1, teamShortName: "ARS", teamCode: 3, elementType: 3, price: 55 },
    playerInPoints: inPts,
    playerOutPoints: outPts,
    playerInYetToPlay: false,
    playerOutYetToPlay: false,
    hitCost,
    activeChip: null,
  };
}

describe("netTransfers", () => {
  const points: Record<string, number> = { Kinsky: 10, Steele: 0, Hill: 4, Gabriel: 2, Diop: 8, Saka: 5, Palmer: 6 };
  const ids = Object.keys(points);
  const type = (n: string) => (["Kinsky", "Steele"].includes(n) ? 1 : ["Saka", "Palmer"].includes(n) ? 3 : 2);
  const move = (out: string, into: string): TransferRow => {
    const base = row(1, "Eve", points[into], points[out]);
    const info = (n: string) => ({ ...base.playerIn!, id: ids.indexOf(n) + 1, name: n, elementType: type(n) });
    return { ...base, playerIn: info(into), playerOut: info(out) };
  };
  const names = (rows: TransferRow[]) => rows.map((r) => `${r.playerOut!.name}>${r.playerIn!.name}`);

  it("cancels players tried and dropped again, keeping the same total gain", () => {
    const raw = [move("Kinsky", "Steele"), move("Hill", "Gabriel"), move("Gabriel", "Diop"), move("Saka", "Palmer"), move("Palmer", "Saka")];
    const net = netTransfers(raw);
    expect(names(net)).toEqual(["Kinsky>Steele", "Hill>Diop"]);
    const gain = (rows: TransferRow[]) => rows.reduce((sum, r) => sum + transferGain(r), 0);
    expect(gain(net)).toBe(gain(raw));
  });

  it("leaves ordinary transfers alone", () => {
    const raw = [move("Kinsky", "Steele"), move("Saka", "Palmer")];
    expect(netTransfers(raw)).toBe(raw);
  });
});

describe("summarizeTransfers", () => {
  it("returns nulls when nobody moved", () => {
    expect(summarizeTransfers([])).toEqual({ best: null, worst: null });
  });

  it("picks the biggest and smallest gain, breaking ties by manager then player", () => {
    const rows = [
      row(1, "Zed", 10, 2),
      row(2, "Amy", 10, 2, 0, "Bravo"),
      row(2, "Amy", 10, 2, 0, "Alpha"),
      row(3, "Kim", 1, 9),
    ];
    const { best, worst } = summarizeTransfers(rows);
    expect(transferGain(best!)).toBe(8);
    expect(best!.managerName).toBe("Amy");
    expect(best!.playerIn!.name).toBe("Alpha");
    expect(worst!.managerName).toBe("Kim");
    expect(transferGain(worst!)).toBe(-8);
  });

  it("uses the same row for best and worst when only one transfer was made", () => {
    const only = row(1, "Zed", 5, 5);
    expect(summarizeTransfers([only])).toEqual({ best: only, worst: only });
  });

  it("ignores transfers where either player is yet to play", () => {
    const pendingIn = { ...row(1, "Zed", 0, 9), playerInYetToPlay: true };
    const pendingOut = { ...row(2, "Amy", 15, 0), playerOutYetToPlay: true };
    const settled = row(3, "Kim", 4, 2);
    expect(summarizeTransfers([pendingIn, pendingOut, settled])).toEqual({ best: settled, worst: settled });
    expect(summarizeTransfers([pendingIn, pendingOut])).toEqual({ best: null, worst: null });
  });
});

describe("clubsYetToPlay", () => {
  it("lists clubs with fixtures that have not kicked off, ignoring blanks and started games", () => {
    const clubs = clubsYetToPlay([
      { team_h: 1, team_a: 2, started: true },
      { team_h: 3, team_a: 4, started: false },
      // Double gameweek: one game played, one to come still counts as played.
      { team_h: 1, team_a: 5, started: false },
    ]);
    expect([...clubs].sort()).toEqual([3, 4, 5]);
  });
});

describe("groupTransfersByManager", () => {
  it("sums each manager's in and out points and orders by net gain", () => {
    const groups = groupTransfersByManager([
      row(1, "Zed", 4, 6, 4),
      row(1, "Zed", 9, 1, 4),
      row(2, "Amy", 2, 2),
    ]);
    expect(groups.map((g) => g.managerName)).toEqual(["Zed", "Amy"]);
    expect(groups[0]).toMatchObject({ pointsIn: 13, pointsOut: 7, net: 6, hitCost: 4, activeChip: null });
    expect(groups[0].rows).toHaveLength(2);
    expect(groups[1]).toMatchObject({ net: 0, hitCost: 0 });
  });
});

describe("getTransferFeed", () => {
  const ENTRY = 2002;
  const OTHER = 2001;

  beforeEach(() => {
    process.env.FPL_LEAGUE_ID = "test-league";
    vi.mocked(client.bootstrap).mockResolvedValue(bootstrap);
    vi.mocked(client.eventStatus).mockResolvedValue([]);
    vi.mocked(client.live).mockResolvedValue(live);
    // Arsenal (1) have played; Man Utd (16) kick off later.
    vi.mocked(client.fixtures).mockResolvedValue([
      { id: 1, kickoff_time: "", started: true, finished: true, team_h: 1, team_a: 2, stats: [] },
      { id: 2, kickoff_time: "", started: false, finished: false, team_h: 16, team_a: 3, stats: [] },
    ]);
    vi.mocked(client.picks).mockResolvedValue(bboostPicks);
    vi.mocked(client.classicStandings).mockResolvedValue({
      league: { name: "Test League" },
      last_updated_data: null,
      standings: {
        results: [ENTRY, OTHER].map((entry) => ({
          entry,
          entry_name: `Team ${entry}`,
          player_name: `Manager ${entry}`,
          rank: 1,
          last_rank: 1,
          event_total: 0,
          total: 0,
        })),
      },
    } satisfies LeagueStandings);
    vi.mocked(client.entryTransfers).mockImplementation(async (entry: number): Promise<EntryTransfer[]> =>
      entry === ENTRY
        ? [
            { element_in: 426, element_in_cost: 120, element_out: 8, element_out_cost: 56, entry, event: 2, time: "" },
            { element_in: 1, element_in_cost: 60, element_out: 2, element_out_cost: 45, entry, event: 1, time: "" },
          ]
        : []
    );
  });

  it("joins this gameweek's transfers to names, clubs, prices and live points", async () => {
    const feed = await getTransferFeed(2);
    expect(feed.selectedGameweek).toBe(2);
    expect(feed.rows).toHaveLength(1);
    const [only] = feed.rows;
    expect(only).toMatchObject({
      entry: ENTRY,
      managerName: `Manager ${ENTRY}`,
      event: 2,
      playerInPoints: 23,
      playerOutPoints: 11,
      playerInYetToPlay: true,
      playerOutYetToPlay: false,
      hitCost: 0,
      activeChip: "bboost",
    });
    expect(only.playerIn).toMatchObject({ name: "B.Fernandes", teamShortName: "MUN", price: 120, elementType: 3 });
    expect(only.playerOut).toMatchObject({ name: "Calafiori", teamShortName: "ARS" });
    expect(transferGain(only)).toBe(12);
  });

  it("narrows to one manager and returns no rows for a manager outside the filter", async () => {
    expect((await getTransferFeed(2, OTHER)).rows).toEqual([]);
    expect((await getTransferFeed(2, 999)).rows).toEqual([]);
  });
});
