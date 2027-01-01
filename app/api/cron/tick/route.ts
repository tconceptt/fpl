/**
 * The 5-minute tick (Phase 5.5), called by .github/workflows/tick.yml with
 * `Authorization: Bearer $CRON_SECRET`. Idempotent checks — the deadline
 * reminder, the final-whistle recap and the manager of the month that
 * follows a month's last recap, and the bot's own team — each guarded by a Redis `SET NX` claim so
 * overlapping or repeated ticks never double-post.
 * Everything it reads is the same cached data the pages use. An FPL outage
 * answers 200 with `ok: false`, never 502, so external schedulers don't
 * count it as a failure and switch the job off.
 */

import { NextResponse } from "next/server";
import * as client from "@/lib/fpl/client";
import { cachedKind } from "@/lib/fpl/cache";
import { claimOnce, deleteState, getState, releaseClaim, setState } from "@/lib/bot-state";
import { escapeHtml, sendMessage, telegramConfigured } from "@/lib/telegram";
import { getLeagueSnapshot } from "@/services/league";
import { withUpstreamCounter, logTelemetry } from "@/lib/fpl/telemetry";
import { formatDeadlineReminder, formatManagerOfTheMonth } from "@/services/bot-replies";
import { midseasonCorrection } from "@/services/midseason";
import { getPrizes } from "@/services/prizes";
import { recapStory, storyKey } from "@/services/ai-writer";
import { buildRecap, getRecapInput, recapToTelegramHtml } from "@/services/recap";
import { saveChanges, saveRecord } from "@/services/score-changes";
import { decideTick, diffScores, formatScoreChanges, type StoredScores } from "@/services/tick";
import { tickBotTeam, type BotTeamOutcome } from "@/services/bot-team";
import { sendAnnouncement } from "@/services/announcement";
import { findCurrentEvent, fixturesAllPlayed } from "@/services/settled";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

const REMINDER_CLAIM_TTL = 7 * 24 * 60 * 60;
const RECAP_CLAIM_TTL = 30 * 24 * 60 * 60;
const MONTH_CLAIM_TTL = 90 * 24 * 60 * 60;
const PROVISIONAL_TTL = 30 * 24 * 60 * 60;
/** How far into the run the AI story may still be writing; the rest is for sending and the later checks. */
const STORY_DEADLINE_MS = 40_000;
const MIN_STORY_MS = 5_000;
/** The bot's own team needs up to this long with Claude, and some time to work out its options; a busy tick leaves it to the next one. */
const TEAM_AI_MS = 25_000;
const TEAM_LATEST_START_MS = 15_000;

/**
 * Store the provisional scores at the final whistle (once), and once FPL
 * has checked the gameweek compare them against its final history. Reads
 * history straight from FPL rather than the cache so a row cached minutes
 * before FPL processed the gameweek can't masquerade as a change.
 */
async function checkScores(
  events: Awaited<ReturnType<typeof client.bootstrap>>["events"],
  currentFixtures: Awaited<ReturnType<typeof client.fixtures>>
): Promise<Outcome> {
  const current = findCurrentEvent(events);
  if (!current) return "not-due";

  if (!current.data_checked) {
    if (!fixturesAllPlayed(currentFixtures)) return "not-due";
    const key = `provisional:${current.id}`;
    if (await getState<StoredScores>(key)) return "already-sent";
    const snapshot = await getLeagueSnapshot(current.id);
    const scores: StoredScores = {};
    for (const m of snapshot.managers) {
      scores[m.entry] = { player_name: m.player_name, entry_name: m.entry_name, net_points: m.net_points, total_points: m.total_points };
    }
    // The players behind each score, so the review can be explained later. The scores matter more: never lose them to this.
    await saveRecord(current.id, snapshot.managers).catch((error) => console.error(`Saving the GW${current.id} record failed:`, error));
    await setState(key, scores, PROVISIONAL_TTL);
    return "sent";
  }

  // Checked: compare the current event and the one before it (in case the
  // flip landed right around a deadline, when `is_current` moves on).
  for (const gw of [current.id, current.id - 1]) {
    const event = events.find((e) => e.id === gw);
    if (!event?.data_checked) continue;
    const stored = await getState<StoredScores>(`provisional:${gw}`);
    if (!stored) continue;
    if (!(await claimOnce(`settled:${gw}`, RECAP_CLAIM_TTL))) continue;
    try {
      const official = new Map<number, number>();
      const totalsBefore: Array<{ name: string; total: number }> = [];
      const totalsAfter: Array<{ name: string; total: number }> = [];
      await Promise.all(
        Object.entries(stored).map(async ([entryStr, score]) => {
          const entry = Number(entryStr);
          const history = await client.history(entry);
          const row = history.current.find((g) => g.event === gw);
          if (!row) return;
          official.set(entry, row.points - (row.event_transfers_cost || 0));
          if (score.total_points !== undefined) {
            totalsBefore.push({ name: score.player_name, total: score.total_points });
            totalsAfter.push({ name: score.player_name, total: row.total_points });
          }
        })
      );
      const details = await saveChanges(gw).catch((error) => {
        console.error(`Explaining the GW${gw} changes failed:`, error);
        return null;
      });
      const reasons = new Map((details?.managers ?? []).map((m) => [m.entry, m.because]));
      const changes = formatScoreChanges(gw, diffScores(stored, official), escapeHtml, reasons);
      const prize = midseasonCorrection(gw, totalsBefore, totalsAfter);
      const text = [changes, prize && escapeHtml(prize)].filter(Boolean).join("\n\n") || null;
      // The saved story was written from the provisional scores; the next /recap writes it afresh.
      if (text) await deleteState(storyKey(gw));
      if (text) await sendMessage(text);
      await deleteState(`provisional:${gw}`);
      return text ? "sent" : "not-due";
    } catch (error) {
      console.error(`Score check for GW${gw} failed:`, error);
      await releaseClaim(`settled:${gw}`);
      return "failed";
    }
  }
  return "not-due";
}

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = request.headers.get("authorization") ?? "";
  return header === `Bearer ${secret}` || request.headers.get("x-cron-secret") === secret;
}

