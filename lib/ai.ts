/**
 * The bot's one door to Claude. Three models: `WRITER_MODEL` writes the pieces
 * people read for fun (recap story, roast, preview), `ASK_MODEL` answers
 * questions by calling league tools, where volume matters more than prose,
 * and `CHAT_MODEL` does the same for replies in the group's own tone, where
 * wit matters too.
 *
 * Everything here is optional: without `ANTHROPIC_API_KEY` the bot behaves
 * exactly as it did before AI, and callers check `aiConfigured()` first.
 */

import Anthropic from "@anthropic-ai/sdk";

export const WRITER_MODEL = "claude-opus-5-6";
export const ASK_MODEL = "claude-haiku-5-5";
export const CHAT_MODEL = "claude-sonnet-5-6";

let clientSingleton: Anthropic | undefined;

export function aiConfigured(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

export function anthropic(): Anthropic {
  // One retry: every caller also passes a signal that caps the total wait.
  clientSingleton ??= new Anthropic({ maxRetries: 1 });
  return clientSingleton;
}

/** Test hook: forget the client so the next call re-reads the environment. */
export function resetAnthropic(): void {
  clientSingleton = undefined;
}

/** US dollars per million tokens. */
interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const OPUS_PRICE: Price = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const PRICES: Record<string, Price> = {
  [WRITER_MODEL]: OPUS_PRICE,
  [CHAT_MODEL]: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  [ASK_MODEL]: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/**
 * What a response cost, in millionths of a dollar — an integer, so Redis can
 * add it up. A model that isn't listed (a refusal fallback) is charged at
 * the Opus rate: overcounting is the safe direction for a spending limit.
 */
export function costMicroUsd(model: string, usage: TokenUsage): number {
  const price = PRICES[model] ?? OPUS_PRICE;
  return Math.ceil(
    usage.input_tokens * price.input +
      usage.output_tokens * price.output +
      (usage.cache_read_input_tokens ?? 0) * price.cacheRead +
      (usage.cache_creation_input_tokens ?? 0) * price.cacheWrite
  );
}

/** The visible text of a response, skipping thinking and tool blocks. */
export function textOf(content: Array<{ type: string }>): string {
  return content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

/** One log line that says what kind of failure an AI call hit. */
export function logAiError(what: string, error: unknown): void {
  if (error instanceof Anthropic.APIUserAbortError) {
    console.error(`[ai] ${what}: ran out of time`);
  } else if (error instanceof Anthropic.AuthenticationError) {
    console.error(`[ai] ${what}: ANTHROPIC_API_KEY was rejected`);
  } else if (error instanceof Anthropic.RateLimitError) {
    console.error(`[ai] ${what}: rate limited`);
  } else if (error instanceof Anthropic.APIError) {
    console.error(`[ai] ${what}: API error ${error.status ?? "(no status)"}: ${error.message}`);
  } else {
    console.error(`[ai] ${what}:`, error);
  }
}
