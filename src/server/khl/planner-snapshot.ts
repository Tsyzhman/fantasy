/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api
 * @spec spec://modules/khl/FEAT-012-khl-squad#layout */
import { Prisma, type PrismaClient } from "@prisma/client";
import { hydratePlayers, playerScope } from "./read-model";

export type PlannerViewQuery = { contestId?: string; squadId?: string; new?: string };

export function readKhlPlannerSnapshot(db: PrismaClient, userId: string, query: PlannerViewQuery, view: "squad" | "players" | "calendar") {
  const calendarOnly = view === "calendar";
  return db.$transaction(async tx => {
    const contest = await tx.khlContest.findFirst({
      where: query.contestId ? { id: query.contestId } : undefined,
      select: playerScope, orderBy: { id: "asc" }
    });
    if (!contest) return null;
    const contestId = contest.id;
    const squad = query.new === "1" && !query.squadId ? null : await tx.khlUserSquad.findFirst({
      where: { userId, contestId, ...(query.squadId ? { id: query.squadId } : {}) },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      include: { baseline: true, entries: { orderBy: { slotIndex: "asc" } } }
    });
    if (query.squadId && !squad) return null;
    const preferences = await tx.khlUserViewPreference.findUnique({
      where: { userId_contestId_viewKey: { userId, contestId, viewKey: "planner" } }
    });
    const weeks = await tx.khlFantasyWeek.findMany({
      where: { contestId }, orderBy: { providerWeekId: "asc" }, take: 100
    });
    const rows = calendarOnly ? [] : await tx.khlFantasyPlayer.findMany({
      where: { contestId }, orderBy: { id: "asc" }, take: 1001
    });
    if (rows.length > 1000) throw new Error("KHL_CATALOG_OVERFLOW");
    const baselineIds = Array.isArray(squad?.baseline?.entries) ? squad.baseline.entries as string[] : [];
    const holdings = calendarOnly && baselineIds.length === 17
      ? await tx.khlFantasyPlayer.findMany({ where: { contestId, id: { in: baselineIds } }, select: { currentPriceUnits: true } })
      : rows.filter(p => baselineIds.includes(p.id));
    const capitalUnits = squad?.baseline && holdings.length === 17 && holdings.every(p => p.currentPriceUnits !== null)
      ? squad.baseline.bankUnits + holdings.reduce((n, p) => n + p.currentPriceUnits!, 0) : 20000;
    const hydrated = view === "calendar" ? [] : await hydratePlayers(tx, rows, { contest, deferForecast: true, initialView: view });
    return { contest, squad, preferences, weeks, capitalUnits, hydrated };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15000 });
}
