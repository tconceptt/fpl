/**
 * Pure formatters for the bot's command replies (Phase 5.3). Each takes
 * already-loaded data and returns Telegram HTML; services/bot.ts does the
 * loading. Kept free of fetching so every reply is testable from fixtures.
 */

import { chipDisplayOrder, chipLabel, chipStatus, groupChipWindowsByHalf, type ChipWindow } from "@/lib/chips";
import { escapeHtml } from "@/lib/telegram";
import { formatEatDate, formatRemaining } from "@/lib/time";
import type { PreviewFacts } from "@/services/ai-facts";
import type { H2HPage } from "@/services/h2h";
import type { LeagueSnapshot, ManagerSnapshot } from "@/services/league";
import type { Links } from "@/services/people";
import type { ManagerOfTheMonth, Prizes } from "@/services/prizes";
import type { ManagerTransfers } from "@/services/transfers";

const CHIP_ABBR: Record<string, string> = { wildcard: "WC", freehit: "FH", bboost: "BB", "3xc": "TC" };

function e(text: string): string {
  return escapeHtml(text);
}

function arrow(m: { rank: number; last_rank: number }): string {
  if (m.rank < m.last_rank) return "▲";
  if (m.rank > m.last_rank) return "▼";
  return "▬";
}

function liveNote(snapshot: LeagueSnapshot): string {
  if (snapshot.selectedGameweek !== snapshot.currentGameweek) return "";
  if (snapshot.liveState === "live") return "\n<i>Live — scores can still move.</i>";
  return "";
}

/** A last line for figures from before FPL went down; empty when they are up to date. */
export function formatDataAge(asOf: Date | null): string {
  return asOf ? `\n\n<i>FPL is down right now, so this is from ${formatEatDate(asOf)}.</i>` : "";
}

export function formatTable(snapshot: LeagueSnapshot): string {
  const rows = [...snapshot.managers].sort((a, b) => a.rank - b.rank);
  const lines = rows.map(
    (m) => `${m.rank}. ${arrow(m)} <b>${e(m.entry_name)}</b> · ${e(m.player_name)} · GW ${m.net_points} · ${m.total_points}`
  );
  return `<b>${e(snapshot.leagueName)}</b> — after GW${snapshot.selectedGameweek}\n${lines.join("\n")}${liveNote(snapshot)}`;
}

export function formatGwSummary(snapshot: LeagueSnapshot): string {
  const managers = snapshot.managers;
  if (managers.length === 0) return `No scores yet for GW${snapshot.selectedGameweek}.`;

  const byNet = [...managers].sort((a, b) => b.net_points - a.net_points || a.player_name.localeCompare(b.player_name));
  const leader = byNet[0];
  const struggler = byNet[byNet.length - 1];

  const captainCounts = new Map<string, number>();
  for (const m of managers) {
    if (m.captain) captainCounts.set(m.captain.web_name, (captainCounts.get(m.captain.web_name) ?? 0) + 1);
  }
  const mostCaptained = [...captainCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];

  const chips = managers
    .filter((m) => m.active_chip)
    .sort((a, b) => a.player_name.localeCompare(b.player_name))
    .map((m) => `${e(m.player_name)} (${CHIP_ABBR[m.active_chip!] ?? e(m.active_chip!)})`);

  const lines = [
    `<b>Gameweek ${snapshot.selectedGameweek}</b>`,
    `🔥 Leader: <b>${e(leader.entry_name)}</b> (${e(leader.player_name)}) — ${leader.net_points} pts`,
    `💩 Struggler: <b>${e(struggler.entry_name)}</b> (${e(struggler.player_name)}) — ${struggler.net_points} pts`,
    mostCaptained ? `⭐ Most captained: ${e(mostCaptained[0])} (${mostCaptained[1]})` : "⭐ No captain data yet",
    chips.length > 0 ? `🃏 Chips: ${chips.join(", ")}` : "🃏 No chips played",
  ];
  return lines.join("\n") + liveNote(snapshot);
}

