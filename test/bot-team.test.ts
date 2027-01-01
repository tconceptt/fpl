import { beforeEach, describe, expect, it } from "vitest";
import { resetMemoryClaims } from "@/lib/bot-state";
import type { BootstrapEvent, BootstrapPlayer, Fixture, LiveGameweekData } from "@/lib/fpl/types";
import { buildLevelTable, carryOver, formatBotLineup, formatBotTeam, levelPlace, ordinal, resolveWeek, startedWeeks, toWeek, type BotTeamView, type BotWeek } from "@/services/bot-team";
import {
  SQUAD_BUDGET,
  WEEK_WEIGHTS,
  buildSquad,
  chipIsWorthIt,
  lineup,
  nextFreeTransfers,
  predictedPoints,
  replaceUnavailable,
  sellPrice,
  squadProblem,
  squadValue,
  transferPlans,
  type Candidate,
} from "@/services/bot-team-plan";
import { sumPicks, buildLivePointsMap } from "@/services/fpl-live";

beforeEach(() => resetMemoryClaims());

/** 20 clubs with 1 keeper, 2 defenders, 2 midfielders and 1 forward each; dearer is better, with some bargains. */
function makePool(): Candidate[] {
  const pool: Candidate[] = [];
  let id = 1;
  for (let club = 1; club <= 20; club++) {
    for (const type of [0, 1, 1, 2, 2, 3]) {
      const price = 40 + ((id * 17) % (type < 2 ? 25 : 80));
      const points = Math.round((price / 18 + ((id * 7) % 10) / 5) * 10) / 10;
      pool.push({ id, name: `P${id}`, type, club, price, weeks: WEEK_WEIGHTS.map(() => points), out: false });
      id++;
    }
  }
  return pool;
}

/** The best squad from `makePool()`, worked out once per chip: the search is the slow part. */
const built = new Map<string | null, Candidate[]>();
function bestSquad(chip: "bboost" | null): Candidate[] {
  if (!built.has(chip)) built.set(chip, buildSquad(makePool(), SQUAD_BUDGET, chip));
  return [...built.get(chip)!];
}

const cost = (squad: Candidate[]) => squad.reduce((sum, p) => sum + p.price, 0);
const NOW = new Date("2027-01-01T17:00:00Z");

function firstWeek(chip: "bboost" | null = null): BotWeek {
  const squad = bestSquad(chip);
  return toWeek(19, null, { squad, ins: [], outs: [], chip, hit: 0, predicted: predictedPoints(squad, chip), value: 0 }, undefined, null, NOW);
}

describe("building a squad", () => {
  it("is legal, affordable and the same every time", () => {
    const squad = bestSquad(null);
    expect(squadProblem(squad)).toBeNull();
    expect(cost(squad)).toBeLessThanOrEqual(SQUAD_BUDGET);
    expect(buildSquad(makePool(), SQUAD_BUDGET, null)).toEqual(squad);
  });

  it("spends on the bench when Bench Boost counts it", () => {
    const boosted = bestSquad("bboost");
    const plain = bestSquad(null);
    expect(predictedPoints(boosted, "bboost")).toBeGreaterThan(predictedPoints(plain, "bboost"));
    expect(squadValue(plain, null)).toBeGreaterThanOrEqual(squadValue(boosted, null));
  });

  it("never picks someone who is out", () => {
    const pool = makePool();
    const star = bestSquad(null)[0];
    const without = buildSquad(pool.map((p) => (p.id === star.id ? { ...p, out: true } : p)), SQUAD_BUDGET, null);
    expect(without.some((p) => p.id === star.id)).toBe(false);
  });

  it("takes only one player from a weaker club", () => {
    const weaker = new Set(bestSquad(null).map((p) => p.club).filter((club, i, all) => all.indexOf(club) !== i));
    expect(weaker.size).toBeGreaterThan(0);
    const squad = buildSquad(makePool().map((p) => ({ ...p, weaker: weaker.has(p.club) })), SQUAD_BUDGET, null);
    for (const club of weaker) expect(squad.filter((p) => p.club === club).length).toBeLessThanOrEqual(1);
    expect(squadProblem(squad)).toBeNull();
  });

  it("names what is wrong with an illegal squad", () => {
    const squad = bestSquad(null);
    expect(squadProblem([...squad.slice(0, 14), squad[0]])).toMatch(/fifteen different/);
    expect(squadProblem(squad.map((p) => ({ ...p, club: 1 })))).toMatch(/three from one club/);
  });
});