type Outcome = "sent" | "already-sent" | "not-due" | "failed";

export async function GET(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!telegramConfigured()) {
    return NextResponse.json({ error: "Telegram is not configured" }, { status: 503 });
  }

  return withUpstreamCounter(async () => {
    try {
      // Needs nothing from FPL, so it goes first.
      const announcement = await sendAnnouncement(new Date());
      const bootstrap = await cachedKind("bootstrap", "bootstrap", () => client.bootstrap());
      const nextEvent = bootstrap.events.find((e) => e.is_next);
      const currentEvent =
        bootstrap.events.find((e) => e.is_current) ?? [...bootstrap.events].reverse().find((e) => e.finished);
      const fixtures = currentEvent
        ? await cachedKind("fixtures", `fixtures:${currentEvent.id}`, () => client.fixtures(currentEvent.id))
        : [];

      const now = new Date();
      const decision = decideTick({ now, nextEvent, currentEvent, fixtures, events: bootstrap.events });

      let reminder: Outcome = "not-due";
      if (decision.reminder && nextEvent) {
        const key = `reminder:${decision.reminder.gw}`;
        if (await claimOnce(key, REMINDER_CLAIM_TTL)) {
          try {
            await sendMessage(formatDeadlineReminder(nextEvent, now));
            reminder = "sent";
          } catch (error) {
            console.error("Deadline reminder failed:", error);
            await releaseClaim(key);
            reminder = "failed";
          }
        } else {
          reminder = "already-sent";
        }
      }

      let recap: Outcome = "not-due";
      if (decision.recap) {
        const key = `recap:${decision.recap.gw}`;
        if (await claimOnce(key, RECAP_CLAIM_TTL)) {
          try {
            const input = await getRecapInput(decision.recap.gw);
            // The story may take what is left of its share of this run, never the recap itself.
            const timeLeft = STORY_DEADLINE_MS - (Date.now() - now.getTime());
            const story = timeLeft > MIN_STORY_MS ? await recapStory(input, "recap", timeLeft) : null;
            await sendMessage(recapToTelegramHtml(buildRecap(input), story));
            recap = "sent";
          } catch (error) {
            console.error("Recap failed:", error);
            await releaseClaim(key);
            recap = "failed";
          }
        } else {
          recap = "already-sent";
        }
      }

      // After the recap, so the month's award lands under its final gameweek.
      let monthAward: Outcome = "not-due";
      if (decision.monthAward) {
        const key = `month:${decision.monthAward.month}`;
        if (await claimOnce(key, MONTH_CLAIM_TTL)) {
          try {
            const month = (await getPrizes()).managersOfTheMonth.find((m) => m.key === decision.monthAward?.month);
            if (month) {
              await sendMessage(formatManagerOfTheMonth(month));
              monthAward = "sent";
            } else {
              // The gameweek settled here but `getPrizes` (same cached data)
              // disagreed — release so the next tick looks again.
              await releaseClaim(key);
            }
          } catch (error) {
            console.error("Manager of the month failed:", error);
            await releaseClaim(key);
            monthAward = "failed";
          }
        } else {
          monthAward = "already-sent";
        }
      }

      let scoreCheck: Outcome = "not-due";
      try {
        scoreCheck = await checkScores(bootstrap.events, fixtures);
      } catch (error) {
        console.error("Score check failed:", error);
        scoreCheck = "failed";
      }

      let botTeam: BotTeamOutcome = "not-due";
      if (Date.now() - now.getTime() < TEAM_LATEST_START_MS) {
        try {
          botTeam = await tickBotTeam(bootstrap.events, now, TEAM_AI_MS);
        } catch (error) {
          console.error("The bot's own team failed:", error);
          botTeam = "failed";
        }
      }

      logTelemetry("/api/cron/tick");
      return NextResponse.json({
        now: now.toISOString(),
        nextGameweek: nextEvent?.id ?? null,
        currentGameweek: currentEvent?.id ?? null,
        reminder,
        recap,
        monthAward,
        scoreCheck,
        botTeam,
        announcement,
      });
    } catch (error) {
      // Deliberately 200, not 502: FPL goes down for maintenance most
      // nights, and cron-job.org disables a job after a run of HTTP
      // failures (it did so on 2026-09-18 after 3.5 hours of 502s, which is
      // why no deadline reminder was ever sent). The scheduler is not at
      // fault when upstream is; the next tick simply tries again.
      console.error("GET /api/cron/tick failed:", error);
      logTelemetry("/api/cron/tick");
      return NextResponse.json({ ok: false, error: "FPL API unavailable" });
    }
  });
}
