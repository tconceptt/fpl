import { describe, expect, it } from "vitest";
import { decideTick, diffScores, formatScoreChanges, isLastGameweekOfMonth } from "@/services/tick";
import bootstrapSlim from "./fixtures/bootstrap-slim.json";
import fixturesGw3 from "./fixtures/fixtures-gw3.json";
import type { Fixture, SlimBootstrap } from "@/lib/fpl/types";

const bootstrap = bootstrapSlim as unknown as SlimBootstrap;
const gw3Fixtures = fixturesGw3 as unknown as Fixture[];
const nextEvent = bootstrap.events.find((e) => e.is_next)!; // GW3, deadline 2026-09-04T17:30:00Z
const currentEvent = bootstrap.events.find((e) => e.is_current)!; // GW2, finished and checked
const events = bootstrap.events;

describe("decideTick reminder", () => {
  it("is not due more than 30 minutes before the deadline", () => {
    const now = new Date("2026-09-04T16:59:00Z");
    expect(decideTick({ now, nextEvent, currentEvent, fixtures: [], events }).reminder).toBeNull();
  });

  it("is due inside the last 30 minutes, with the minutes left", () => {
    const now = new Date("2026-09-04T17:04:30Z");
    const { reminder } = decideTick({ now, nextEvent, currentEvent, fixtures: [], events });
    expect(reminder).toEqual({ gw: 3, deadline: new Date("2026-09-04T17:30:00Z"), minutesLeft: 25 });
  });

  it("is skipped rather than sent late once the deadline has passed", () => {
    const now = new Date("2026-09-04T17:30:01Z");
    expect(decideTick({ now, nextEvent, currentEvent, fixtures: [], events }).reminder).toBeNull();
  });

  it("is not due when there is no next event", () => {
    const now = new Date("2026-09-04T17:20:00Z");
    expect(decideTick({ now, nextEvent: undefined, currentEvent, fixtures: [], events }).reminder).toBeNull();
  });
});

describe("decideTick recap", () => {
  const now = new Date("2026-09-06T18:00:00Z");
  const unchecked = { id: 3, finished: false, data_checked: false };

  it("waits while any fixture is still to be played", () => {
    // The GW3 fixture file was captured before kickoff: nothing has started.
    expect(decideTick({ now, nextEvent: undefined, currentEvent: unchecked, fixtures: gw3Fixtures, events }).recap).toBeNull();
    const oneLeft = gw3Fixtures.map((f, i) => ({ ...f, finished_provisional: i !== 0 }));
    expect(decideTick({ now, nextEvent: undefined, currentEvent: unchecked, fixtures: oneLeft, events }).recap).toBeNull();
  });

  it("fires at the final whistle of the last fixture, on provisional bonus", () => {
    const allDone = gw3Fixtures.map((f) => ({ ...f, finished_provisional: true, finished: false }));
    expect(decideTick({ now, nextEvent: undefined, currentEvent: unchecked, fixtures: allDone, events }).recap).toEqual({ gw: 3 });
  });

  it("never recaps a gameweek FPL has already checked", () => {
    const allDone = gw3Fixtures.map((f) => ({ ...f, finished_provisional: true, finished: true }));
    expect(decideTick({ now, nextEvent: undefined, currentEvent, fixtures: allDone, events }).recap).toBeNull();
  });

  it("needs at least one fixture in the event", () => {
    expect(decideTick({ now, nextEvent: undefined, currentEvent: unchecked, fixtures: [], events }).recap).toBeNull();
  });
});

describe("decideTick month award", () => {
  const now = new Date("2026-09-20T18:00:00Z");
  const allDone = gw3Fixtures.map((f) => ({ ...f, finished_provisional: true, finished: false }));

  it("knows the last gameweek of each EAT month", () => {
    // August: GW1–2. September: GW3–5. October: GW6–9.
    expect(isLastGameweekOfMonth(events, 2)).toBe(true);
    expect(isLastGameweekOfMonth(events, 3)).toBe(false);
    expect(isLastGameweekOfMonth(events, 5)).toBe(true);
    expect(isLastGameweekOfMonth(events, 99)).toBe(false);
  });

  it("is due with the recap at the final whistle of the month's last gameweek", () => {
    const gw5 = { id: 5, finished: false, data_checked: false };
    const decision = decideTick({ now, nextEvent: undefined, currentEvent: gw5, fixtures: allDone, events });
    expect(decision.recap).toEqual({ gw: 5 });
    expect(decision.monthAward).toEqual({ gw: 5, month: "2026-09" });
  });

  it("is not due at the end of a mid-month gameweek", () => {
    const gw4 = { id: 4, finished: false, data_checked: false };
    const decision = decideTick({ now, nextEvent: undefined, currentEvent: gw4, fixtures: allDone, events });
    expect(decision.recap).toEqual({ gw: 4 });
    expect(decision.monthAward).toBeNull();
  });

  it("waits while the last gameweek is still being played", () => {
    const gw5 = { id: 5, finished: false, data_checked: false };
    expect(decideTick({ now, nextEvent: undefined, currentEvent: gw5, fixtures: gw3Fixtures, events }).monthAward).toBeNull();
  });

  it("stays due once FPL has checked the gameweek, unlike the recap", () => {
    const gw5 = { id: 5, finished: true, data_checked: true };
    const decision = decideTick({ now, nextEvent: undefined, currentEvent: gw5, fixtures: [], events });
    expect(decision.recap).toBeNull();
    expect(decision.monthAward).toEqual({ gw: 5, month: "2026-09" });
  });
});

describe("score check", () => {
  const stored = {
    "1": { player_name: "Amy", entry_name: "A", net_points: 113 },
    "2": { player_name: "Bob", entry_name: "B", net_points: 102 },
    "3": { player_name: "Cy", entry_name: "C", net_points: 80 },
  };

  it("finds nothing when FPL agrees, so nothing is posted", () => {
    const diff = diffScores(stored, new Map([[1, 113], [2, 102], [3, 80]]));
    expect(diff.changes).toEqual([]);
    expect(formatScoreChanges(4, diff)).toBeNull();
  });

  it("lists every changed score and calls out a new winner", () => {
    const diff = diffScores(stored, new Map([[1, 100], [2, 102], [3, 81]]));
    expect(diff.changes.map((c) => c.player_name)).toEqual(["Amy", "Cy"]);
    const text = formatScoreChanges(4, diff)!;
    expect(text).toContain("2 scores changed");
    expect(text).toContain("Amy: 113 → <b>100</b> (−13)");
    expect(text).toContain("Cy: 80 → <b>81</b> (+1)");
    expect(text).toContain("winner is now <b>Bob</b> (was Amy)");
  });

  it("does not mention the winner when the lead is unchanged, and ignores managers FPL has no row for", () => {
    const diff = diffScores(stored, new Map([[1, 111], [2, 102]]));
    expect(diff.changes).toHaveLength(1);
    expect(formatScoreChanges(4, diff)).not.toContain("winner");
  });
});