describe("the line-up", () => {
  it("is a legal eleven with the spare goalkeeper in twelfth place", () => {
    const squad = bestSquad(null);
    const type = new Map(squad.map((p) => [p.id, p.type]));
    const picks = lineup(squad, null);
    const counts = [0, 0, 0, 0];
    for (const p of picks.slice(0, 11)) counts[type.get(p.element)!]++;
    expect(counts[0]).toBe(1);
    expect(counts[1]).toBeGreaterThanOrEqual(3);
    expect(counts[2]).toBeGreaterThanOrEqual(2);
    expect(counts[3]).toBeGreaterThanOrEqual(1);
    expect(type.get(picks[11].element)).toBe(0);
    expect(picks.map((p) => p.position)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(picks.filter((p) => p.is_captain)).toHaveLength(1);
    expect(picks.filter((p) => p.is_vice_captain)).toHaveLength(1);
  });

  it("matches the predicted total, whatever the chip", () => {
    const squad = bestSquad(null);
    const points = new Map(squad.map((p) => [p.id, p.weeks[0]]));
    for (const chip of [null, "bboost", "3xc"] as const) {
      const total = lineup(squad, chip).reduce((sum, p) => sum + points.get(p.element)! * p.multiplier, 0);
      expect(total).toBeCloseTo(predictedPoints(squad, chip), 6);
    }
  });

  it("takes the chosen captain", () => {
    const squad = bestSquad(null);
    const other = lineup(squad, null).find((p) => p.is_vice_captain)!.element;
    expect(lineup(squad, null, other).find((p) => p.is_captain)!.element).toBe(other);
  });
});

describe("money and free transfers", () => {
  it("keeps half of a profit, rounded down, and takes a loss in full", () => {
    expect(sellPrice(50, 53)).toBe(51);
    expect(sellPrice(50, 54)).toBe(52);
    expect(sellPrice(50, 47)).toBe(47);
  });

  it("saves up to five free transfers, and a Wildcard or Free Hit leaves them alone", () => {
    expect(nextFreeTransfers(1, 0, null)).toBe(2);
    expect(nextFreeTransfers(5, 0, null)).toBe(5);
    expect(nextFreeTransfers(2, 2, null)).toBe(1);
    expect(nextFreeTransfers(1, 3, null)).toBe(1);
    expect(nextFreeTransfers(3, 11, "wildcard")).toBe(3);
  });
});

describe("weekly transfers", () => {
  it("replaces an injured star, within the bank, and pays for extra moves", () => {
    const pool = makePool();
    const week = firstWeek();
    const hurt = week.picks.find((p) => p.is_captain)!.element;
    const now = pool.map((p) => (p.id === hurt ? { ...p, out: true, weeks: WEEK_WEIGHTS.map(() => 0) } : p));
    const plans = transferPlans(week, now);
    expect(plans[0].outs.map((p) => p.id)).toContain(hurt);
    for (const plan of plans) {
      expect(squadProblem(plan.squad)).toBeNull();
      expect(plan.hit).toBe(4 * Math.max(0, plan.ins.length - 1));
      const saved = toWeek(20, week, plan, undefined, null, NOW);
      expect(saved.bank).toBeGreaterThanOrEqual(0);
      expect(saved.transfers).toHaveLength(plan.ins.length);
    }
  });

  it("does nothing when nothing is worth it", () => {
    expect(transferPlans(firstWeek(), makePool())[0].ins).toHaveLength(0);
  });

  it("uses saved transfers without a hit", () => {
    const pool = makePool();
    const week = { ...firstWeek(), freeTransfers: 3 };
    const hurt = new Set(week.picks.slice(1, 4).map((p) => p.element));
    const now = pool.map((p) => (hurt.has(p.id) ? { ...p, out: true, weeks: WEEK_WEIGHTS.map(() => 0) } : p));
    const three = transferPlans(week, now).find((p) => p.ins.length === 3)!;
    expect(three.hit).toBe(0);
    expect(new Set(three.outs.map((p) => p.id))).toEqual(hurt);
    expect(toWeek(20, week, three, undefined, null, NOW).bank).toBeGreaterThanOrEqual(0);
  });

  it("gives the squad and bank back after a Free Hit", () => {
    const pool = makePool();
    const week = firstWeek();
    const other = buildSquad(pool.filter((p) => !week.squad.some((o) => o.id === p.id)), 900, null);
    const byId = new Map(pool.map((p) => [p.id, p]));
    const plan = { squad: other, ins: other, outs: week.squad.map((o) => byId.get(o.id)!), chip: "freehit", hit: 0, predicted: 50, value: 0 };
    const played = toWeek(20, week, plan, undefined, null, NOW);
    expect(played.squad).toEqual(week.squad);
    expect(played.bank).toBe(week.bank);
    expect(new Set(played.picks.map((p) => p.element))).toEqual(new Set(other.map((p) => p.id)));
    const [next] = carryOver([week, played], 21, NOW);
    expect(next.picks.map((p) => p.element)).toEqual(week.picks.map((p) => p.element));
  });

  it("refuses a squad it can't afford", () => {
    const squad = bestSquad(null).map((p) => ({ ...p, price: p.price + 50 }));
    expect(() => toWeek(19, null, { squad, ins: [], outs: [], chip: null, hit: 0, predicted: 0, value: 0 }, undefined, null, NOW)).toThrow(/afford/);
  });

  it("swaps out only the player who was ruled out", () => {
    const pool = makePool();
    const squad = bestSquad("bboost");
    const now = pool.map((p) => (p.id === squad[3].id ? { ...p, out: true, weeks: WEEK_WEIGHTS.map(() => 0) } : p));
    const byId = new Map(now.map((p) => [p.id, p]));
    const next = replaceUnavailable(squad.map((p) => byId.get(p.id)!), now, SQUAD_BUDGET, "bboost");
    expect(squadProblem(next)).toBeNull();
    expect(cost(next)).toBeLessThanOrEqual(SQUAD_BUDGET);
    expect(next.filter((p) => !squad.some((s) => s.id === p.id))).toHaveLength(1);
    expect(next.some((p) => p.id === squad[3].id)).toBe(false);
  });
});

describe("chips", () => {
  const window = { stopEvent: 38 };
  it("waits for a big gain, lowers the bar near the end, and never lets one expire", () => {
    expect(chipIsWorthIt("bboost", 12, 22, window, 4)).toBe(false);
    expect(chipIsWorthIt("bboost", 18, 22, window, 4)).toBe(true);
    expect(chipIsWorthIt("bboost", 12, 35, window, 1)).toBe(true);
    expect(chipIsWorthIt("bboost", 3, 37, window, 2)).toBe(true);
    expect(chipIsWorthIt("freehit", -1, 38, window, 1)).toBe(false);
  });
});

describe("weeks", () => {
  const events = [19, 20, 21].map((id) => ({ id, deadline_time: `2027-01-0${id - 18}T18:00:00Z` })) as BootstrapEvent[];

  it("keeps a team secret until its deadline", () => {
    const week = firstWeek();
    expect(startedWeeks([week], events, new Date("2027-01-01T17:59:59Z"))).toEqual([]);
    expect(startedWeeks([week], events, new Date("2027-01-01T18:00:00Z"))).toEqual([week]);
  });

  it("plays the same team on when a week was missed, without the chip", () => {
    const week = firstWeek("bboost");
    const added = carryOver([week], 21, NOW);
    expect(added.map((w) => w.gw)).toEqual([20, 21]);
    expect(added[1].chip).toBeNull();
    expect(added[1].freeTransfers).toBe(3);
    expect(added[1].picks.filter((p) => p.multiplier === 0)).toHaveLength(4);
    expect(carryOver([week], 19, NOW)).toEqual([]);
  });
});

describe("scoring", () => {
  function setup(chip: "bboost" | null) {
    const pool = makePool();
    const week = firstWeek(chip);
    const players = new Map(pool.map((p) => [p.id, { id: p.id, team: p.club, element_type: p.type + 1, web_name: p.name } as BootstrapPlayer]));
    const fixtures = Array.from({ length: 10 }, (_, i) => ({ id: i, team_h: i * 2 + 1, team_a: i * 2 + 2, started: true, finished: true }) as Fixture);
    // Everyone scores 2, except the absent, who didn't play.
    const live = (absent: number[]): LiveGameweekData => ({
      elements: pool.map((p) => ({ id: p.id, explain: [], stats: { minutes: absent.includes(p.id) ? 0 : 90, total_points: absent.includes(p.id) ? 0 : 2, bonus: 0, bps: 0 } })),
    });
    const score = (absent: number[]) => {
      const resolved = resolveWeek(week, live(absent), fixtures, players);
      return { resolved, points: sumPicks(resolved.picks, buildLivePointsMap(live(absent))) };
    };
    return { week, score };
  }

  it("counts eleven players and the captain twice", () => {
    expect(setup(null).score([]).points).toBe(24);
  });

  it("counts all fifteen on Bench Boost", () => {
    expect(setup("bboost").score([]).points).toBe(32);
  });

  it("brings on a substitute and hands the armband to the vice-captain", () => {
    const { week, score } = setup(null);
    const captain = week.picks.find((p) => p.is_captain)!.element;
    const { resolved, points } = score([captain]);
    expect(points).toBe(24);
    expect(resolved.automatic_subs).toHaveLength(1);
    expect(resolved.picks.find((p) => p.element === captain)!.position).toBeGreaterThan(11);
    expect(resolved.picks.map((p) => p.position)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(week.picks.find((p) => p.element === captain)!.position).toBeLessThanOrEqual(11);
  });
});

describe("the level table and messages", () => {
  const manager = (entry: number, total: number, before: number) => ({ entry, entry_name: `T${entry}`, player_name: `M${entry}`, total_points: total, history: [{ event: 18, total_points: before }] });
  const snapshot = { managers: [manager(1, 1210, 1154), manager(2, 1100, 1030)] } as never;

  it("starts everyone at the bot's first gameweek", () => {
    const table = buildLevelTable(snapshot, 19, 60);
    expect(table.map((r) => [r.name, r.points])).toEqual([["T2", 70], ["Shapata", 60], ["T1", 56]]);
    expect(levelPlace(table)).toBe(2);
    expect([1, 2, 3, 4, 11, 12, 21].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "21st"]);
  });

  it("shows picks without points at the reveal, and escapes names", () => {
    const player = (id: number, position: number, elementType: number) => ({ id, name: `A&${id}`, position, elementType, multiplier: position === 11 ? 2 : 1, isCaptain: position === 11, isViceCaptain: false, total: 7, rawTotal: 7 });
    const view = {
      teamName: "Shapata", gw: 19, since: 19, chip: "bboost", netPoints: 60, hit: 0, total: 60, playersToStart: 3, predicted: 78.9, reason: "Fifteen starters.",
      transfers: [], beat: 1, managers: 2, levelTable: buildLevelTable(snapshot, 19, 60), players: [player(1, 1, 1), player(2, 11, 4), player(3, 12, 1)],
    } as unknown as BotTeamView;
    const reveal = formatBotLineup(view);
    expect(reveal).toContain("My team for GW19");
    expect(reveal).toContain("<b>FWD</b> A&amp;2 (C)\n");
    expect(reveal).toContain("Bench Boost");
    expect(reveal).not.toContain("60");
    expect(formatBotTeam(view)).toContain("60 pts (3 still to play)");
    expect(formatBotTeam(view)).toContain("2nd of 3");
  });
});
