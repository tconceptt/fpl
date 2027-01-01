/**
 * Predicted points for the next gameweek, from two public models that record
 * their predictions before each deadline:
 *
 * - Onside (onsidearena.com/data, CC BY 4.0): one CSV with every prediction
 *   of the season beside the real score, so its record can be checked.
 * - FPL Cat (fplcat.com/developers, free with credit): JSON, updated through
 *   the day, with start and haul chances.
 *
 * Both beat FPL's own `ep_next`, which came last on the independent
 * leaderboard at fplbench.com, so that number isn't used. The two are
 * averaged; either can fail without taking the other down. Neither gives
 * anything beyond the next gameweek for free.
 */

import { z } from "zod";
import { cached } from "@/lib/fpl/cache";

export const ONSIDE_URL = "https://onsidearena.com/data/graded-predictions.csv";
export const FPL_CAT_URL = "https://fplcat.com/api/v1/projections";
const TIMEOUT_MS = 10_000;
const ONSIDE_TTL = 60 * 60;
const FPL_CAT_TTL = 15 * 60;

interface OnsideForecast {
  points: Record<string, number>;
  /** When these predictions were fixed: a later injury isn't in them. */
  capturedAt: string | null;
}

export interface FplCatForecast {
  points: number;
  startChance: number | null;
  haulChance: number | null;
}

export interface PredictionSources {
  onside: OnsideForecast | null;
  fplCat: Record<string, FplCatForecast> | null;
}

export interface Prediction {
  points: number;
  onside: number | null;
  fplCat: number | null;
  startChance: number | null;
  haulChance: number | null;
}

/** One CSV line into fields, honouring quotes. */
function csvFields(line: string): string[] {
  return [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => m[1]?.replace(/""/g, '"') ?? m[2] ?? "");
}

export function parseOnside(csv: string, gameweek: number): OnsideForecast {
  const [header, ...lines] = csv.split(/\r?\n/);
  const columns = csvFields(header);
  const [gw, id, xp, captured] = ["gw", "player_id", "onside_xp", "captured_at"].map((name) => {
    const index = columns.indexOf(name);
    if (index < 0) throw new Error(`Onside CSV has no ${name} column`);
    return index;
  });
  const points: Record<string, number> = {};
  let capturedAt: string | null = null;
  for (const line of lines) {
    if (!line.startsWith(`${gameweek},`)) continue;
    const fields = csvFields(line);
    const value = Number.parseFloat(fields[xp]);
    if (Number(fields[gw]) !== gameweek || !Number.isFinite(value)) continue;
    points[fields[id]] = value;
    capturedAt = fields[captured] || capturedAt;
  }
  return { points, capturedAt };
}

const fplCatSchema = z.object({
  gameweek: z.number(),
  players: z.array(
    z.object({ id: z.number(), xp: z.number(), start_chance: z.number().nullish(), p_haul: z.number().nullish() })
  ),
});

/** Empty when the feed has already moved on to, or not yet reached, `gameweek`. */
export function parseFplCat(json: unknown, gameweek: number): Record<string, FplCatForecast> {
  const feed = fplCatSchema.parse(json);
  if (feed.gameweek !== gameweek) return {};
  return Object.fromEntries(
    feed.players.map((p) => [p.id, { points: p.xp, startChance: p.start_chance ?? null, haulChance: p.p_haul ?? null }])
  );
}

async function get(url: string): Promise<Response> {
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return response;
}

export async function loadPredictionSources(gameweek: number): Promise<PredictionSources> {
  const optional = async <T>(name: string, load: Promise<T>): Promise<T | null> =>
    load.catch((error) => {
      console.error(`Predictions from ${name} failed:`, error);
      return null;
    });
  const [onside, fplCat] = await Promise.all([
    optional("Onside", cached(`predictions:onside:${gameweek}`, ONSIDE_TTL, async () => parseOnside(await (await get(ONSIDE_URL)).text(), gameweek), { fromFpl: false })),
    optional("FPL Cat", cached(`predictions:fplcat:${gameweek}`, FPL_CAT_TTL, async () => parseFplCat(await (await get(FPL_CAT_URL)).json(), gameweek), { fromFpl: false })),
  ]);
  return { onside, fplCat };
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** The two models averaged for one player, or null when neither covers them. */
export function predictPoints(id: number, sources: PredictionSources, player: { ruledOut: boolean; newsAdded: string | null }): Prediction | null {
  const cat = sources.fplCat?.[id] ?? null;
  let onside = sources.onside?.points[id] ?? null;
  // Onside is fixed a day or more ahead. Once there is newer team news, trust only the model that has seen it.
  const captured = sources.onside?.capturedAt;
  if (cat && captured && player.newsAdded && Date.parse(player.newsAdded) > Date.parse(captured)) onside = null;
  const known = [onside, cat?.points ?? null].filter((v): v is number => v !== null);
  if (known.length === 0) return null;
  return {
    points: player.ruledOut ? 0 : round1(known.reduce((a, b) => a + b, 0) / known.length),
    onside: onside === null ? null : round1(onside),
    fplCat: cat ? round1(cat.points) : null,
    startChance: cat?.startChance ?? null,
    haulChance: cat?.haulChance ?? null,
  };
}
