import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMemoryClaims } from "@/lib/bot-state";
import { managersCalled, whoNote } from "@/services/ai-ask";
import { commandContext, handleBotCommand, type CommandContext } from "@/services/bot";
import { identify, loadLinks, nameMentions, type Links } from "@/services/people";

const managers = vi.hoisted(() =>
  [
    [1, "Temesgen Alemayehu", "Red Lions"],
    [2, "Biruk Haile", "Bura"],
    [3, "Biruk Tadesse", "Logic FC"],
    [4, "ሁሌ አንደኛ", "Top <One>"],
  ].map(([entry, player_name, entry_name]) => ({ entry, player_name, entry_name }) as { entry: number; player_name: string; entry_name: string })
);
vi.mock("@/services/league", async (original) => ({
  ...(await original<typeof import("@/services/league")>()),
  getLeagueSnapshot: async () => ({ managers }),
}));

const admins = new Set<number>();
beforeEach(() => {
  resetMemoryClaims();
  admins.clear();
  process.env.TELEGRAM_BOT_TOKEN = "99:token";
  process.env.TELEGRAM_CHAT_ID = "-100";
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => ({
    json: async () => ({ result: { status: admins.has(JSON.parse(String(init.body)).user_id) ? "administrator" : "member" } }),
  }));
});
afterEach(() => vi.unstubAllGlobals());

const ctx = (id: number, extra: Partial<CommandContext> = {}): CommandContext => ({ from: { id, first_name: `User${id}` }, repliedTo: null, repliedToUser: null, repliedToText: null, mentions: [], messageId: null, ...extra });
const iam = (id: number, arg: string | null) => handleBotCommand({ command: "iam", arg }, ctx(id));
const entryOf = async (id: number) => (await loadLinks())[id]?.entry;

describe("identify", () => {
  const link = (entry: number): Links => ({ 7: { entry, name: null, username: null } });

  it("goes by the link, whatever the Telegram name says", () => {
    expect(identify({ id: 7, first_name: "Temesgen" }, managers, link(4))).toEqual({ manager: managers[3], sure: true });
  });

  it("only guesses when one unlinked manager fits", () => {
    expect(identify({ id: 8, first_name: "ተመስገን" }, managers, {})).toEqual({ manager: managers[0], sure: false });
    expect(identify({ id: 8, first_name: "Biruk" }, managers, {})).toBeNull();
    expect(identify({ id: 8, first_name: "Biruk", last_name: "Tadese" }, managers, {})?.manager.entry).toBe(3);
    expect(identify({ id: 8, first_name: "Biruk" }, managers, link(2))).toEqual({ manager: managers[2], sure: false });
    expect(identify({ id: 8, first_name: "Logic" }, managers, {})).toBeNull();
    expect(identify({ id: 8 }, managers, {})).toBeNull();
    expect(identify(null, managers, {})).toBeNull();
  });

  it("ignores a link to a team that isn't in the league", () => {
    expect(identify({ id: 7, first_name: "Zed" }, managers, link(999))).toBeNull();
  });
});

describe("nameMentions", () => {
  it("replaces people it knows and leaves other tags alone", () => {
    const links: Links = { 7: { entry: 4, name: "Abel", username: "Abel_T" }, 8: { entry: 2, name: null, username: null } };
    expect(nameMentions("is @abel_t ahead of @nobody and Bir?", [{ text: "Bir", user: { id: 8 } }], managers, links)).toBe("is ሁሌ አንደኛ ahead of @nobody and Biruk Haile?");
  });

  it("gets untagged usernames from Telegram's own markup", () => {
    const user = { id: 8, first_name: "Bir" };
    const message = { text: "/ask how is Bir doing", from: { id: 5 }, entities: [{ type: "bot_command", offset: 0, length: 4 }, { type: "text_mention", offset: 12, length: 3, user }] };
    expect(commandContext(message, 99).mentions).toEqual([{ text: "Bir", user }]);
  });
});

describe("/iam, /thisis and /who", () => {
  it("links the sender and lets them change it", async () => {
    expect(await iam(7, null)).toMatch(/don't know which manager/);
    expect(await iam(7, "biruk")).toMatch(/fits 2 people/);
    expect(await iam(7, "zzz")).toMatch(/No manager called/);
    expect(await entryOf(7)).toBeUndefined();
    expect(await iam(7, "ሁሌ")).toContain("you are ሁሌ አንደኛ (Top &lt;One&gt;)");
    expect(await entryOf(7)).toBe(4);
    await iam(7, "temsgen");
    expect(await entryOf(7)).toBe(1);
    expect(await iam(7, null)).toMatch(/^You are Temesgen/);
  });

  it("keeps a taken team from others unless they are an admin", async () => {
    await iam(7, "Temesgen");
    expect(await iam(8, "Temesgen")).toMatch(/already linked/);
    expect(await entryOf(7)).toBe(1);
    admins.add(8);
    await iam(8, "Temesgen");
    expect(await loadLinks()).toMatchObject({ 8: { entry: 1 } });
    expect(await entryOf(7)).toBeUndefined();
  });

  it("lets only admins link someone else, by replying to them", async () => {
    const thisis = (extra: Partial<CommandContext>) => handleBotCommand({ command: "thisis", arg: "Biruk Haile" }, ctx(5, extra));
    const reply = { repliedToUser: { id: 9, first_name: "B", username: "bb" } };
    expect(await thisis(reply)).toMatch(/Only a group admin/);
    admins.add(5);
    expect(await thisis({})).toMatch(/Reply to a message/);
    expect(await thisis(reply)).toContain("that is Biruk Haile");
    expect(await loadLinks()).toEqual({ 9: { entry: 2, name: "B", username: "bb" } });
    const who = await handleBotCommand({ command: "who", arg: null });
    expect(who).toContain("<b>Biruk Haile</b> is B here");
    expect(who).toMatch(/Not linked yet: .*Temesgen/);
  });
});

describe("managersCalled with links", () => {
  const links: Links = { 7: { entry: 4, name: "Yoni K", username: "yonik" }, 8: { entry: 1, name: "Biruk", username: null } };
  const called = (name: string) => managersCalled(name, managers, links).hits.map((m) => m.entry);

  it("finds someone by the name they use in the group, after FPL names", () => {
    expect(called("yoni")).toEqual([4]);
    expect(called("@yonik")).toEqual([4]);
    expect(called("biruk")).toEqual([2, 3]);
    expect(called("temsgen")).toEqual([1]);
    expect(called("zorro")).toEqual([]);
  });
});

describe("whoNote", () => {
  it("marks guesses and says when nobody is known", () => {
    expect(whoNote({ manager: managers[0], sure: true }, null)).toBe("Who is writing: Temesgen Alemayehu (team: Red Lions).");
    expect(whoNote({ manager: managers[0], sure: false }, null)).toMatch(/probably .*guess/);
    expect(whoNote(null, { manager: managers[1], sure: true })).toMatch(/unknown\.\n.*written by Biruk Haile/);
  });
});
