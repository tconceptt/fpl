import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Fixture, H2HStandings, LeagueStandings, LiveGameweekData, SlimBootstrap, TeamDetails, TeamHistory } from "@/lib/fpl/types";
import bootstrapSlim from "./fixtures/bootstrap-slim.json";
import fixturesGw3 from "./fixtures/fixtures-gw3.json";
import historyFixture from "./fixtures/history.json";
import liveGw2 from "./fixtures/live-gw2.json";
import picksGw2 from "./fixtures/picks-gw2-bboost.json";

vi.mock("@/lib/fpl/client", () => ({
  bootstrap: vi.fn(),
  classicStandings: vi.fn(),
  fixtures: vi.fn(),
  live: vi.fn(),
  picks: vi.fn(),
  history: vi.fn(),
  h2hStandings: vi.fn(),
  eventStatus: vi.fn(),
  FplNotFoundError: class FplNotFoundError extends Error {},
}));

import * as client from "@/lib/fpl/client";
import { getState, resetMemoryClaims, setState } from "@/lib/bot-state";
import { cached, cachedMany } from "@/lib/fpl/cache";
import { dataAsOf, withOldCopies } from "@/lib/fpl/old-copies";
import { dataAgeNote } from "@/services/ai-ask";
import { handleBotCommand } from "@/services/bot";
import { getOwnTeam, tickBotTeam, type BotWeek } from "@/services/bot-team";

const MINUTE = 60_000;
const START = new Date("2026-09-03T12:00:00Z");
const down = () => Promise.reject(new Error("FPL API 503"));
const hangs = () => new Promise<never>(() => {});

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("old copies in the cache", () => {
  it("are used only where allowed, and say how old they are", async () => {
    await cached("t1", 60, async () => "old");
    vi.advanceTimersByTime(10 * MINUTE);

    await expect(cached("t1", 60, down)).rejects.toThrow("503");
    await withOldCopies(async () => {
      expect(await cached("t1", 60, down)).toBe("old");
      expect(dataAsOf()).toEqual(START);
    });
    expect(dataAsOf()).toBeNull();
  });

  it("give way to fresh data when FPL answers", async () => {
    await cached("t2", 60, async () => "old");
    vi.advanceTimersByTime(2 * MINUTE);
    await withOldCopies(async () => {
      expect(await cached("t2", 60, async () => "new")).toBe("new");
      expect(dataAsOf()).toBeNull();
    });
  });

  it("step in when FPL hangs, and then without waiting again", async () => {
    await cached("t3", 60, async () => "a");
    await cached("t4", 60, async () => "b");
    vi.advanceTimersByTime(2 * MINUTE);
    await withOldCopies(async () => {
      const first = cached("t3", 60, hangs);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await first).toBe("a");
      const second = vi.fn(hangs);
      expect(await cached("t4", 60, second)).toBe("b");
      expect(second).not.toHaveBeenCalled();
    });
  });

  it("are not used for a 404, which is an answer", async () => {
    await cached("t5", 60, async () => "old");
    vi.advanceTimersByTime(2 * MINUTE);
    await withOldCopies(async () => {
      await expect(cached("t5", 60, () => Promise.reject(new client.FplNotFoundError("x")))).rejects.toThrow(client.FplNotFoundError);
    });
  });

  it("don't count final data as out of date", async () => {
    await cached("t6", 24 * 60 * 60, async () => "final");
    vi.advanceTimersByTime(3 * 24 * 60 * MINUTE);
    await withOldCopies(async () => {
      expect(await cached("t6", 24 * 60 * 60, down)).toBe("final");
      expect(dataAsOf()).toBeNull();
    });
  });

  it("don't take another site's failure for FPL's", async () => {
    await cached("t7", 60, async () => "old");
    vi.advanceTimersByTime(2 * MINUTE);
    await withOldCopies(async () => {
      await expect(cached("t8", 60, down, { fromFpl: false })).rejects.toThrow();
      expect(await cached("t7", 60, async () => "new")).toBe("new");
    });
  });

  it("fill the gaps in a batch, whether it fails whole or in part", async () => {
    await cachedMany("m1 m2".split(" "), 60, async (keys) => new Map(keys.map((k) => [k, `old ${k}`])));
    vi.advanceTimersByTime(2 * MINUTE);
    const partly = async () => new Map([["m1", "new m1"]]);
    await withOldCopies(async () => {
      expect([...(await cachedMany<string>(["m1", "m2", "m3"], 60, partly)).values()]).toEqual(["new m1", "old m2", undefined]);
      expect(dataAsOf()).toEqual(START);
    });
    vi.advanceTimersByTime(2 * MINUTE);
    await withOldCopies(async () => {
      expect([...(await cachedMany<string>(["m1", "m2"], 60, down)).values()]).toEqual(["new m1", "old m2"]);
    });
    // Without permission a gap stays a gap.
    expect((await cachedMany<string>(["m1"], 60, async () => new Map())).get("m1")).toBeUndefined();
  });
});

