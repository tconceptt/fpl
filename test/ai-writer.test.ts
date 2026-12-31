import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { costMicroUsd, resetAnthropic, WRITER_MODEL, ASK_MODEL, CHAT_MODEL } from "@/lib/ai";
import { DAILY_LIMIT_PER_PERSON, recordSpend, takeAllowance, withinBudget } from "@/lib/ai-usage";
import { getState, resetMemoryClaims } from "@/lib/bot-state";
import { leagueConfig } from "@/config/league";
import { missingResults, plainText, recapStory, storyKey, unknownNumbers, writeRoast } from "@/services/ai-writer";
import type { RoastFacts } from "@/services/ai-facts";
import type { RecapInput } from "@/services/recap";

const input: RecapInput = {
  gw: 7,
  leagueName: "L",
  provisional: false,
  managers: [
    { entry: 1, entryName: "A", playerName: "Amy", rank: 1, lastRank: 1, netPoints: 70, totalPoints: 500, transferCost: 0, captainName: "Saka", captainPoints: 14, activeChip: null, benchPoints: 0 },
    { entry: 2, entryName: "B", playerName: "Ben", rank: 2, lastRank: 2, netPoints: 41, totalPoints: 450, transferCost: 0, captainName: "Saka", captainPoints: 14, activeChip: null, benchPoints: 0 },
  ],
  transfers: [],
  matchups: [],
};

const fetchMock = vi.fn();

