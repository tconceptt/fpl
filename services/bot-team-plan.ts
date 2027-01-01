/**
 * The bot's own team, the thinking half: what a squad is worth over the next
 * few gameweeks, the best squad money can buy, and the best legal transfers.
 * Pure functions; services/bot-team.ts loads, saves and scores.
 *
 * The next gameweek is mostly published predictions (services/predictions.ts),
 * which know the team news. They stop there, so later weeks are the app's own
 * forecast from underlying numbers (services/underlying.ts), and count less.
 *
 * Money is in tenths of a million, as in the FPL API.
 */

import type { Outlook, Position } from "@/services/advice";
import type { ChipWindow } from "@/lib/chips";

/** Gameweeks looked at, and how much each counts. */
export const WEEK_WEIGHTS = [1, 0.85, 0.72, 0.61, 0.52, 0.44];
export const SQUAD_BUDGET = 1000;
const MAX_PER_CLUB = 3;
/** The bot's own rule: cheap players from a struggling club look like value one by one, and sink together. */
const MAX_PER_WEAKER_CLUB = 1;
const MAX_FREE_TRANSFERS = 5;
const HIT = 4;
/** A bench player scores only when a starter doesn't play; the spare goalkeeper hardly ever. */
const BENCH_SHARE = 0.12;
const SPARE_KEEPER_SHARE = 0.03;
/** What keeping a free transfer for later is worth, so the bot doesn't churn for a fraction of a point. */
const SAVED_TRANSFER_VALUE = 1.5;

const TYPES: Record<Position, number> = { goalkeeper: 0, defender: 1, midfielder: 2, forward: 3 };
const SQUAD_SHAPE = [2, 5, 5, 3];

export interface Candidate {
  id: number;
  name: string;
  type: number;
  club: number;
  price: number;
  /** Expected points in each of the weeks in WEEK_WEIGHTS. */
  weeks: number[];
  /** From a club in the bottom half on underlying numbers: the bot buys only one. */
  weaker?: boolean;
  /** Can't play the next gameweek: injured, suspended or gone. */
  out: boolean;
}

export interface OwnedPlayer {
  id: number;
  /** What the bot paid, which decides what it gets back. */
  paid: number;
}

/** FPL keeps half of any profit, rounded down in the bot's disfavour; a loss is taken in full. */
export function sellPrice(paid: number, now: number): number {
  return now > paid ? paid + Math.floor((now - paid) / 2) : now;
}

/** How far the published predictions, which know the team news, count in the next gameweek; our own forecast is the rest. */
const PUBLISHED_SHARE = 2 / 3;
/** How far a gap between the two carries into the weeks after. */
const PUBLISHED_CARRY = 0.3;

/** `forecasts` are this app's own expected points for each week (services/underlying.ts). */
export function toCandidates(outlooks: Outlook[], forecasts: Map<number, Array<{ points: number }>>, weaker: Set<number> = new Set()): Candidate[] {
  return outlooks.map((o) => {
    const own = WEEK_WEIGHTS.map((_, week) => forecasts.get(o.id)?.[week]?.points ?? 0);
    const published = o.predicted?.points ?? 0;
    const gap = published > 0 && own[0] > 0 ? Math.min(1.5, Math.max(0.5, published / own[0])) : 1;
    return {
      id: o.id,
      name: o.name,
      type: TYPES[o.position],
      club: o.team,
      price: Math.round(o.price * 10),
      weeks: own.map((points, week) => {
        // No prediction means he isn't expected to play.
        if (week === 0) return published > 0 ? PUBLISHED_SHARE * published + (1 - PUBLISHED_SHARE) * points : 0;
        return points * (1 - PUBLISHED_CARRY + PUBLISHED_CARRY * gap);
      }),
      weaker: weaker.has(o.team),
      out: o.availability !== null && published === 0,
    };
  });
}

// --- What fifteen players are worth ---

export type LineupChip = "bboost" | "3xc" | null;

