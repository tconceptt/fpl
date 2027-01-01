import { notFound } from "next/navigation";
import { DashboardLayout } from "@/components/layout/dashboard-layout";
import { PageHeader } from "@/components/page-header";
import { BreakdownTable } from "@/components/team/breakdown-table";
import { ChipBadge } from "@/components/ui/chip-badge";
import { leagueConfig } from "@/config/league";
import { getChipInfo } from "@/lib/chip-info";
import { withUpstreamCounter, logTelemetry } from "@/lib/fpl/telemetry";
import { resolveGwParam, type GwSearchParams } from "@/lib/gw-param";
import { cn } from "@/lib/utils";
import { getBotTeam, hiddenBotTeam, levelPlace, ordinal } from "@/services/bot-team";
import { getLeagueSnapshot, InvalidGameweekError } from "@/services/league";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** The bot's own team (services/bot-team.ts), and a table in which everyone starts when it joined. */
export default async function BotTeamPage({ searchParams }: { searchParams: Promise<GwSearchParams> }) {
  const gameweekParam = resolveGwParam("/bot", await searchParams);
  const gw = gameweekParam === null ? undefined : Number(gameweekParam);
  if (gw !== undefined && (!Number.isInteger(gw) || gw < 1)) notFound();

  const { snapshot, view, hidden } = await withUpstreamCounter(async () => {
    try {
      const snapshot = await getLeagueSnapshot(gw);
      const [view, hidden] = await Promise.all([getBotTeam(snapshot), hiddenBotTeam()]);
      return { snapshot, view, hidden };
    } catch (error) {
      if (error instanceof InvalidGameweekError) notFound();
      throw error;
    } finally {
      logTelemetry("/bot");
    }
  });

  const chipInfo = getChipInfo(view?.chip);
  const figures = view && [
    { label: `GW${view.gw}`, value: view.netPoints, note: view.hit > 0 ? `after a −${view.hit} hit` : view.playersToStart > 0 ? `${view.playersToStart} still to play` : `ahead of ${view.beat} of ${view.managers}` },
    { label: `Since GW${view.since}`, value: view.total, note: `${ordinal(levelPlace(view.levelTable))} of ${view.levelTable.length}` },
    { label: "Predicted", value: view.predicted ?? "–", note: "before the deadline" },
  ];

  return (
    <DashboardLayout>
      <div className="space-y-4 sm:space-y-6 text-white">
        <PageHeader
          title={leagueConfig.botTeam.name}
          description="The bot's own team. It plays by FPL's rules as a guest and can't win prizes."
          currentGameweek={snapshot.currentGameweek}
          selectedGameweek={snapshot.selectedGameweek}
          showGameweekSelector
        />

        {hidden && (
          <p className="rounded-lg border border-purple-500/30 bg-purple-950/30 px-3 py-2 text-sm text-purple-100">
            The GW{hidden.gw} team is picked. It shows here after the deadline: {hidden.deadline}.
          </p>
        )}

        {!view || !figures ? (
          <p className="text-sm text-white/60">The bot has no team to show in gameweek {snapshot.selectedGameweek}.</p>
        ) : (
          <div className="grid gap-4 sm:gap-6 lg:grid-cols-[3fr_2fr]">
            <div className="space-y-3 min-w-0">
              <dl className="grid grid-cols-3 gap-2">
                {figures.map((f) => (
                  <div key={f.label} className="rounded-lg bg-white/5 px-3 py-2">
                    <dt className="text-xs text-white/50">{f.label}</dt>
                    <dd className="text-xl font-bold tabular-nums">{f.value}</dd>
                    <dd className="text-xs text-white/60">{f.note}</dd>
                  </div>
                ))}
              </dl>
              {(view.reason || chipInfo || view.transfers.length > 0) && (
                <div className="rounded-lg border border-white/10 px-3 py-2.5 text-sm space-y-1.5">
                  {chipInfo && (
                    <p className="flex items-center gap-2 text-white/80">
                      <ChipBadge abbr={chipInfo.abbr} label={chipInfo.label} color={chipInfo.color} /> {chipInfo.label} played
                    </p>
                  )}
                  {view.transfers.map((t) => (
                    <p key={t.out} className="text-white/80">
                      {t.out} → {t.in}
                    </p>
                  ))}
                  {view.reason && <p className="text-white/90 leading-relaxed">{view.reason}</p>}
                </div>
              )}
              <BreakdownTable players={view.players} activeChip={view.chip} />
            </div>

            <section className="min-w-0">
              <h2 className="text-sm font-bold mb-2">Everyone since GW{view.since}</h2>
              <ol className="rounded-lg border border-white/10 overflow-hidden text-sm">
                {view.levelTable.map((row, index) => (
                  <li
                    key={`${row.name}-${row.manager}`}
                    className={cn(
                      "flex items-center px-3 py-2 border-b border-white/5 last:border-b-0",
                      row.isBot ? "bg-purple-900/40" : index % 2 === 0 ? "bg-gray-800/50" : "bg-gray-900/50"
                    )}
                  >
                    <span className="w-7 shrink-0 font-bold tabular-nums text-white/70">
                      {1 + view.levelTable.filter((r) => r.points > row.points).length}
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="block truncate font-semibold leading-tight">{row.name}</span>
                      <span className="block truncate text-xs text-white/60 leading-tight">{row.manager}</span>
                    </span>
                    <span className="font-bold tabular-nums">{row.points}</span>
                  </li>
                ))}
              </ol>
            </section>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
