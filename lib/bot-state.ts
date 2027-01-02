/**
 * Once-only claims for the bot's scheduled messages (Phase 5.5) and webhook
 * updates, plus its small JSON state and counters. A
 * claim is a Redis `SET NX` with a TTL, so two overlapping ticks can never
 * both send the same reminder or recap. Falls back to an in-process map
 * without Redis, which is enough for local development and tests.
 */

import { getRedis } from "@/lib/fpl/cache";

const KEY_PREFIX = "bot:v1:";

const memClaims = new Map<string, number>();

/** True when this call won the claim; false when it was already taken. */
export async function claimOnce(key: string, ttlSeconds: number): Promise<boolean> {
  const fullKey = KEY_PREFIX + key;
  const redis = getRedis();

  if (redis) {
    const result = await redis.set(fullKey, "1", { nx: true, ex: ttlSeconds });
    return result === "OK";
  }

  const expiresAt = memClaims.get(fullKey);
  if (expiresAt !== undefined && expiresAt > Date.now()) return false;
  memClaims.set(fullKey, Date.now() + ttlSeconds * 1000);
  return true;
}

/** Give a claim back, e.g. when the send it guarded failed and should be retried next tick. */
export async function releaseClaim(key: string): Promise<void> {
  const fullKey = KEY_PREFIX + key;
  const redis = getRedis();
  if (redis) {
    await redis.del(fullKey);
    return;
  }
  memClaims.delete(fullKey);
}

// --- Small JSON state (the provisional scores the tick compares later) ---

const memState = new Map<string, { value: unknown; expiresAt: number }>();

export async function getState<T>(key: string): Promise<T | null> {
  const fullKey = KEY_PREFIX + key;
  const redis = getRedis();
  if (redis) return (await redis.get<T>(fullKey)) ?? null;
  const entry = memState.get(fullKey);
  if (!entry || entry.expiresAt < Date.now()) return null;
  return entry.value as T;
}

export async function setState<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
  const fullKey = KEY_PREFIX + key;
  const redis = getRedis();
  if (redis) {
    await redis.set(fullKey, value, { ex: ttlSeconds });
    return;
  }
  memState.set(fullKey, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
}

export async function deleteState(key: string): Promise<void> {
  const fullKey = KEY_PREFIX + key;
  const redis = getRedis();
  if (redis) {
    await redis.del(fullKey);
    return;
  }
  memState.delete(fullKey);
}

// --- Maps whose fields are written one at a time, so two writers can't undo each other ---

export async function getMap<T>(key: string): Promise<Record<string, T>> {
  const redis = getRedis();
  if (redis) return (await redis.hgetall<Record<string, T>>(KEY_PREFIX + key)) ?? {};
  return { ...(await getState<Record<string, T>>(key)) };
}

/** The TTL covers the whole map and is refreshed on every write. */
export async function setMapField<T>(key: string, field: string, value: T, ttlSeconds: number): Promise<void> {
  const fullKey = KEY_PREFIX + key;
  const redis = getRedis();
  if (redis) {
    await redis.pipeline().hset(fullKey, { [field]: value }).expire(fullKey, ttlSeconds).exec();
    return;
  }
  memState.set(fullKey, { value: { ...(await getMap<T>(key)), [field]: value }, expiresAt: Date.now() + ttlSeconds * 1000 });
}

export async function deleteMapField(key: string, field: string): Promise<void> {
  const fullKey = KEY_PREFIX + key;
  const redis = getRedis();
  if (redis) {
    await redis.hdel(fullKey, field);
    return;
  }
  const entry = memState.get(fullKey);
  if (entry) delete (entry.value as Record<string, unknown>)[field];
}

/**
 * Add `amount` (an integer) to a counter and return the new total. The TTL is
 * refreshed on every add, so a counter outlives its period by at most that.
 */
export async function addToCounter(key: string, amount: number, ttlSeconds: number): Promise<number> {
  const fullKey = KEY_PREFIX + key;
  const redis = getRedis();
  if (redis) {
    const [total] = await redis.pipeline().incrby(fullKey, amount).expire(fullKey, ttlSeconds).exec<[number, number]>();
    return total;
  }
  const total = ((await getState<number>(key)) ?? 0) + amount;
  memState.set(fullKey, { value: total, expiresAt: Date.now() + ttlSeconds * 1000 });
  return total;
}

// --- Logs: entries kept in order of time ---

const memLogs = new Map<string, Array<{ at: number; json: string }>>();

/** Add entries. Adding the same one twice keeps one. The TTL covers the whole log and is refreshed on every write. */
export async function appendToLog<T>(key: string, entries: Array<{ at: number; value: T }>, ttlSeconds: number): Promise<void> {
  if (entries.length === 0) return;
  const fullKey = KEY_PREFIX + key;
  const redis = getRedis();
  if (redis) {
    const [first, ...rest] = entries.map((e) => ({ score: e.at, member: e.value }));
    await redis.pipeline().zadd(fullKey, first, ...rest).expire(fullKey, ttlSeconds).exec();
    return;
  }
  const log = new Map((memLogs.get(fullKey) ?? []).map((e) => [e.json, e]));
  for (const e of entries) log.set(JSON.stringify(e.value), { at: e.at, json: JSON.stringify(e.value) });
  memLogs.set(fullKey, [...log.values()].sort((a, b) => a.at - b.at));
}

/** The newest `count` entries, or all of them, oldest first. */
export async function readLog<T>(key: string, count?: number): Promise<T[]> {
  const fullKey = KEY_PREFIX + key;
  const redis = getRedis();
  if (redis) return redis.zrange<T[]>(fullKey, count === undefined ? 0 : -count, -1);
  return (memLogs.get(fullKey) ?? []).slice(count === undefined ? 0 : -count).map((e) => JSON.parse(e.json) as T);
}

/** Test hook: forget every in-memory claim, state entry and log. */
export function resetMemoryClaims(): void {
  memClaims.clear();
  memState.clear();
  memLogs.clear();
}