/** Scratch space for `weekParts`, which runs millions of times in a squad search. */
const byType = SQUAD_SHAPE.map(() => new Float64Array(15));
const typeCount = [0, 0, 0, 0];
const parts = { eleven: 0, captain: 0, keeper: 0, bench: 0 };

/** Starters' points, the captain's extra and the bench's points in one week. The result is reused: read it before the next call. */
function weekParts(squad: Candidate[], week: number): typeof parts {
  typeCount[0] = typeCount[1] = typeCount[2] = typeCount[3] = 0;
  let total = 0;
  let captain = 0;
  for (let i = 0; i < squad.length; i++) {
    const p = squad[i];
    const v = p.weeks[week];
    total += v;
    if (v > captain) captain = v;
    const list = byType[p.type];
    let at = typeCount[p.type]++;
    for (; at > 0 && list[at - 1] < v; at--) list[at] = list[at - 1];
    list[at] = v;
  }
  const [gk, def, mid, fwd] = byType;
  // One goalkeeper, 3-2-1 outfield, then the best four of the seven left: all but the worst three.
  let d = typeCount[1];
  let m = typeCount[2];
  let f = typeCount[3];
  let bench = 0;
  for (let n = 0; n < 3; n++) {
    const lowD = d > 3 ? def[d - 1] : Infinity;
    const lowM = m > 2 ? mid[m - 1] : Infinity;
    const lowF = f > 1 ? fwd[f - 1] : Infinity;
    if (lowD <= lowM && lowD <= lowF) {
      bench += lowD;
      d--;
    } else if (lowM <= lowF) {
      bench += lowM;
      m--;
    } else {
      bench += lowF;
      f--;
    }
  }
  parts.keeper = gk[1];
  parts.bench = bench;
  parts.captain = captain;
  parts.eleven = total - bench - gk[1];
  return parts;
}

/** Predicted points for the next gameweek with this chip, before hits. */
export function predictedPoints(squad: Candidate[], chip: LineupChip): number {
  const { eleven, captain, keeper, bench } = weekParts(squad, 0);
  return eleven + captain * (chip === "3xc" ? 2 : 1) + (chip === "bboost" ? keeper + bench : 0);
}

/** The squad's worth over the weeks ahead; `weeks` = 1 looks only at the next one (a Free Hit). */
export function squadValue(squad: Candidate[], chip: LineupChip, weeks = WEEK_WEIGHTS.length): number {
  let value = 0;
  for (let week = 0; week < weeks; week++) {
    const { eleven, captain, keeper, bench } = weekParts(squad, week);
    const boosted = week === 0 && chip === "bboost";
    value +=
      WEEK_WEIGHTS[week] *
      (eleven +
        captain * (week === 0 && chip === "3xc" ? 2 : 1) +
        bench * (boosted ? 1 : BENCH_SHARE) +
        keeper * (boosted ? 1 : SPARE_KEEPER_SHARE));
  }
  return value;
}

export interface LineupPick {
  element: number;
  position: number;
  is_captain: boolean;
  is_vice_captain: boolean;
  multiplier: number;
}

/** The fifteen in FPL order: the eleven by position, the spare goalkeeper, then the bench, best first. */
export function lineup(squad: Candidate[], chip: LineupChip, captainId?: number): LineupPick[] {
  const sorted = [...squad].sort((a, b) => b.weeks[0] - a.weeks[0] || a.id - b.id);
  const of = (type: number) => sorted.filter((p) => p.type === type);
  const eleven = new Set([of(0)[0], ...of(1).slice(0, 3), ...of(2).slice(0, 2), of(3)[0]]);
  for (const p of sorted) if (eleven.size < 11 && p.type !== 0) eleven.add(p);

  const starters = [...eleven].sort((a, b) => a.type - b.type || b.weeks[0] - a.weeks[0] || a.id - b.id);
  const bench = sorted.filter((p) => !eleven.has(p)).sort((a, b) => Number(b.type === 0) - Number(a.type === 0));
  const byPoints = sorted.filter((p) => eleven.has(p));
  const captain = byPoints.find((p) => p.id === captainId) ?? byPoints[0];
  const vice = byPoints.find((p) => p !== captain);
  return [...starters, ...bench].map((p, i) => ({
    element: p.id,
    position: i + 1,
    is_captain: p === captain,
    is_vice_captain: p === vice,
    multiplier: p === captain ? (chip === "3xc" ? 3 : 2) : i < 11 || chip === "bboost" ? 1 : 0,
  }));
}