describe("the bot while FPL is down", () => {
  // GW2 is the current gameweek and GW3's deadline is on 4 September at 17:30 UTC.
  const bootstrap = bootstrapSlim as unknown as SlimBootstrap;
  const ids = bootstrap.elements.slice(0, 15).map((p) => p.id);
  const week: BotWeek = {
    gw: 3,
    chip: "bboost",
    picks: ids.map((element, i) => ({ element, position: i + 1, multiplier: i === 1 ? 2 : 1, is_captain: i === 1, is_vice_captain: i === 2 })),
    squad: ids.map((id) => ({ id, paid: 50 })),
    bank: 0,
    freeTransfers: 1,
    transfers: [],
    hit: 0,
    predicted: 61.2,
    reason: "Everyone starts.",
    decidedAt: START.toISOString(),
  };
  const botteam = () => handleBotCommand({ command: "botteam", arg: null });

  beforeEach(async () => {
    resetMemoryClaims();
    vi.stubEnv("FPL_LEAGUE_ID", "1");
    vi.mocked(client.bootstrap).mockResolvedValue(bootstrap);
    vi.mocked(client.eventStatus).mockResolvedValue([]);
    vi.mocked(client.classicStandings).mockResolvedValue({
      league: { name: "Qitawrari" },
      standings: { results: [{ entry: 7, entry_name: "Amy FC", player_name: "Amy" }] },
    } as unknown as LeagueStandings);
    vi.mocked(client.h2hStandings).mockResolvedValue(null as unknown as H2HStandings);
    vi.mocked(client.history).mockResolvedValue(historyFixture as unknown as TeamHistory);
    vi.mocked(client.picks).mockResolvedValue(picksGw2 as unknown as TeamDetails);
    vi.mocked(client.live).mockResolvedValue(liveGw2 as unknown as LiveGameweekData);
    vi.mocked(client.fixtures).mockResolvedValue(fixturesGw3 as unknown as Fixture[]);
    await setState(`team:${new Date(bootstrap.events[0].deadline_time).getUTCFullYear()}`, [week], 7 * 24 * 60 * 60);
  });
  afterEach(() => vi.unstubAllEnvs());

  function fplGoesDown() {
    for (const fn of Object.values(client)) if (vi.isMockFunction(fn)) fn.mockReset().mockImplementation(down);
  }

  it("still gives the table, with its age", async () => {
    const before = await handleBotCommand({ command: "table", arg: null });
    expect(before).toContain("Amy FC");
    expect(before).not.toContain("FPL is down");
    fplGoesDown();
    vi.advanceTimersByTime(60 * MINUTE);
    const after = await handleBotCommand({ command: "table", arg: null });
    expect(after).toBe(`${before}\n\n<i>FPL is down right now, so this is from Thu 3 Sep, 3:00 PM.</i>`);
  });

  it("keeps its team secret until the deadline and shows it from then on, before FPL opens the gameweek", async () => {
    await botteam();
    fplGoesDown();
    vi.setSystemTime(new Date("2026-09-04T17:29:00Z"));
    const secret = await botteam();
    expect(secret).toContain("My GW3 team is picked");
    expect(secret).not.toContain("Everyone starts.");

    vi.setSystemTime(new Date("2026-09-04T17:31:00Z"));
    const shown = await botteam();
    expect(shown).toContain("My team for GW3");
    expect(shown).toContain("Bench Boost");
    expect(shown).toContain("Everyone starts.");
    expect(shown).toContain("No points yet");
    expect(shown).not.toContain("FPL is down");
  });

  it("hands over to the scored team once the gameweek is open", async () => {
    const opened = { ...bootstrap, events: bootstrap.events.map((e) => ({ ...e, is_current: e.id === 3, is_next: e.id === 4 })) };
    vi.setSystemTime(new Date("2026-09-04T19:00:00Z"));
    vi.mocked(client.bootstrap).mockResolvedValue(opened);
    const { scored, picks } = await getOwnTeam();
    expect(scored?.gw).toBe(3);
    expect(picks?.gw).toBe(3);
  });

  it("needs nothing from FPL for its own team, not even an old copy", async () => {
    // The tick adds names and the deadline to a team saved without them.
    await tickBotTeam(bootstrap, new Date(), 1_000);
    const [saved] = (await getState<BotWeek[]>("team:2026"))!;
    expect(saved.deadline).toBe(bootstrap.events.find((e) => e.id === 3)!.deadline_time);
    expect(Object.keys(saved.players!)).toHaveLength(15);

    fplGoesDown();
    vi.setSystemTime(new Date("2026-10-20T12:00:00Z")); // long after every copy has gone
    await setState("team:2026", [saved], 24 * 60 * 60);
    const shown = await botteam();
    expect(shown).toContain("My team for GW3");
    expect(shown).toContain(`${bootstrap.elements[1].web_name} (C)`);
    expect(shown).toContain("FPL is down right now, so I can't see the points.");
    expect(shown).not.toContain("Unknown");
    await expect(handleBotCommand({ command: "table", arg: null })).rejects.toThrow("503");
  });
});

describe("dataAgeNote", () => {
  it("says nothing while FPL is up", () => {
    expect(dataAgeNote(null)).toBe("");
    expect(dataAgeNote(START)).toContain("Thu 3 Sep, 3:00 PM");
  });
});