export function formatH2H(page: H2HPage): string {
  if (!page.configured) return "No head-to-head league is configured this season.";
  const header = `<b>GW${page.selectedGameweek} head to head</b>${page.live ? " <i>(live)</i>" : ""}`;
  const matchLines =
    page.matchups.length === 0
      ? ["No matchups this gameweek."]
      : page.matchups.map((m) => {
          const home = m.state === "leading" ? `<b>${e(m.home.entryName)}</b>` : e(m.home.entryName);
          const away = m.state === "trailing" ? `<b>${e(m.away.entryName)}</b>` : e(m.away.entryName);
          return `${home} ${m.home.points} – ${m.away.points} ${away}${m.isBye ? " (bye)" : ""}`;
        });
  const top = page.table.slice(0, 3).map((r) => `${r.rank}. ${e(r.entryName)} — ${r.total} pts (${r.won}W ${r.drawn}D ${r.lost}L)`);
  const tableBlock = top.length > 0 ? `\n\n<b>Table</b>\n${top.join("\n")}` : "";
  return `${header}\n${matchLines.join("\n")}${tableBlock}`;
}

export function formatChips(
  managers: Array<Pick<ManagerSnapshot, "player_name" | "entry_name" | "chips">>,
  windows: ChipWindow[],
  currentGameweek: number
): string {
  const half = groupChipWindowsByHalf(windows).find(
    (h) => h.startEvent <= currentGameweek && currentGameweek <= h.stopEvent
  );
  const lines = [...managers]
    .sort((a, b) => a.player_name.localeCompare(b.player_name))
    .map((m) => {
      const available = new Set(
        chipStatus(m.chips, windows, currentGameweek)
          .filter((s) => s.status === "available" && (!half || s.window.stopEvent === half.stopEvent))
          .map((s) => s.window.name)
      );
      const left = chipDisplayOrder.filter((name) => available.has(name)).map((name) => CHIP_ABBR[name]);
      return `${e(m.player_name)}: ${left.length > 0 ? left.join(", ") : "none left"}`;
    });
  return `<b>Chips remaining (${half?.label ?? "this half"})</b>\n${lines.join("\n")}`;
}

const CHIP_LABEL: Record<string, string> = { wildcard: "WC", "3xc": "TC", bboost: "BB", freehit: "FH" };

export function formatTransfers(groups: ManagerTransfers[], gw: number): string {
  if (groups.length === 0) return `No transfers yet for GW${gw}.`;
  const lines = groups.map((g) => {
    const moves = g.rows
      .map((r) => {
        const gain = r.playerInPoints - r.playerOutPoints;
        const pending = r.playerInYetToPlay || r.playerOutYetToPlay;
        const out = `${e(r.playerOut?.name ?? "?")}${r.playerOutYetToPlay ? "⏳" : ""}`;
        const inn = `${e(r.playerIn?.name ?? "?")}${r.playerInYetToPlay ? "⏳" : ""}`;
        return `${out} → ${inn} (${pending ? "yet to play" : `${gain > 0 ? "+" : ""}${gain}`})`;
      })
      .join(", ");
    const hit = g.hitCost > 0 ? ` <i>-${g.hitCost} hit</i>` : "";
    const chip = g.activeChip && CHIP_LABEL[g.activeChip] ? ` [${CHIP_LABEL[g.activeChip]}]` : "";
    return `<b>${e(g.managerName)}</b>${chip}${hit}: ${moves}`;
  });
  return `<b>GW${gw} transfers</b>\n${lines.join("\n")}`;
}

/** The month's award as its own announcement, with everyone who won a gameweek. */
export function formatManagerOfTheMonth(month: ManagerOfTheMonth): string {
  const gws = `GW${month.gameweeks[0]}–${month.gameweeks[month.gameweeks.length - 1]}`;
  const winnerIds = new Set(month.winners.map((w) => w.entry));
  const names = month.winners.map((w) => `<b>${e(w.player_name)}</b>`).join(" & ");
  const top = month.winners[0];
  const wins = `${top.wins} win${top.wins === 1 ? "" : "s"}`;
  const headline = month.winners.length > 1 ? `${names} share the prize` : `${names} takes the prize`;
  const won = top.wonGameweeks.length > 0 ? ` (GW${top.wonGameweeks.join(", GW")})` : "";

  const standings = month.standings
    .filter((s) => s.wins > 0)
    .map((s, i) => {
      const name = winnerIds.has(s.entry) ? `<b>${e(s.player_name)}</b>` : e(s.player_name);
      return `${i + 1}. ${name} — ${s.wins}W, ${s.points} pts`;
    });

  return [
    `🏆 <b>Manager of the Month — ${e(month.label)}</b> (${gws})`,
    `${headline} with ${wins}${won} and ${top.points} pts.`,
    "",
    ...standings,
  ].join("\n");
}

