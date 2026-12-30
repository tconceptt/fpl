/**
 * The mid-season prize (config/league.ts): a fixed sum for whoever leads the
 * league table at the end of one gameweek. Announced at the top of that
 * gameweek's recap, corrected if FPL's final scores change the leader, and
 * known to the AI. Pure functions only.
 */

import { leagueConfig, type MidseasonPrize } from "@/config/league";

export interface PrizeContender {
  name: string;
  total: number;
}

/** "10,000 birr" */
export function prizeAmount(prize: MidseasonPrize): string {
  return `${prize.amountBirr.toLocaleString("en-US")} birr`;
}

/** Everyone on the highest total, alphabetically; more than one means a tie. */
export function leaders(rows: PrizeContender[]): string[] {
  if (rows.length === 0) return [];
  const best = Math.max(...rows.map((r) => r.total));
  return rows
    .filter((r) => r.total === best)
    .map((r) => r.name)
    .sort((a, b) => a.localeCompare(b));
}

/** The announcement for the recap of `gw`, or null when that isn't the prize gameweek. */
export function midseasonAnnouncement(gw: number, rows: PrizeContender[], prize = leagueConfig.midseasonPrize): string | null {
  const names = leaders(rows);
  if (!prize || gw !== prize.gameweek || names.length === 0) return null;
  const total = Math.max(...rows.map((r) => r.total));
  if (names.length === 1) {
    return `🎉 Congratulations ${names[0]}! Top of the league after GW${gw} with ${total} points, and winner of the ${prizeAmount(prize)} mid-season prize 💰`;
  }
  return `🎉 Congratulations ${names.join(" and ")}! Level at the top of the league after GW${gw} on ${total} points, so the ${prizeAmount(prize)} mid-season prize is tied 💰`;
}

/** Plain text for when FPL's final totals give the prize to someone else; null when nothing changes. */
export function midseasonCorrection(gw: number, before: PrizeContender[], after: PrizeContender[], prize = leagueConfig.midseasonPrize): string | null {
  if (!prize || gw !== prize.gameweek) return null;
  const [was, now] = [leaders(before), leaders(after)];
  if (was.length === 0 || now.length === 0 || was.join("\n") === now.join("\n")) return null;
  return `💰 The ${prizeAmount(prize)} mid-season prize now goes to ${now.join(" and ")} (was ${was.join(" and ")})`;
}