// --- Rules ---

const price = (squad: Candidate[]) => squad.reduce((sum, p) => sum + p.price, 0);

/** Why this isn't a legal fifteen, or null when it is. */
export function squadProblem(squad: Array<Pick<Candidate, "id" | "type" | "club">>): string | null {
  if (new Set(squad.map((p) => p.id)).size !== 15 || squad.length !== 15) return "not fifteen different players";
  if (SQUAD_SHAPE.some((n, type) => squad.filter((p) => p.type === type).length !== n)) return "wrong number per position";
  const clubs = new Map<number, number>();
  for (const p of squad) clubs.set(p.club, (clubs.get(p.club) ?? 0) + 1);
  if ([...clubs.values()].some((n) => n > MAX_PER_CLUB)) return "more than three from one club";
  return null;
}

// --- Choosing players ---

const clubLimit = (p: Candidate) => (p.weaker ? MAX_PER_WEAKER_CLUB : MAX_PER_CLUB);
const worth = (p: Candidate, weeks = WEEK_WEIGHTS.length) => p.weeks.slice(0, weeks).reduce((sum, v, i) => sum + v * WEEK_WEIGHTS[i], 0);

/** Players worth considering: drop anyone with several better ones in the same position for the same money or less. */
function shortlist(pool: Candidate[], depth: number, weeks?: number): Candidate[][] {
  return SQUAD_SHAPE.map((n, type) => {
    const ranked = pool.filter((p) => p.type === type).sort((a, b) => worth(b, weeks) - worth(a, weeks) || a.price - b.price || a.id - b.id);
    const kept: Candidate[] = [];
    for (const p of ranked) if (kept.filter((k) => k.price <= p.price).length < n + depth) kept.push(p);
    return kept;
  });
}

/** Trade one or two players at a time, taking each improvement as it is found, until none is left. */
function improve(start: Candidate[], choices: Candidate[][], budget: number, value: (squad: Candidate[]) => number): Candidate[] {
  let squad = start;
  let best = value(squad);
  const step = (count: 1 | 2): boolean => {
    let found = false;
    forEachSwap(squad, choices, budget - price(squad), count, (next) => {
      const v = value(next);
      if (v <= best + 1e-9) return false;
      best = v;
      squad = next;
      found = true;
      return true;
    });
    return found;
  };
  while (step(1) || step(2));
  return squad;
}

/**
 * Every legal squad that is `count` (1 or 2) like-for-like swaps away.
 * `refund` is what a player brings in when sold, by default today's price.
 * `visit` can return true to stop.
 */
function forEachSwap(
  squad: Candidate[],
  choices: Candidate[][],
  bank: number,
  count: 1 | 2,
  visit: (squad: Candidate[], ins: Candidate[], outs: Candidate[]) => boolean | void,
  refund: (p: Candidate) => number = (p) => p.price
): void {
  const owned = new Set(squad.map((p) => p.id));
  const clubs = new Map<number, number>();
  for (const p of squad) clubs.set(p.club, (clubs.get(p.club) ?? 0) + 1);
  const room = (p: Candidate, outs: Candidate[], other?: Candidate) =>
    (clubs.get(p.club) ?? 0) - outs.filter((o) => o.club === p.club).length + (other?.club === p.club ? 1 : 0) < clubLimit(p);

  for (let i = 0; i < squad.length; i++) {
    const a = squad[i];
    for (const inA of choices[a.type]) {
      if (owned.has(inA.id)) continue;
      if (count === 1) {
        if (inA.price > bank + refund(a) || !room(inA, [a])) continue;
        const next = squad.slice();
        next[i] = inA;
        if (visit(next, [inA], [a])) return;
        continue;
      }
      for (let j = i + 1; j < squad.length; j++) {
        const b = squad[j];
        const money = bank + refund(a) + refund(b) - inA.price;
        if (money < 0 || !room(inA, [a, b])) continue;
        for (const inB of choices[b.type]) {
          if (inB.price > money || inB === inA || owned.has(inB.id) || !room(inB, [a, b], inA)) continue;
          // Two in the same position give the same squad either way round.
          if (a.type === b.type && inB.id < inA.id) continue;
          const next = squad.slice();
          next[i] = inA;
          next[j] = inB;
          if (visit(next, [inA, inB], [a, b])) return;
        }
      }
    }
  }
}