export function formatPrizes(prizes: Prizes): string {
  const motm =
    prizes.managersOfTheMonth.length === 0
      ? ["No month has finished yet."]
      : prizes.managersOfTheMonth.map((month) => {
          const gws = `GW${month.gameweeks[0]}–${month.gameweeks[month.gameweeks.length - 1]}`;
          const names = month.winners.map((w) => `<b>${e(w.player_name)}</b>`).join(" & ");
          const top = month.winners[0];
          const wins = `${top.wins} win${top.wins === 1 ? "" : "s"}`;
          const shared = month.winners.length > 1 ? " — shared" : "";
          const winnerIds = new Set(month.winners.map((w) => w.entry));
          const runnerUp = month.standings.find((s) => !winnerIds.has(s.entry));
          const margin = runnerUp ? ` · next ${e(runnerUp.player_name)} ${runnerUp.wins}W ${runnerUp.points} pts` : "";
          return `${e(month.label)} (${gws}): ${names} — ${wins}, ${top.points} pts${shared}${margin}`;
        });

  const chips =
    prizes.chipMaster.length === 0
      ? ["No counting chips played yet."]
      : prizes.chipMaster.map((row, i) => {
          const plays = row.plays
            .map((p) => {
              const score = p.chip === "3xc" ? `${e(p.detail)} = ${p.points}` : `${e(p.detail)} ${p.points}`;
              return `${CHIP_ABBR[p.chip]} GW${p.gameweek} ${score}${p.provisional ? "*" : ""}`;
            })
            .join(", ");
          return `${i + 1}. <b>${e(row.player_name)}</b> — ${row.total}${row.provisional ? "*" : ""} (${plays})`;
        });
  const provisionalNote = prizes.chipMaster.some((r) => r.provisional)
    ? "\n<i>* gameweek still in play — points can move.</i>"
    : "";

  return [
    "🏆 <b>Manager of the Month</b>",
    ...motm,
    "",
    "🃏 <b>Chip Master leaderboard</b> (TC = captain × 3, BB and FH = whole team; wildcard doesn't count)",
    ...chips,
  ].join("\n") + provisionalNote;
}

export interface WinnerRow {
  player_name: string;
  entry_name: string;
  wins: number;
  /** Gameweeks won, any order. */
  gameweeks: number[];
}

/**
 * The gameweek-winners table: only managers with a win, most wins first
 * (earliest first win breaks ties), with the gameweeks they won. Wins count
 * only for gameweeks FPL has checked, so the latest one shows up the day
 * after its last match.
 */
export function formatWinners(
  rows: WinnerRow[],
  finishedGameweeks: number,
  unresolvedTies: Array<{ gameweeks: number[]; names: string[] }> = []
): string {
  const winners = rows
    .filter((r) => r.wins > 0)
    .map((r) => ({ ...r, gameweeks: [...r.gameweeks].sort((a, b) => a - b) }))
    .sort((a, b) => b.wins - a.wins || a.gameweeks[0] - b.gameweeks[0] || a.player_name.localeCompare(b.player_name));

  const header = `🏆 <b>Gameweek winners</b> — after ${finishedGameweeks} gameweek${finishedGameweeks === 1 ? "" : "s"}`;
  if (winners.length === 0) return `${header}\nNo gameweek has been settled yet.`;

  const lines = winners.map((w, i) => {
    const gws = w.gameweeks.map((g) => `GW${g}`).join(", ");
    return `${i + 1}. <b>${e(w.player_name)}</b> · ${e(w.entry_name)}\n    ${w.wins} win${w.wins === 1 ? "" : "s"} — ${gws}`;
  });

  const ties = unresolvedTies.map((t) => {
    const gws = t.gameweeks.map((g) => `GW${g}`).join(", ");
    return `⚖️ ${gws}: ${t.names.map(e).join(" & ")} tied — settled by the next gameweek`;
  });

  return [header, ...lines, ...(ties.length > 0 ? ["", ...ties] : [])].join("\n");
}

export function formatDeadline(
  nextEvent: { id: number; deadline_time: string } | undefined,
  now: Date = new Date()
): string {
  if (!nextEvent) return "No upcoming deadline — the season is over.";
  const deadline = new Date(nextEvent.deadline_time);
  const remaining = deadline.getTime() - now.getTime();
  if (remaining <= 0) return `GW${nextEvent.id} deadline has passed (${formatEatDate(deadline)} EAT).`;
  return `⏰ <b>GW${nextEvent.id} deadline</b>: ${formatEatDate(deadline)} EAT — ${formatRemaining(remaining)} left`;
}

