import { describe, expect, it } from "vitest";
import { managersCalled, resolveManager } from "@/services/ai-ask";
import { closeManagers, soundOf } from "@/services/names";
import type { ManagerSnapshot } from "@/services/league";

const managers = [
  ["Temesgen Alemayehu", "Red Lions"],
  ["Biruk Haile", "ሁሌ አንደኛ"],
  ["Biruk Tadesse", "Logic FC"],
  ["Qeddus Assefa", "Wefe"],
  ["አላዛር መኮንን", "Ale's XI"],
].map(([player_name, entry_name]) => ({ player_name, entry_name })) as ManagerSnapshot[];
const close = (name: string) => closeManagers(name, managers).map((m) => m.player_name);

describe("closeManagers", () => {
  it("matches misspellings and the other alphabet", () => {
    expect(soundOf("Qeddus")).toBe("kedus");
    expect(close("temsgn")).toEqual(["Temesgen Alemayehu"]);
    expect(close("ተመስገን")).toEqual(["Temesgen Alemayehu"]);
    expect(close("kedus")).toEqual(["Qeddus Assefa"]);
    expect(close("hule andegna")).toEqual(["Biruk Haile"]);
    expect(close("alazar")).toEqual(["አላዛር መኮንን"]);
  });

  it("returns everyone who fits equally well", () => {
    expect(close("ብሩክ")).toEqual(["Biruk Haile", "Biruk Tadesse"]);
  });

  it("matches nobody when the name isn't close", () => {
    for (const name of ["daniel", "ben", "alex", "yonas", "champion", "tesfaye", "haaland", "x", "", "ዮናስ"]) expect(close(name), name).toEqual([]);
  });
});

describe("managersCalled", () => {
  it("prefers an exact name and marks the rest as guesses", () => {
    expect(managersCalled("Temesgen", managers)).toEqual({ hits: [managers[0]], guessed: false });
    expect(managersCalled("temsgn", managers)).toEqual({ hits: [managers[0]], guessed: true });
    expect(managersCalled("x", managers).hits).toEqual([]);
  });
});

describe("resolveManager", () => {
  it("names the candidates, or says nobody is close", () => {
    expect(resolveManager("temsgn", managers)).toBe(managers[0]);
    expect(() => resolveManager("biruk", managers)).toThrow(/Biruk Haile .*Biruk Tadesse/);
    expect(() => resolveManager("daniel", managers)).toThrow(/No manager or team/);
  });
});
