/**
 * A one-off message to the league group, queued in Redis and sent by the
 * next tick (app/api/cron/tick). It goes out once, and never after
 * `expiresAt`: a message about tonight makes no sense tomorrow.
 */

import { claimOnce, deleteState, getState, releaseClaim, setState } from "@/lib/bot-state";
import { sendMessage } from "@/lib/telegram";

const KEY = "announcement";
const TTL = 2 * 24 * 60 * 60;

export interface Announcement {
  id: string;
  /** Telegram HTML. */
  html: string;
  expiresAt: string;
}

export async function queueAnnouncement(announcement: Announcement): Promise<void> {
  await setState(KEY, announcement, TTL);
}

export async function sendAnnouncement(now: Date, send: (html: string) => Promise<unknown> = sendMessage): Promise<"sent" | "not-due" | "failed"> {
  const queued = await getState<Announcement>(KEY);
  if (!queued) return "not-due";
  if (Date.parse(queued.expiresAt) <= now.getTime()) {
    await deleteState(KEY);
    return "not-due";
  }
  const claim = `announcement:${queued.id}`;
  if (!(await claimOnce(claim, TTL))) return "not-due";
  try {
    await send(queued.html);
  } catch (error) {
    console.error("Announcement failed:", error);
    await releaseClaim(claim);
    return "failed";
  }
  await deleteState(KEY);
  return "sent";
}