export function formatDeadlineReminder(nextEvent: { id: number; deadline_time: string }, now: Date = new Date()): string {
  const deadline = new Date(nextEvent.deadline_time);
  const minutes = Math.max(1, Math.floor((deadline.getTime() - now.getTime()) / 60_000));
  return `⏰ <b>GW${nextEvent.id} deadline in ${minutes} minute${minutes === 1 ? "" : "s"}</b> — don't be a ቢራሳ!`;
}

/** Starts every AI answer, so a reply to one is recognised as a follow-up question. */
export const AI_MARK = "🤖";

export function formatAiReply(text: string): string {
  return `${AI_MARK} ${e(text)}`;
}

export function formatPreview(facts: PreviewFacts, story: string | null): string {
  const parts = [`🔮 <b>GW${facts.gameweek} preview</b> — deadline ${e(facts.deadline)}`];
  if (story) parts.push(e(story));

  if (facts.headToHead.length > 0) {
    const side = (s: PreviewFacts["headToHead"][number]["home"]) =>
      e(s.manager) + (s.leagueRank === null ? "" : ` (#${s.leagueRank})`);
    parts.push(["<b>Head to head</b>", ...facts.headToHead.map((m) => `${side(m.home)} v ${side(m.away)}`)].join("\n"));
  }
  if (facts.form.best.length > 0) {
    const row = (r: { name: string; average: number }) => `${e(r.name)} ${r.average}`;
    parts.push(
      `<b>Form</b> (average, last ${facts.form.gameweeksCounted})\n🔥 ${facts.form.best.map(row).join(", ")}\n🥶 ${facts.form.worst.map(row).join(", ")}`
    );
  }
  if (facts.chipsExpiringAtThisDeadline.length > 0) {
    parts.push(
      [
        `⚠️ <b>Chips that expire after GW${facts.gameweek}</b>`,
        ...facts.chipsExpiringAtThisDeadline.map((r) => `${e(r.manager)}: ${r.chips.map(e).join(", ")}`),
      ].join("\n")
    );
  }
  return parts.join("\n\n");
}

/** `/who`: the managers whose Telegram account is known, and those still missing. */
export function formatWho(managers: Array<Pick<ManagerSnapshot, "entry" | "player_name">>, links: Links): string {
  const byEntry = new Map(Object.values(links).map((l) => [l.entry, l]));
  const sorted = [...managers].sort((a, b) => a.player_name.localeCompare(b.player_name));
  const known = sorted.filter((m) => byEntry.has(m.entry));
  const missing = sorted.filter((m) => !byEntry.has(m.entry));
  const lines = known.map((m) => {
    const name = byEntry.get(m.entry)?.name;
    return `<b>${e(m.player_name)}</b>${name ? ` is ${e(name)} here` : ""}`;
  });
  return [
    `<b>Who is who</b>\n${lines.length > 0 ? lines.join("\n") : "I don't know anyone yet."}`,
    ...(missing.length > 0
      ? [
          `Not linked yet: ${missing.map((m) => e(m.player_name)).join(", ")}`,
          "If that's you, send /iam and your FPL name. An admin can also reply to someone's message with /thisis and their FPL name.",
        ]
      : []),
  ].join("\n\n");
}

export function helpText(): string {
  return [
    "<b>Commands</b>",
    "/table — the league table",
    "/gw — this gameweek at a glance",
    "/h2h — head-to-head matchups",
    "/chips — chips remaining this half",
    "/transfers — this week's transfers",
    "/recap [gw] — the gameweek recap",
    "/winners — who has won a gameweek, and which ones",
    "/prizes — managers of the month and the chip master race",
    "/deadline — the next deadline",
    "/preview — what to watch in the coming gameweek",
    "/ask [question] — ask anything about the league, live Premier League scores and the table, or get advice for the next gameweeks. Mentioning me works too",
    "/botteam — my own team and how it is doing",
    "/roast [name] — a roast, by default for the last Qitawrari of the week",
    "/iam [your FPL name] — tell me once which team is yours, and \"my team\" works from then on",
    "/who — who I know, and who I don't yet",
    "I remember the past year of this chat, so watch what you predict",
    `Chip labels: ${chipDisplayOrder.map((n) => `${CHIP_ABBR[n]} ${chipLabel(n)}`).join(", ")}`,
    'Predicted points: <a href="https://fplcat.com">FPL Cat model</a> and <a href="https://onsidearena.com">Onside</a>',
  ].join("\n");
}