/** Tries at a better squad from a shaken-up copy of the best one, and how many players each replaces. */
const SHAKES = 20;
const SHAKEN_PLAYERS = 5;

/**
 * The best fifteen for the money, from scratch: a new team, a Wildcard or a
 * Free Hit (`weeks` = 1). Trading up one or two players at a time gets stuck
 * just short of the best squad, so the search is repeated from shaken-up
 * copies of it. The random numbers are seeded: same data, same squad.
 */
export function buildSquad(pool: Candidate[], budget: number, chip: LineupChip, weeks?: number): Candidate[] {
  const playing = pool.filter((p) => !p.out);
  const choices = shortlist(playing, 4, weeks);
  const value = (squad: Candidate[]) => squadValue(squad, chip, weeks);
  const cheapFirst = [...playing].sort((a, b) => a.price - b.price || worth(b, weeks) - worth(a, weeks) || a.id - b.id);

  const start = fillSquad([], cheapFirst);
  if (start.length !== 15 || price(start) > budget) throw new Error("No legal squad fits the budget");
  let best = improve(start, choices, budget, value);

  const random = seeded(budget);
  for (let i = 0; i < SHAKES; i++) {
    const kept = [...best];
    for (let n = 0; n < SHAKEN_PLAYERS; n++) kept.splice(Math.floor(random() * kept.length), 1);
    const dropped = new Set(best.filter((p) => !kept.includes(p)));
    const shaken = fillSquad(kept, cheapFirst.filter((p) => !dropped.has(p)));
    if (shaken.length !== 15 || price(shaken) > budget) continue;
    const improved = improve(shaken, choices, budget, value);
    if (value(improved) > value(best) + 1e-9) best = improved;
  }
  return best;
}

/** Complete a squad from `pool`, in its order, within the position and club limits. */
function fillSquad(kept: Candidate[], pool: Candidate[]): Candidate[] {
  const squad = [...kept];
  for (const p of pool) {
    if (squad.length === 15) break;
    if (squad.includes(p) || squad.filter((s) => s.type === p.type).length >= SQUAD_SHAPE[p.type]) continue;
    if (squad.filter((s) => s.club === p.club).length >= clubLimit(p)) continue;
    squad.push(p);
  }
  return squad;
}

/** A small seeded random number generator (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- Weekly plans ---

export interface Plan {
  /** The fifteen that play this gameweek. */
  squad: Candidate[];
  ins: Candidate[];
  outs: Candidate[];
  chip: string | null;
  /** Points paid for transfers beyond the free ones. */
  hit: number;
  /** Predicted points for the next gameweek, after the hit. */
  predicted: number;
  /** What the plans are ranked on. */
  value: number;
}

export interface TeamState {
  squad: OwnedPlayer[];
  bank: number;
  freeTransfers: number;
}

/** Free transfers after this gameweek. A Wildcard or Free Hit leaves the saved ones as they were (see services/advice.ts). */
export function nextFreeTransfers(free: number, made: number, chip: string | null): number {
  if (chip === "wildcard" || chip === "freehit") return free;
  return Math.min(MAX_FREE_TRANSFERS, Math.max(0, free - made) + 1);
}