function claudeSays(text: string, stop_reason = "end_turn"): Response {
  return new Response(
    JSON.stringify({
      id: "msg_1", type: "message", role: "assistant", model: WRITER_MODEL, stop_reason, stop_sequence: null,
      content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text }],
      usage: { input_tokens: 1000, output_tokens: 500 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = "test-key";
  delete process.env.AI_MONTHLY_BUDGET_USD;
  resetAnthropic();
  resetMemoryClaims();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.ANTHROPIC_API_KEY;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("unknownNumbers", () => {
  it("accepts numbers from the facts, thousands separators and small counts", () => {
    expect(unknownNumbers("GW7: 70 points, 1,024 in total, top 3, 56.7 on average", { gw: 7, p: 70, t: 1024, a: 56.7 })).toEqual([]);
  });
  it("reports invented ones once each", () => {
    expect(unknownNumbers("A 29-point gap. Yes, 29.", { p: 70 })).toEqual(["29"]);
  });
});

describe("missingResults", () => {
  const facts = {
    winners: [{ manager: "Amy Lee", team: "A", points: 70 }, { manager: "ሻምበል ባሻ", team: "S", points: 70 }],
    qitawrariOfTheWeek: [{ manager: "ben k", team: "B", points: -4 }],
  };
  it("accepts first names, nicknames and any capitalisation", () => {
    expect(missingResults("Amy and ሻምበል ባሻ shared it on 70. Ben is Qitawrari on -4.", facts)).toEqual([]);
  });
  it("lists every tied winner, the points and the word itself", () => {
    expect(missingResults("Amy won with 70. Ben came last.", facts)).toEqual([
      "winner ሻምበል ባሻ with 70 points",
      "Qitawrari ben k with -4 points",
      'the word "Qitawrari"',
    ]);
  });
});

it("plainText strips stray markdown", () => {
  expect(plainText("## Title\n**Amy** won\n\n\n\nBen `lost`")).toBe("Title\nAmy won\n\nBen lost");
});

describe("recapStory", () => {
  it("writes once, then reuses the saved story", async () => {
    fetchMock.mockResolvedValueOnce(claudeSays("Amy got 70. Ben is Qitawrari on 41."));
    expect(await recapStory(input, "recap", 5000)).toBe("Amy got 70. Ben is Qitawrari on 41.");
    expect(await recapStory(input, "recap", 5000)).toBe("Amy got 70. Ben is Qitawrari on 41.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks for a rewrite when a number isn't in the facts, keeping the conversation intact", async () => {
    fetchMock.mockResolvedValueOnce(claudeSays("Amy won by 29.")).mockResolvedValueOnce(claudeSays("Amy won with 70. Ben is Qitawrari on 41."));
    expect(await recapStory(input, "recap", 5000)).toBe("Amy won with 70. Ben is Qitawrari on 41.");
    const second = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(second.messages).toHaveLength(3);
    expect(second.messages[1].content[0]).toEqual({ type: "thinking", thinking: "", signature: "s" });
    expect(second.messages[2].content).toContain("29");
  });

  it("asks for a rewrite when the winner or the Qitawrari is left out", async () => {
    fetchMock.mockResolvedValueOnce(claudeSays("Amy won with 70.")).mockResolvedValueOnce(claudeSays("Amy won with 70. Ben is Qitawrari on 41."));
    expect(await recapStory(input, "recap", 5000)).toBe("Amy won with 70. Ben is Qitawrari on 41.");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).messages[2].content).toContain("Qitawrari Ben with 41 points");
  });

  it("gives up, and saves nothing, when the rewrite is wrong too", async () => {
    fetchMock.mockImplementation(async () => claudeSays("Amy won by 29."));
    expect(await recapStory(input, "recap", 5000)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await getState(storyKey(7))).toBeNull();
  });

  it("returns null on a refusal, an API error, a timeout, or no key", async () => {
    fetchMock.mockResolvedValueOnce(claudeSays("", "refusal"));
    expect(await recapStory(input, "recap", 5000)).toBeNull();

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad key" } }), { status: 401 }));
    expect(await recapStory(input, "recap", 5000)).toBeNull();

    fetchMock.mockImplementation((_url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    expect(await recapStory(input, "recap", 30)).toBeNull();

    delete process.env.ANTHROPIC_API_KEY;
    fetchMock.mockClear();
    expect(await recapStory(input, "recap", 5000)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never writes about a gameweek still in play", async () => {
    expect(await recapStory({ ...input, provisional: true }, "recap", 5000)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("writeRoast", () => {
  const facts = { manager: "Amy", seasonPoints: 500 } as RoastFacts;
  const sent = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body as string);

  it("uses its own voice and is told the earlier roasts of that manager only", async () => {
    fetchMock.mockImplementation(async () => claudeSays("Amy, even your bench is embarrassed."));
    expect(await writeRoast(901, facts, 5000)).toBe("Amy, even your bench is embarrassed.");
    await writeRoast(901, facts, 5000);
    await writeRoast(902, facts, 5000);
    expect(sent(0).system).toMatch(/You write roasts/);
    expect(sent(0).messages[0].content).not.toContain("even your bench");
    expect(sent(1).messages[0].content).toContain("even your bench");
    expect(sent(2).messages[0].content).not.toContain("even your bench");
  });

  it("praises the bot's maker instead of roasting him", async () => {
    fetchMock.mockImplementation(async () => claudeSays("I would sooner roast the sun."));
    await writeRoast(904, { ...facts, manager: `${leagueConfig.botCreator.name} Aberra` } as RoastFacts, 5000);
    expect(sent(0).system).toContain(leagueConfig.botCreator.title);
    expect(sent(0).system).not.toMatch(/You write roasts/);
  });

  it("still rejects a number that isn't in the facts", async () => {
    fetchMock.mockImplementation(async () => claudeSays("Amy, 77 points of shame."));
    expect(await writeRoast(903, facts, 5000)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("limits", () => {
  const now = new Date("2026-12-30T10:00:00Z");

  it("prices each model, and unknown ones as Opus", () => {
    const usage = { input_tokens: 1000, output_tokens: 1000 };
    expect(costMicroUsd(WRITER_MODEL, usage)).toBe(24_000);
    expect(costMicroUsd(CHAT_MODEL, usage)).toBe(12_000);
    expect(costMicroUsd(ASK_MODEL, usage)).toBe(600);
    expect(costMicroUsd("something-else", usage)).toBe(24_000);
  });

  it("stops a person at their daily limit, not the others, and resets the next EAT day", async () => {
    for (let i = 0; i < DAILY_LIMIT_PER_PERSON; i++) expect(await takeAllowance(1, now)).toBeNull();
    expect(await takeAllowance(1, now)).toMatch(/for today/);
    expect(await takeAllowance(2, now)).toBeNull();
    // 21:00 UTC is midnight in Addis Ababa.
    expect(await takeAllowance(1, new Date("2026-12-30T21:00:00Z"))).toBeNull();
  });

  it("moves chat to the cheap model halfway through the month's budget", async () => {
    process.env.AI_MONTHLY_BUDGET_USD = "2";
    await recordSpend(WRITER_MODEL, { input_tokens: 0, output_tokens: 49_000 }, now); // $0.98
    expect(await withinBudget("chat-model", now)).toBe(true);
    await recordSpend(WRITER_MODEL, { input_tokens: 0, output_tokens: 1_000 }, now); // $1.00
    expect(await withinBudget("chat-model", now)).toBe(false);
    expect(await withinBudget("command", now)).toBe(true);
  });

  it("stops commands before recaps as the month's budget runs out", async () => {
    process.env.AI_MONTHLY_BUDGET_USD = "1";
    await recordSpend(WRITER_MODEL, { input_tokens: 0, output_tokens: 30_000 }, now); // $0.60
    expect(await withinBudget("command", now)).toBe(false);
    expect(await withinBudget("recap", now)).toBe(true);
    expect(await takeAllowance(1, now)).toMatch(/budget/);
    await recordSpend(WRITER_MODEL, { input_tokens: 0, output_tokens: 20_000 }, now); // $1.00
    expect(await withinBudget("recap", now)).toBe(false);
  });
});
