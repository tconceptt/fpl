import { describe, expect, it } from "vitest";
import { midseasonAnnouncement, midseasonCorrection } from "@/services/midseason";
import { midseasonPrizeFacts } from "@/services/ai-facts";
import type { ManagerSnapshot } from "@/services/league";

const prize = { gameweek: 19, amountBirr: 10_000 };
const amy = { name: "Amy", total: 1150 };
const ben = { name: "Ben", total: 1140 };

describe("midseasonAnnouncement", () => {
  it("congratulates the leader, only in the prize gameweek", () => {
    const text = midseasonAnnouncement(19, [ben, amy], prize)!;
    expect(text).toContain("Congratulations Amy!");
    expect(text).toContain("10,000 birr");
    expect(text).toContain("1150 points");
    expect(midseasonAnnouncement(18, [ben, amy], prize)).toBeNull();
    expect(midseasonAnnouncement(20, [ben, amy], prize)).toBeNull();
    expect(midseasonAnnouncement(19, [ben, amy], null)).toBeNull();
  });

  it("names everyone in a tie", () => {
    const text = midseasonAnnouncement(19, [{ ...ben, total: 1150 }, amy], prize)!;
    expect(text).toContain("Amy and Ben");
    expect(text).toContain("tied");
  });
});

describe("midseasonCorrection", () => {
  it("speaks up only when the final totals change who gets it", () => {
    expect(midseasonCorrection(19, [amy, ben], [{ ...amy, total: 1149 }, ben], prize)).toBeNull();
    expect(midseasonCorrection(19, [amy, ben], [{ ...amy, total: 1139 }, ben], prize)).toContain("now goes to Ben (was Amy)");
    expect(midseasonCorrection(18, [amy, ben], [{ ...amy, total: 1139 }, ben], prize)).toBeNull();
  });
});

describe("midseasonPrizeFacts", () => {
  const manager = (player_name: string, points: number[]) =>
    ({ player_name, history: points.map((p, i) => ({ event: 18 + i, points: p, event_transfers_cost: 0 })) }) as unknown as ManagerSnapshot;
  const managers = [manager("Amy", [60, 40, 10]), manager("Ben", [50, 45, 99])];

  it("is open until the gameweek settles, then goes by the totals at that point", () => {
    expect(midseasonPrizeFacts(managers, new Set([18]), 18)).toMatchObject({ decided: false, wonBy: null, fullGameweeksLeftBeforeItIsDecided: 1 });
    // Ben overtakes Amy in gameweek 20, too late.
    expect(midseasonPrizeFacts(managers, new Set([18, 19, 20]), 20)).toMatchObject({ decided: true, wonBy: ["Amy"], fullGameweeksLeftBeforeItIsDecided: 0 });
  });
});