/** The best plan for each number of transfers, and the runner-up for one and two, best first. */
export function transferPlans(state: TeamState, pool: Candidate[], chip: LineupChip = null): Plan[] {
  const byId = new Map(pool.map((p) => [p.id, p]));
  const squad = state.squad.map((o) => byId.get(o.id)).filter((p): p is Candidate => p !== undefined);
  if (squad.length !== 15) throw new Error("A player in the bot's squad is missing from the FPL player list");
  const paid = new Map(state.squad.map((o) => [o.id, o.paid]));
  const refund = (p: Candidate) => (paid.has(p.id) ? sellPrice(paid.get(p.id)!, p.price) : p.price);
  const choices = shortlist(pool.filter((p) => !p.out), 4);

  const plan = (next: Candidate[], ins: Candidate[], outs: Candidate[]): Plan => {
    const hit = HIT * Math.max(0, ins.length - state.freeTransfers);
    return {
      squad: next,
      ins,
      outs,
      chip,
      hit,
      predicted: predictedPoints(next, chip) - hit,
      value: squadValue(next, chip) - hit + SAVED_TRANSFER_VALUE * nextFreeTransfers(state.freeTransfers, ins.length, null),
    };
  };
  const better = (a: Plan, b: Plan) => b.value - a.value;

  const plans = [plan(squad, [], [])];
  const singles: Plan[] = [];
  forEachSwap(squad, choices, state.bank, 1, (next, ins, outs) => void singles.push(plan(next, ins, outs)), refund);
  const pairs: Plan[] = [];
  forEachSwap(
    squad,
    choices,
    state.bank,
    2,
    (next, ins, outs) => {
      const p = plan(next, ins, outs);
      if (pairs.length < 2 || p.value > pairs[1].value) {
        pairs.push(p);
        pairs.sort(better).splice(2);
      }
    },
    refund
  );
  plans.push(...singles.sort(better).slice(0, 2));
  plans.push(...pairs);

  // Saved-up transfers: add one at a time to the best pair.
  let current: Plan | undefined = pairs[0];
  while (current && current.ins.length < state.freeTransfers) {
    const from: Plan = current;
    const money = state.bank + from.outs.reduce((s, p) => s + refund(p), 0) - price(from.ins);
    let best: Plan | undefined;
    forEachSwap(
      from.squad,
      choices,
      money,
      1,
      (next, [inn], [out]) => {
        // Only move on players who were there at the start, and don't bring anyone back.
        if (!paid.has(out.id) || paid.has(inn.id)) return;
        const p = plan(next, [...from.ins, inn], [...from.outs, out]);
        if (!best || p.value > best.value) best = p;
      },
      refund
    );
    if (best) plans.push(best);
    current = best;
  }
  return plans.sort(better);
}

/** Swap out anyone who can no longer play, for the best legal replacement. Used on a squad picked before the deadline. */
export function replaceUnavailable(squad: Candidate[], pool: Candidate[], budget: number, chip: LineupChip): Candidate[] {
  const choices = shortlist(pool.filter((p) => !p.out), 4);
  let current = squad;
  for (const gone of squad.filter((p) => p.out)) {
    let best: Candidate[] | null = null;
    forEachSwap(current, choices, budget - price(current), 1, (next, _ins, [out]) => {
      if (out.id === gone.id && (!best || squadValue(next, chip) > squadValue(best, chip))) best = next;
    });
    current = best ?? current;
  }
  return current;
}

// --- Chips ---

/** The gain that makes each chip worth playing early in its half of the season. */
const CHIP_TARGET: Record<string, number> = { "3xc": 10, bboost: 17, freehit: 18, wildcard: 26 };
/** Over the last gameweeks of a half the bar drops, because an unused chip is worth nothing. */
const CHIP_RUN_IN = 6;

/** Whether a chip gaining `gain` points is worth playing now, with `left` chips still unused in this window. */
export function chipIsWorthIt(chip: string, gain: number, gameweek: number, window: Pick<ChipWindow, "stopEvent">, left: number): boolean {
  const weeksLeft = window.stopEvent - gameweek + 1;
  if (gain <= 0) return false;
  if (weeksLeft <= left) return true;
  return gain >= (CHIP_TARGET[chip] ?? Infinity) * Math.min(1, weeksLeft / CHIP_RUN_IN);
}
