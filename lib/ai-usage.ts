/**
 * Limits on the bot's AI use: how many requests a person and the group get
 * per EAT day, and how much the whole bot may spend per EAT month. Counters
 * live in Redis beside the bot's other state. If Redis is unreachable these
 * throw, and the AI feature fails rather than running uncounted.
 */

import { addToCounter, getState } from "@/lib/bot-state";
import { costMicroUsd, type TokenUsage } from "@/lib/ai";
import { dayKey, monthOf } from "@/lib/time";

export const DAILY_LIMIT_PER_PERSON = 30;
export const DAILY_LIMIT_GROUP = 200;
const DEFAULT_MONTHLY_BUDGET_USD = 40;
/** Kept back from commands so a chatty month can't cost the group its recaps. */
const RECAP_RESERVE_USD = 0.5;
/** Chat replies use the wittier, dearer model until this share of the month's budget is spent, then the cheap one. */
const CHAT_MODEL_SHARE = 0.5;

const DAY_TTL = 2 * 24 * 60 * 60;
const MONTH_TTL = 40 * 24 * 60 * 60;

export type AiPurpose = "command" | "recap" | "chat-model";

function monthlyBudgetUsd(): number {
  const parsed = Number.parseFloat(process.env.AI_MONTHLY_BUDGET_USD ?? "");
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MONTHLY_BUDGET_USD;
}

function spendKey(now: Date): string {
  return `ai-spend:${monthOf(now).key}`;
}

export async function recordSpend(model: string, usage: TokenUsage, now: Date = new Date()): Promise<void> {
  await addToCounter(spendKey(now), costMicroUsd(model, usage), MONTH_TTL);
}

/** Whether this month's spending still leaves room for `purpose`. */
export async function withinBudget(purpose: AiPurpose, now: Date = new Date()): Promise<boolean> {
  const spentUsd = Number((await getState<number>(spendKey(now))) ?? 0) / 1_000_000;
  const budget = monthlyBudgetUsd();
  const limit = { recap: budget, command: budget - RECAP_RESERVE_USD, "chat-model": budget * CHAT_MODEL_SHARE }[purpose];
  return spentUsd < limit;
}

/**
 * Count one AI command against the month, the person and the group. Returns
 * null when it may go ahead, or the message to send when it may not.
 */
export async function takeAllowance(userId: number | null, now: Date = new Date()): Promise<string | null> {
  if (!(await withinBudget("command", now))) {
    return "The AI budget for this month is used up. The normal commands still work: /help";
  }
  const day = dayKey(now);
  if (userId !== null) {
    const mine = await addToCounter(`ai-day:${day}:${userId}`, 1, DAY_TTL);
    if (mine > DAILY_LIMIT_PER_PERSON) {
      return `That's your ${DAILY_LIMIT_PER_PERSON} AI requests for today. Back tomorrow!`;
    }
  }
  const group = await addToCounter(`ai-day:${day}:group`, 1, DAY_TTL);
  if (group > DAILY_LIMIT_GROUP) return "The group has used up today's AI requests. Back tomorrow!";
  return null;
}
