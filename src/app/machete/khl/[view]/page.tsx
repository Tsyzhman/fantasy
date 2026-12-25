/** @spec spec://modules/khl/FEAT-011-khl-module-and-rules#navigation */
import { I18nText } from "@/components/i18n-text";
import { notFound } from "next/navigation";
import { requireCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { MacheteShell } from "@/components/machete/MacheteShell";
import { KhlSquadPlanner, type KhlViewPreferences } from "@/components/khl/KhlSquadPlanner";
import { khlEnabled } from "@/server/khl/access";
import { serializeInitialPool } from "@/khl/player-pool-wire";
import { readKhlPlannerSnapshot, type PlannerViewQuery } from "@/server/khl/planner-snapshot";
import { readKhlSyncStatus } from "@/server/khl/sync-status";
export const dynamic = "force-dynamic";
export default async function KhlPage({ params, searchParams }: { params: Promise<{ view: string }>; searchParams: Promise<PlannerViewQuery> }) {
  if (!khlEnabled()) notFound();
  const user = await requireCurrentUser();
  const { view } = await params;
  if (view !== "squad" && view !== "players" && view !== "calendar") notFound();
  const query = await searchParams;
  const snapshot = await readKhlPlannerSnapshot(prisma, user.id, query, view);
  if (!snapshot && (query.contestId || query.squadId)) notFound();
  if (!snapshot) return <MacheteShell compact><section className="py-6"><h1 className="text-2xl font-bold">Fantasy КХЛ</h1><p className="mt-3"><I18nText en={"The contest has not been imported yet. The catalogue and calendar will appear after the season and sources have been verified."} ru={"Турнир ещё не импортирован. Каталог и календарь появятся после проверки сезона и загрузки источников."}/></p></section></MacheteShell>;
  const { contest, squad, weeks, capitalUnits, hydrated, preferences } = snapshot;
  const [protocolSource, syncStatus] = await Promise.all([
    prisma.khlSourceContract.findUnique({ where: { provider: "KHL_PROTOCOL" }, select: { coverage: true } }),
    readKhlSyncStatus(prisma, contest.id, contest.publishedAt)
  ]);
  const protocolError = (protocolSource?.coverage as { accessError?: string } | null)?.accessError;
  const protocolNotice = protocolError ? `Автообновление протоколов приостановлено${protocolError.includes("HTTP_403") ? ": КХЛ блокирует запросы сервера" : ": источник недоступен"}. Показаны сохранённые данные.` : undefined;
  return <MacheteShell compact><KhlSquadPlanner key={`${user.id}:${contest.id}:${squad?.id ?? "new"}`} contestId={contest.id} season={contest.season.label} protocolNotice={protocolNotice} syncStatus={syncStatus} initialPreferences={preferences?.schemaVersion === 1 ? preferences.preferences as KhlViewPreferences : {}} players={serializeInitialPool(hydrated)} weeks={weeks.map(w => ({ ...w, startsAt: w.startsAt?.toISOString() ?? null, endsAt: w.endsAt?.toISOString() ?? null }))} initialSquad={squad ? { id: squad.id, contestId: squad.contestId, name: squad.name, revision: squad.revision, bankUnits: squad.bankUnits, capitalUnits, entries: squad.entries.map(e => ({ id: e.fantasyPlayerId, keepForOptimizer: e.keepForOptimizer })) } : null} tab={view}/></MacheteShell>;
}
