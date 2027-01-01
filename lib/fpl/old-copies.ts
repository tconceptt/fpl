/**
 * Whether the work in progress may use FPL data past its TTL when FPL can't
 * give a fresh copy (lib/fpl/cache.ts keeps the last one). Off unless asked
 * for: an old answer beats none in a chat, but the tick must never announce
 * or store results from one.
 *
 * AsyncLocalStorage-based, like lib/fpl/telemetry.ts.
 */

import { AsyncLocalStorage } from "node:async_hooks";

interface OldCopies {
  /** FPL failed or hung once: whatever has an old copy uses it from here on, without asking again. */
  fplDown: boolean;
  /** When the oldest copy used so far was fetched, leaving out data that was final by then. */
  oldest: number | null;
  /** Reads under way in this scope, so the same key isn't read twice at once. */
  inflight: Map<string, Promise<unknown>>;
}

const storage = new AsyncLocalStorage<OldCopies>();

export function withOldCopies<T>(fn: () => Promise<T>): Promise<T> {
  return storage.run({ fplDown: false, oldest: null, inflight: new Map() }, fn);
}

/** The current scope, or undefined when old copies may not be used. */
export function oldCopies(): OldCopies | undefined {
  return storage.getStore();
}

/**
 * How far back the data behind this reply goes, or null when it is up to
 * date. Nothing worked out from old data should be saved as if it were new.
 */
export function dataAsOf(): Date | null {
  const oldest = storage.getStore()?.oldest ?? null;
  return oldest === null ? null : new Date(oldest);
}

export class TooSlowError extends Error {}

/** `promise`, or a rejection after `ms`. The work itself carries on and may still fill the cache. */
export async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TooSlowError(`No answer from FPL in ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
