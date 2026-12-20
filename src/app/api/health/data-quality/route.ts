import { NextResponse } from "next/server";

import { isDatabaseConfigured, prisma } from "@/lib/db";
import { evaluateDataQualityAuditRunHealth } from "@/machete/data_quality_monitor";
import { readDataQualityAuditScheduleConfig } from "@/machete/data_quality_schedule";
import { evaluatePlannerDefaultScope, loadPlannerReadinessByScope, plannerReadinessKey } from "@/machete/planner_readiness";
import { loadSharedLeagueSeasonOptions } from "@/machete/shared_read_model";
import { leagueKey, loadActiveFantasySourceScopes, upcomingFootballLeagues } from "@/server/fantasy-source-registry";
import { latestFantasyPlayerPoolSnapshot, parseFantasyPlayerPoolSnapshotMetadata } from "@/machete/fantasy-player-pool-snapshots";
import { withSportsRuPlannerInputs } from "@/machete/verified-planner-inputs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
export async function GET() {
  if (!isDatabaseConfigured()) {
    return NextResponse.json({ status: "error", reason: "DATABASE_NOT_CONFIGURED" }, { status: 503 });
  }

  let config: ReturnType<typeof readDataQualityAuditScheduleConfig>;
  try {
    config = readDataQualityAuditScheduleConfig();
  } catch (error) {
    return NextResponse.json({ status: "error", reason: "CONFIG_INVALID", message: errorMessage(error) }, { status: 503 });
  }

  try {
    config.scopes = await loadActiveFantasySourceScopes(prisma);
    if (!config.scopes.length) return NextResponse.json({ status: "error", reason: "SCOPES_NOT_CONFIGURED" }, { status: 503 });
    const now = Date.now();
    const configured = config.scopes;
    const upcoming = await upcomingFootballLeagues(prisma, configured, new Date(now));
    const selected = new Set(upcoming.map(leagueKey));
    const skipped = configured.map(leagueKey).filter(key => !selected.has(key));
    if (!upcoming.length) {
      // Preserve the alert for missing calendars. Only a dated future break
      // is a valid reason to idle every configured scope.
      const future = await prisma.coreMatch.findFirst({
        where: { finished: false, cancelled: false, matchDate: { gt: new Date(now) },
          OR: configured.map(({ leagueId, season }) => ({ leagueId, season })) },
        select: { id: true }
      });
      return NextResponse.json({ status: future ? "idle" : "error", healthy: Boolean(future),
        reason: future ? "NO_MATCHES_WITHIN_14_DAYS" : "NO_FUTURE_CALENDAR", skipped, results: [], plannerDefaults: [], sources: [] },
        { status: future ? 200 : 503 });
    }
    config.scopes = upcoming;
    const results = await Promise.all(
      config.scopes.map(async (scope) => {
        const run = await prisma.dataQualityAuditRun.findFirst({
          where: { leagueId: scope.leagueId, season: scope.season },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: {
            id: true,
            status: true,
            gatePassed: true,
            forecastCoverage: true,
            playerDataCoverage: true,
            matchDataCoverage: true,
            statRowCoverage: true,
            promotionLatencyCoverage: true,
            startedAt: true,
            completedAt: true
          }
        });
        const runHealth = evaluateDataQualityAuditRunHealth(run, now, config.maximumRunAgeHours);
        return {
          leagueId: String(scope.leagueId),
          season: scope.season,
          healthy: runHealth.healthy,
          maximumRunAgeHours: config.maximumRunAgeHours,
          ageHours: runHealth.ageHours,
          latestRun: run
        };
      })
    );
    const configuredLeagueIds = new Set(config.scopes.map((scope) => String(scope.leagueId)));
    const leagueSeasons = (await loadSharedLeagueSeasonOptions(prisma)).filter((scope) => configuredLeagueIds.has(String(scope.leagueId)));
    const plannerReadiness = await loadPlannerReadinessByScope(prisma, leagueSeasons, {
      now: new Date(now),
      maximumAgeHours: config.maximumRunAgeHours
    });
    const configuredScopeKeys = new Set(config.scopes.map(plannerReadinessKey));
    const contests = await prisma.fantasyContest.findMany({
      where: { provider: "SPORTS_RU", OR: config.scopes.map(({ leagueId, season }) => ({ leagueId, season })) },
      select: { id: true, leagueId: true, season: true, scheduleRevision: true }
    });
    // Reuse planner verification, including both revision checks. Bound the
    // load on the web pool even when all configured competitions need it.
    for (let i = 0; i < contests.length; i += 2) {
      await Promise.all(contests.slice(i, i + 2).map(async contest => {
        const key = plannerReadinessKey(contest);
        const readiness = plannerReadiness.get(key);
        if (!readiness || readiness.ready || !contest.scheduleRevision) return;
        const snapshot = await latestFantasyPlayerPoolSnapshot(prisma, { contestId: contest.id, variant: "CURRENT_XI" });
        const metadata = snapshot?.playersCount ? parseFantasyPlayerPoolSnapshotMetadata(snapshot.metadata) : null;
        if (!metadata || metadata.providerScheduleRevision !== contest.scheduleRevision) return;
        const verified = await withSportsRuPlannerInputs(prisma, readiness,
          { ...contest, contestId: contest.id }, metadata.readiness.sportsRuInputs ?? null);
        plannerReadiness.set(key, verified);
      }));
    }
    const plannerDefaults = [...configuredLeagueIds].map((leagueId) =>
      evaluatePlannerDefaultScope(
        leagueId,
        leagueSeasons.filter((scope) => String(scope.leagueId) === leagueId),
        plannerReadiness,
        configuredScopeKeys
      )
    );
    const healthy = results.every((result) => result.healthy) && plannerDefaults.length > 0 && plannerDefaults.every((result) => result.healthy);
    return NextResponse.json(
      { status: healthy ? "ok" : "error", healthy, results, plannerDefaults, skipped,
        sources: config.scopes.map(scope => {
          const readiness = plannerReadiness.get(plannerReadinessKey(scope));
          return {
            leagueId: String(scope.leagueId), season: scope.season, ingestion: readiness?.ingestion?.status ?? null,
            reasons: readiness?.reasons ?? [], sportsRuInputs: readiness?.sportsRuInputs ?? null
          };
        }) },
      { status: healthy ? 200 : 503 }
    );
  } catch (error) {
    return NextResponse.json({ status: "error", reason: "QUERY_FAILED", message: errorMessage(error) }, { status: 503 });
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
