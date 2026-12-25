import { Prisma, type IngestionJob, type PrismaClient } from "@prisma/client";

import { FantasyPointsRepository } from "@/machete/fantasy_repositories";
import { enqueueCurrentXiTeamsSnapshotRefresh } from "@/machete/fantasy-player-pool-refresh-queue";
import { calculate_fantasy_points_for_match } from "@/machete/fantasy_points_engine";
import { applyStartingXiFromCompletedMatch } from "@/machete/starting-xi-from-match";

import { createFotMobClient, type FotMobClient } from "./fotmob_client";
import { FotMobAccessError } from "@/providers/fotmob/client";
import { PublishedCalendarReader, publishedFixture, type SubscriptionEvidence } from "./subscription-recovery";
import { historicalProtocolGaps, knownFixtureCandidates, protocolCounts, verifyKnownFixture, type KnownFixture, type RecoveryEvidence } from "./fixture-recovery";
import {
  ingest_match,
  persist_match_payload,
  discover_matches_for_scope,
  fixtureRequiresDetailedPayload,
  reparse_match,
  upsert_discovered_fixture,
  type IngestMatchResult
} from "./ingestion";
import type { IngestionScope } from "./ingestion-scope";
import { canonicalLeagueIdForIdentity, dedupeAliases, expandScopesWithAliases, parseLeagueAliases, scopeCanonicalLeagueId, type LeagueAlias } from "./league-aliases";
import {
  enabledLeagueIngestionConfigs,
  configForLeague,
  INITIAL_BACKFILL_SEASON_WINDOW,
  scopesForCurrentSeasonLeagueBackfill,
  scopesForInitialBackfill,
  scopesForIncrementalUpdate
} from "./league-season-policy";
import { sourceIdToBigInt, SPORTS_RU_MATCH_SOURCE } from "./models";
import { mergeDataQualityTotals } from "./payload-normalization";
import { calendarNeedsReview, compareProviderCalendars } from "./provider-calendar-comparison";
import { CoreIngestionRepository } from "./repositories";
import { resolveProviderCurrentSeason, sync_league_season_rosters } from "./season-rosters";
import { ScopeTooBroadError } from "./scope-validation";

const activeStatuses = ["pending", "running"];
type IngestionJobType = "initial_backfill" | "incremental_update";
export type InitialBackfillMode = "current_league_47" | "full";

const defaultRuleset = {
  name: "Machete project fantasy model",
  version: "2025/26",
  rules: {
    engine: "project_fantasy_model",
    model_source: "MACHETE"
  }
};

type StartJobInput = {
  startedByUserId?: string | null;
  client?: FotMobClient;
  mode?: InitialBackfillMode;
  targetLeagueIds?: readonly number[];
};

type RunJobInput = {
  client?: FotMobClient;
};

type SequentialScopeResult = "continue" | "stop" | void;

export async function runSequentialScopesIndependently<T>(
  scopes: readonly T[],
  startIndex: number,
  runScope: (scope: T, scopeIndex: number) => Promise<SequentialScopeResult>,
  recordScopeFailure: (scope: T, scopeIndex: number, error: unknown) => Promise<void>
) {
  for (let scopeIndex = Math.max(0, startIndex); scopeIndex < scopes.length; scopeIndex += 1) {
    try {
      if (await runScope(scopes[scopeIndex], scopeIndex) === "stop") {
        return { stopped: true };
      }
    } catch (error) {
      await recordScopeFailure(scopes[scopeIndex], scopeIndex, error);
    }
  }
  return { stopped: false };
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
 * Older jobs had duplicate season scopes and no source_health. Check the actual
 * league set instead of inferring success from a row count or roster status. */
export async function lastCompleteDailyCalendar(prisma: PrismaClient, ids: number[]) {
  if (!ids.length) return null;
  const [last] = await prisma.$queryRaw<{ finished_at: Date }[]>`
    SELECT j.finished_at
    FROM ingestion_jobs j
    WHERE j.job_type = 'incremental_update' AND j.status IN ('completed','completed_with_errors')
      AND j.finished_at IS NOT NULL AND j.processed_scopes = j.total_scopes
      AND j.total_scopes >= ${ids.length} AND NOT (j.metadata ? 'target_league_ids')
      AND (SELECT count(DISTINCT s->>'source_league_id') = ${ids.length}
             AND bool_and(s->>'error_stage' IS DISTINCT FROM 'discovering_fixtures'
               AND CASE WHEN s->>'fixtures_discovered' ~ '^[0-9]{1,8}$' AND s->>'minimum_fixtures_required' ~ '^[0-9]{1,8}$'
                   THEN (s->>'fixtures_discovered')::int >= greatest(1,(s->>'minimum_fixtures_required')::int)
                   ELSE false END)
           FROM jsonb_array_elements(CASE WHEN jsonb_typeof(j.metadata->'completed_scopes')='array'
              THEN j.metadata->'completed_scopes' ELSE '[]'::jsonb END) s
           WHERE s->>'source_league_id' IN (${Prisma.join(ids.map(String))}))
    ORDER BY j.finished_at DESC LIMIT 1`;
  return last?.finished_at ?? null;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
export async function getIngestionAdminStatus(prisma: PrismaClient) {
  const [comparisons, activeJob, latestCompletedInitialBackfills, latestJob] = await Promise.all([
    compareProviderCalendars(prisma),
    prisma.ingestionJob.findFirst({
      where: { status: { in: activeStatuses } },
      orderBy: { updatedAt: "desc" }
    }),
    prisma.ingestionJob.findMany({
      where: { jobType: "initial_backfill", status: "completed" },
      orderBy: { finishedAt: "desc" },
      take: 100
    }),
    prisma.ingestionJob.findFirst({
      orderBy: { updatedAt: "desc" }
    })
  ]);
  const latestInitialBackfill = latestCompletedInitialBackfills.find((job) => isCompleteFullBackfill(job.metadata)) ?? null;
  const configs = enabledLeagueIngestionConfigs();
  const initialScopes = await scopesForInitialBackfillMode(prisma, "full");

  return {
    provider_calendar: { observations: comparisons.reduce((sum, row) => sum + row.observations, 0), alerts: comparisons.filter(calendarNeedsReview) },
    subscription: latestJob?.jobType === "incremental_update" && Array.isArray(metadataRecord(latestJob.metadata).completed_scopes)
      ? subscriptionHealth(metadataRecord(latestJob.metadata).completed_scopes as unknown as CompletedScopeMetadata[]) : null,
    last_complete_daily_calendar_at: await lastCompleteDailyCalendar(prisma, configs.map(c => c.league_id)),
    calendar_health: latestJob?.jobType === "incremental_update" && Array.isArray(metadataRecord(latestJob.metadata).completed_scopes)
      ? calendarHealth(metadataRecord(latestJob.metadata).completed_scopes as unknown as CompletedScopeMetadata[]) : null,
    initial_backfill_completed: Boolean(latestInitialBackfill),
    initial_backfill_completed_at: latestInitialBackfill?.finishedAt ?? null,
    total_configured_leagues: configs.length,
    total_configured_scopes: initialScopes.length,
    active_job: activeJob ? serializeIngestionJob(activeJob) : null,
    latest_job: latestJob ? serializeIngestionJob(latestJob) : null,
    latest_initial_backfill: latestInitialBackfill ? serializeIngestionJob(latestInitialBackfill) : null,
    start_seasons: {
      season_window: INITIAL_BACKFILL_SEASON_WINDOW,
      mode: "last_n_seasons",
      uefa_club_tournaments: "current_season_only"
    }
  };
}

export async function start_initial_backfill(prisma: PrismaClient, input: StartJobInput) {
  const mode = input.mode ?? "full";
  const targetLeagueIds = normalizeTargetLeagueIds(input.targetLeagueIds);
  const scopes = await scopesForInitialBackfillMode(prisma, mode, targetLeagueIds);
  const result = await createLockedJob(prisma, {
    jobType: "initial_backfill",
    data: {
      jobType: "initial_backfill",
      status: "pending",
      startedByUserId: input.startedByUserId ?? null,
      startedAt: new Date(),
      totalScopes: scopes.length,
      metadata: jsonValue({
        backfill_mode: mode,
        ...(targetLeagueIds ? { target_league_ids: targetLeagueIds } : {}),
        start_seasons: {
          season_window: mode === "current_league_47" ? 1 : INITIAL_BACKFILL_SEASON_WINDOW,
          mode: mode === "current_league_47" ? "current_league_47_current_season" : "last_n_seasons",
          uefa_club_tournaments: "current_season_only"
        }
      })
    }
  });

  if (!result.started) return { job: serializeIngestionJob(result.job), started: false };

  return { job: serializeIngestionJob(result.job), started: true };
}

export async function run_incremental_update(prisma: PrismaClient, input: StartJobInput) {
  const completedInitialBackfills = await prisma.ingestionJob.findMany({
    where: { jobType: "initial_backfill", status: "completed" },
    select: { id: true, metadata: true },
    orderBy: { finishedAt: "desc" },
    take: 100
  });
  const completedInitialBackfill = completedInitialBackfills.find((job) => isCompleteFullBackfill(job.metadata)) ?? null;
  if (!completedInitialBackfill) {
    throw new Error("Initial backfill must complete before incremental updates.");
  }

  const client = input.client ?? createFotMobClient();
  const targetLeagueIds = normalizeTargetLeagueIds(input.targetLeagueIds);
  // Only the worker resolves provider seasons. Queueing never needs a remote read.
  const scopes = await buildIncrementalScopes(prisma, client, targetLeagueIds, null);
  const result = await createLockedJob(prisma, {
    jobType: "incremental_update",
    data: {
      jobType: "incremental_update",
      status: "pending",
      startedByUserId: input.startedByUserId ?? null,
      startedAt: new Date(),
      totalScopes: scopes.length,
      metadata: jsonValue({
        incremental_only: true,
        ...(targetLeagueIds ? { target_league_ids: targetLeagueIds } : {})
      })
    }
  });

  if (!result.started) return { job: serializeIngestionJob(result.job), started: false };

  return { job: serializeIngestionJob(result.job), started: true };
}

export async function run_next_ingestion_job(prisma: PrismaClient, input: RunJobInput = {}) {
  const job = await runningJob(prisma);
  if (!job) return { job: null, ran: false };
  if (!canCurrentWorkerRunJob(job, input)) return { job: serializeIngestionJob(job), ran: false };

  return run_ingestion_job_by_id(prisma, job.id, input);
}

export async function run_ingestion_job_by_id(prisma: PrismaClient, jobId: string, input: RunJobInput = {}) {
  const job = await prisma.ingestionJob.findUnique({ where: { id: jobId } });
  if (!job) return { job: null, ran: false };
  if (!activeStatuses.includes(job.status)) return { job: serializeIngestionJob(job), ran: false };
  if (!canCurrentWorkerRunJob(job, input)) return { job: serializeIngestionJob(job), ran: false };

  const client = input.client ?? createFotMobClient();
  const access = new CalendarAccessWindow();
  const scopes = await scopesForJob(prisma, job, client, access);
  await runIngestionJob(prisma, job.id, job.jobType as IngestionJobType, scopes, client, access);

  const updatedJob = await prisma.ingestionJob.findUnique({ where: { id: job.id } });
  return { job: updatedJob ? serializeIngestionJob(updatedJob) : null, ran: true };
}

export async function cancel_running_ingestion(prisma: PrismaClient) {
  const job = await runningJob(prisma);
  if (!job) return { job: null, cancelled: false };

  const cancelledJob = await prisma.ingestionJob.update({
    where: { id: job.id },
    data: {
      status: "cancelled",
      finishedAt: new Date(),
      metadata: mergeMetadata(job.metadata, { cancel_requested: true })
    }
  });

  return { job: serializeIngestionJob(cancelledJob), cancelled: true };
}

export function serializeIngestionJob(job: IngestionJob) {
  return {
    id: job.id,
    job_type: job.jobType,
    status: job.status,
    started_by_user_id: job.startedByUserId,
    started_at: job.startedAt?.toISOString() ?? null,
    finished_at: job.finishedAt?.toISOString() ?? null,
    total_scopes: job.totalScopes,
    processed_scopes: job.processedScopes,
    total_matches: job.totalMatches,
    fetched_matches: job.fetchedMatches,
    skipped_matches: job.skippedMatches,
    failed_matches: job.failedMatches,
    current_league_id: job.currentLeagueId === null ? null : String(job.currentLeagueId),
    current_season: job.currentSeason,
    current_match_id: job.currentMatchId === null ? null : String(job.currentMatchId),
    error_message: job.errorMessage,
    metadata: job.metadata
  };
}

type DiscoveredScopeFixture = Awaited<ReturnType<typeof discover_matches_for_scope>>[number];

type ScopeAttemptProgress = {
  recovery?: RecoveryEvidence;
  subscription?: SubscriptionEvidence;
  failedIds?: string[];
  stage: string;
  rosterSynced: boolean;
  fixtureFailures: number;
  discoveredMatches: DiscoveredScopeFixture[];
};

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
async function runIngestionJob(prisma: PrismaClient, jobId: string, jobType: IngestionJobType, scopes: IngestionScope[], client: FotMobClient, access: CalendarAccessWindow) {
  const ingestionRepository = new CoreIngestionRepository(prisma);
  const ruleset = await new FantasyPointsRepository(prisma).createRuleset(defaultRuleset);
  const jobSnapshot = await prisma.ingestionJob.findUnique({
    where: { id: jobId },
    select: { status: true, metadata: true, processedScopes: true, startedAt: true }
  });
  if (!jobSnapshot || jobSnapshot.status === "cancelled") return;

  let jobMetadata: Prisma.JsonValue = jobSnapshot?.metadata ?? {};
  const mergeJobMetadata = (next: Record<string, unknown>) => {
    const merged = mergeMetadata(jobMetadata, next);
    jobMetadata = merged as Prisma.JsonValue;
    return merged;
  };
  let processedScopes = Math.max(0, jobSnapshot.processedScopes ?? 0);
  let hasScopeErrors = metadataBoolean(metadataRecord(jobMetadata), "has_scope_errors") ?? false;
  const canonicalLeagueIdsWithAliases = new Set(
    scopes
      .filter((scope) => scope.canonical_league_id && scope.canonical_league_id !== scope.league_id)
      .map((scope) => scope.canonical_league_id)
  );
  const scopeAttempts = new Map<number, ScopeAttemptProgress>();
  const subscriptions = new PublishedCalendarReader();
  let historical: Promise<KnownFixture[]> | undefined;
  const processedIds = new Set<string>();
  const daily = jobType === "incremental_update";

  try {
    await prisma.ingestionJob.update({
      where: { id: jobId },
      data: {
        status: "running",
        startedAt: jobSnapshot.startedAt ?? new Date()
      }
    });

    console.info(`[ingestion] Running ${jobType} job ${jobId} from scope ${processedScopes + 1}/${scopes.length}.`);

    const sequence = await runSequentialScopesIndependently(
      scopes,
      processedScopes,
      async (scope, scopeIndex) => {
      const canonicalLeagueId = scopeCanonicalLeagueId(scope);
      const isAliasScope = canonicalLeagueId !== scope.league_id;
      const hasAliasScopeForCanonical = canonicalLeagueIdsWithAliases.has(canonicalLeagueId);
      if (await isCancelled(prisma, jobId)) return "stop";

      const scopeOrdinal = scopeIndex + 1;
      const currentMetadata = metadataRecord(jobMetadata);
      const isResumingSameScope = metadataNumber(currentMetadata, "current_scope_index") === scopeOrdinal;
      const knownScopeTotal = isResumingSameScope ? metadataNumber(currentMetadata, "current_scope_total_matches") : null;
      const knownScopeProcessed = isResumingSameScope ? metadataNumber(currentMetadata, "current_scope_processed_matches") ?? 0 : 0;
      // A resumed scope is replayed from the beginning. Its previous attempt
      // must not poison the replacement result after the underlying failure is fixed.
      const attempt: ScopeAttemptProgress = {
        stage: "syncing_rosters",
        rosterSynced: false,
        fixtureFailures: 0,
        discoveredMatches: []
      };
      scopeAttempts.set(scopeIndex, attempt);

      await prisma.ingestionJob.update({
        where: { id: jobId },
        data: {
          currentLeagueId: BigInt(scope.league_id),
          currentSeason: scope.season,
          currentMatchId: null,
          metadata: mergeJobMetadata({
            current_scope_index: scopeOrdinal,
            current_scope_source_league_id: scope.league_id,
            current_scope_canonical_league_id: canonicalLeagueId,
            current_scope_total_matches: knownScopeTotal,
            current_scope_processed_matches: knownScopeProcessed,
            current_scope_fixture_failures: attempt.fixtureFailures,
            current_scope_roster_synced: null,
            current_scope_status: attempt.stage
          })
        }
      });

      console.info(
        `[ingestion] Scope ${scopeOrdinal}/${scopes.length}: league ${scope.league_id}${
          isAliasScope ? ` -> ${canonicalLeagueId}` : ""
        }, season ${scope.season}.`
      );

      try {
        console.info(`[ingestion] Scope ${scopeOrdinal}/${scopes.length}: syncing rosters.`);
        if (daily && access.paused()) throw new Error("CALENDAR_ACCESS_PAUSED");
        await sync_league_season_rosters(prisma, client, {
          leagueId: scope.league_id,
          canonicalLeagueId,
          season: scope.season,
          isCurrent: jobType === "incremental_update",
          deactivateMissing: !hasAliasScopeForCanonical
        });
        attempt.rosterSynced = true;
        await prisma.ingestionJob.update({
          where: { id: jobId },
          data: { metadata: mergeJobMetadata({ current_scope_roster_synced: true }) }
        });
        console.info(`[ingestion] Scope ${scopeOrdinal}/${scopes.length}: rosters synced.`);
      } catch (error) {
        hasScopeErrors = true;
        await prisma.ingestionJob.update({
          where: { id: jobId },
          data: {
            errorMessage: error instanceof Error ? error.message : "Unknown roster sync error",
            metadata: mergeJobMetadata({
              has_scope_errors: true,
              current_scope_roster_synced: false
            })
          }
        });
      }

      attempt.stage = "discovering_fixtures";
      console.info(`[ingestion] Scope ${scopeOrdinal}/${scopes.length}: discovering fixtures.`);
      let discoveredMatches: DiscoveredScopeFixture[];
      try {
        if (daily && access.paused()) throw new Error("CALENDAR_ACCESS_PAUSED");
        discoveredMatches = await discover_matches_for_scope(client, scope);
        access.reset();
        if (!discoveredMatches.length) throw new Error("Empty FotMob calendar");
      } catch (discoveryError) {
        if (daily && !access.paused()) access.observe(scope.league_id, discoveryError);
        // Keep the discovery failure (including zero fixture_ids) even if
        // every known match was verified. Aliases share the canonical queue.
        if (jobType === "incremental_update" && !isAliasScope && client.getKnownMatchPage
          && !(discoveryError instanceof ScopeTooBroadError)) {
          const subscription = await subscriptions.read(prisma, client, scope);
          if (subscription) attempt.subscription = subscription.evidence;
          const known = await knownFixtureCandidates(prisma, scope, new Date(), subscription?.changed);
          const fresh = subscription?.missing.map(game => ({ id: game.id, game })) ?? [];
          // Give active fixtures priority. Historical protocols share one
          // ten-match budget across all leagues, even with concurrent scopes.
          const older = scope.require_detailed_payloads
            ? await (historical ??= historicalProtocolGaps(prisma, scopes, new Date())) : [];
          const gaps = older.filter(row => row.leagueId === BigInt(canonicalLeagueId) && row.season === scope.season)
            .slice(0, Math.max(0, (scope.max_matches ?? 700) - known.length - fresh.length));
          const candidates = [...known, ...fresh, ...gaps].filter(row => !processedIds.has(String(row.id)));
          const recovery: RecoveryEvidence = {
            expected: candidates.map(row => String(row.id)), verified: [], detailed: [], promoted_sports: [],
            fixture_only: [], provisional: [], unresolved: [], failed: [], protocol_counts: {}
          };
          attempt.recovery = recovery;
          await prisma.ingestionJob.update({
            where: { id: jobId },
            data: {
              totalMatches: { increment: candidates.length - (isResumingSameScope ? knownScopeTotal ?? 0 : 0) },
              metadata: mergeJobMetadata({ current_scope_status: "reconciling_known_matches",
                current_scope_total_matches: candidates.length, current_scope_processed_matches: 0 })
            }
          });
          for (const [index, candidate] of candidates.entries()) {
            if (await isCancelled(prisma, jobId)) return "stop";
            const id = String(candidate.id);
            processedIds.add(id);
            let blocked = false;
            let fetched = false;
            try {
              const page = await client.getKnownMatchPage(id);
              const row: KnownFixture = "game" in candidate ? await publishedFixture(prisma, scope, candidate.game, page) : candidate;
              const { provisional, ...match } = verifyKnownFixture(row, page);
              recovery.verified.push(id);
              if (provisional) recovery.provisional.push(id);
              if (match.finished) recovery.protocol_counts[id] = protocolCounts(page);
              if (row.historicalGap && !recovery.protocol_counts[id].players) {
                recovery.fixture_only.push(id);
              } else if (match.finished) {
                const result = await persist_match_payload(prisma, page, {
                  expectedFixture: row, leagueId: canonicalLeagueId, season: scope.season, fetched: true, rawReceivedAt: new Date()
                });
                fetched = true;
                if (row.fromSubscription) subscription?.evidence.added.push(id);
                if (row.rawPayload?.source === SPORTS_RU_MATCH_SOURCE) recovery.promoted_sports.push(id);
                if (result.playerStatsParsed > 0) {
                  recovery.detailed.push(id);
                  await calculate_fantasy_points_for_match(prisma, result.matchId, ruleset.id);
                  await applyStartingXiFromCompletedMatch(prisma, {
                    matchId: result.matchId,
                    onTeamsChanged: (change, tx) => enqueueCurrentXiTeamsSnapshotRefresh(tx, change)
                  });
                } else recovery.fixture_only.push(id);
              } else {
                if (row.rawPayload?.source === SPORTS_RU_MATCH_SOURCE) throw new Error("Cannot replace Sports.ru with summary");
                if (!match.finished && !match.cancelled && +match.utcTime < Date.now() - 4 * 3_600_000) {
                  recovery.unresolved.push(id);
                } else if (row.fromSubscription) {
                  // A concurrent insert fails closed. Never update an unseen revision.
                  await prisma.coreMatch.create({ data: {
                    id: row.id, leagueId: row.leagueId, season: row.season, homeTeamId: row.homeTeamId,
                    awayTeamId: row.awayTeamId, source: "fotmob", ...match
                  } });
                  subscription?.evidence.added.push(id);
                } else {
                  const saved = await prisma.coreMatch.updateMany({
                    where: { id: row.id, updatedAt: row.updatedAt, leagueId: row.leagueId, season: row.season,
                      homeTeamId: row.homeTeamId, awayTeamId: row.awayTeamId, finished: row.finished },
                    data: match
                  });
                  if (saved.count !== 1) throw new Error("Match changed during reconciliation");
                  if (subscription?.evidence.changed.includes(id) && row.utcTime && +match.utcTime !== +row.utcTime)
                    subscription.evidence.corrected.push(id);
                }
                recovery.fixture_only.push(id);
              }
            } catch (error) {
              attempt.fixtureFailures++;
              blocked = error instanceof FotMobAccessError;
              const reason = error instanceof Error ? error.message.slice(0, 200) : "Unknown match error";
              recovery.failed.push({ id, reason });
              console.warn(`[ingestion] Known match ${id} failed: ${reason}`);
            }
            await prisma.ingestionJob.update({
              where: { id: jobId },
              data: {
                currentMatchId: candidate.id,
                ...(fetched ? { fetchedMatches: { increment: 1 } } : {}),
                ...(recovery.failed.at(-1)?.id === id ? { failedMatches: { increment: 1 } } : {}),
                metadata: mergeJobMetadata({
                  current_scope_processed_matches: index + 1,
                  current_scope_fixture_failures: attempt.fixtureFailures
                })
              }
            });
            if (blocked) break;
          }
          console.info(`[ingestion] Known matches ${canonicalLeagueId}: ${recovery.verified.length}/${candidates.length} verified, ${recovery.detailed.length} with players, ${recovery.failed.length} errors.`);
        }
        throw discoveryError;
      }
      attempt.discoveredMatches = discoveredMatches;
      console.info(`[ingestion] Scope ${scopeOrdinal}/${scopes.length}: discovered ${discoveredMatches.length} fixtures.`);
      const shouldIncrementTotalMatches = !isResumingSameScope || knownScopeTotal === null;
      // Fixture lists can be inserted, removed, or reordered between attempts.
      // Re-run the idempotent scope from the start instead of treating an old
      // ordinal as a stable cursor and silently skipping a newly inserted id.
      let currentScopeProcessedMatches = 0;
      attempt.stage = "ingesting_matches";
      await prisma.ingestionJob.update({
        where: { id: jobId },
        data: {
          ...(shouldIncrementTotalMatches ? { totalMatches: { increment: discoveredMatches.length } } : {}),
          metadata: mergeJobMetadata({
            current_scope_total_matches: discoveredMatches.length,
            current_scope_processed_matches: currentScopeProcessedMatches,
            current_scope_status: attempt.stage
          })
        }
      });

      for (const fixture of discoveredMatches) {
        if (await isCancelled(prisma, jobId)) return "stop";
        if (processedIds.has(fixture.id)) continue;
        processedIds.add(fixture.id);

        const matchId = sourceIdToBigInt(fixture.id, "match");
        if (!matchId) continue;

        await prisma.ingestionJob.update({
          where: { id: jobId },
          data: {
            currentLeagueId: BigInt(scope.league_id),
            currentSeason: scope.season,
            currentMatchId: matchId
          }
        });

        try {
          if (currentScopeProcessedMatches === 0 || (currentScopeProcessedMatches + 1) % 25 === 0) {
            console.info(
              `[ingestion] Scope ${scopeOrdinal}/${scopes.length}: fetching match ${currentScopeProcessedMatches + 1}/${discoveredMatches.length} (${fixture.id}).`
            );
          }
          const fallback = await prisma.rawMatchPayload.findFirst({
            where: { matchId, source: SPORTS_RU_MATCH_SOURCE }, select: { matchId: true }
          });
          if (fallback && (fixture.status !== "FINISHED" || scope.require_detailed_payloads === false)) {
            throw new Error("Cannot replace Sports.ru final with a non-final or summary fixture");
          }
          if (!fallback) await upsert_discovered_fixture(prisma, fixture, BigInt(canonicalLeagueId), scope.season);
          if (scope.require_detailed_payloads === false || !fixtureRequiresDetailedPayload(fixture)) {
            await prisma.ingestionJob.update({
              where: { id: jobId },
              data: {
                metadata: mergeJobMetadata({
                  current_scope_processed_matches: ++currentScopeProcessedMatches,
                  fixture_only_matches: (metadataNumber(metadataRecord(jobMetadata), "fixture_only_matches") ?? 0) + 1
                })
              }
            });
            await ingestionRepository.upsertCheckpoint({
              jobType,
              leagueId: BigInt(scope.league_id),
              season: scope.season,
              lastProcessedMatchId: matchId,
              lastProcessedDate: new Date(),
              cursor: { match_id: fixture.id }
            });
            continue;
          }
          const result = await ingest_match(prisma, fixture.id, {
            client,
            leagueId: canonicalLeagueId,
            season: scope.season,
            forceRefresh: scope.force_refresh,
            forceReparse: scope.force_reparse,
            requireDetailedPayload: scope.require_detailed_payloads
          });
          // Detailed match page data may omit round, score and status even
          // though the league fixture list has them. Keep fixture metadata
          // authoritative after detailed stats have been persisted.
          if (!fallback) await upsert_discovered_fixture(prisma, fixture, BigInt(canonicalLeagueId), scope.season);
          const shouldCalculateFantasy = await ensureNormalizedForFantasy(prisma, result, ruleset.id);
          if (shouldCalculateFantasy) {
            await calculate_fantasy_points_for_match(prisma, result.matchId, ruleset.id);
          }
          if (jobType === "incremental_update") {
            const startingXi = await applyStartingXiFromCompletedMatch(prisma, {
              matchId: result.matchId,
              onTeamsChanged: (change, tx) => enqueueCurrentXiTeamsSnapshotRefresh(tx, change)
            });
            const changedTeams = startingXi.teams.filter((team) => team.reason === "APPLIED");
            const teamsWithoutStarters = startingXi.teams.filter((team) => team.reason === "NO_STARTERS");
            const oversizedTeams = startingXi.teams.filter((team) => team.reason === "TOO_MANY_STARTERS");
            if (changedTeams.length > 0 || teamsWithoutStarters.length > 0 || oversizedTeams.length > 0) {
              console.info(
                `[ingestion] Starting XI from match ${result.matchId}: applied to ${changedTeams.length} team(s), `
                + `preserved ${teamsWithoutStarters.length} team(s) without starter data and `
                + `${oversizedTeams.length} team(s) with more than 11 starters.`
              );
            }
          }
          await prisma.ingestionJob.update({
            where: { id: jobId },
            data: {
              ...(result.skipped ? { skippedMatches: { increment: 1 } } : { fetchedMatches: { increment: result.fetched ? 1 : 0 } }),
              metadata: mergeJobMetadata({
                current_scope_processed_matches: ++currentScopeProcessedMatches,
                data_quality: mergeDataQualityTotals(metadataRecord(jobMetadata).data_quality, result.dataQuality)
              })
            }
          });
          if (currentScopeProcessedMatches % 25 === 0 || currentScopeProcessedMatches === discoveredMatches.length) {
            console.info(
              `[ingestion] Scope ${scopeOrdinal}/${scopes.length}: ${currentScopeProcessedMatches}/${discoveredMatches.length} matches processed.`
            );
          }
          await ingestionRepository.upsertCheckpoint({
            jobType,
            leagueId: BigInt(scope.league_id),
            season: scope.season,
            lastProcessedMatchId: result.matchId,
            lastProcessedDate: new Date(),
            cursor: { match_id: fixture.id }
          });
        } catch (error) {
          attempt.fixtureFailures += 1;
          (attempt.failedIds ??= []).push(fixture.id);
          hasScopeErrors = true;
          console.error(
            `[ingestion] Scope ${scopeOrdinal}/${scopes.length}: match ${fixture.id} failed: ${
              error instanceof Error ? error.message : "Unknown match ingestion error"
            }`
          );
          await prisma.ingestionJob.update({
            where: { id: jobId },
            data: {
              failedMatches: { increment: 1 },
              errorMessage: error instanceof Error ? error.message : "Unknown match ingestion error",
              metadata: mergeJobMetadata({
                current_scope_processed_matches: ++currentScopeProcessedMatches,
                current_scope_fixture_failures: attempt.fixtureFailures,
                has_scope_errors: true
              })
            }
          });
          if (scope.require_detailed_payloads && jobType !== "incremental_update") throw error;
        }
      }

      processedScopes = scopeIndex + 1;
      const minimumMatches = scope.league_id === canonicalLeagueId
        ? configForLeague(canonicalLeagueId)?.minimum_matches ?? 1
        : 1;
      const discoveryComplete = discoveredMatches.length >= minimumMatches;
      if (!discoveryComplete) hasScopeErrors = true;
      const scopeStatus = attempt.rosterSynced && attempt.fixtureFailures === 0 && discoveryComplete ? "completed" : "completed_with_errors";
      const completedScopes = upsertCompletedScope(metadataRecord(jobMetadata).completed_scopes, {
        source_league_id: scope.league_id,
        canonical_league_id: canonicalLeagueId,
        season: scope.season,
        status: scopeStatus,
        roster_synced: attempt.rosterSynced,
        fixture_failures: attempt.fixtureFailures,
        failed_fixture_ids: attempt.failedIds ?? [],
        fixtures_discovered: discoveredMatches.length,
        upcoming_fixtures_discovered: discoveredMatches.filter((fixture) => fixture.status === "SCHEDULED").length,
        fixture_ids: discoveredMatches.map((fixture) => String(fixture.id)),
        upcoming_fixture_ids: discoveredMatches
          .filter((fixture) => fixture.status === "SCHEDULED")
          .map((fixture) => String(fixture.id)),
        minimum_fixtures_required: minimumMatches,
        finished_at: new Date().toISOString()
      });
      await prisma.ingestionJob.update({
        where: { id: jobId },
        data: {
          processedScopes,
          currentMatchId: null,
          metadata: mergeJobMetadata({
            current_scope_index: null,
            current_scope_total_matches: null,
            current_scope_processed_matches: null,
            current_scope_fixture_failures: null,
            current_scope_roster_synced: null,
            completed_scopes: completedScopes,
            has_scope_errors: hasScopeErrors,
            current_scope_status: "between_scopes"
          }),
          ...(!discoveryComplete
            ? { errorMessage: `League ${canonicalLeagueId} / ${scope.season} returned ${discoveredMatches.length} fixtures; minimum ${minimumMatches} required.` }
            : {})
        }
      });
      console.info(`[ingestion] Scope ${scopeOrdinal}/${scopes.length} completed.`);
      return "continue";
      },
      async (scope, scopeIndex, error) => {
        const canonicalLeagueId = scopeCanonicalLeagueId(scope);
        const scopeOrdinal = scopeIndex + 1;
        const attempt = scopeAttempts.get(scopeIndex) ?? {
          stage: "starting_scope",
          rosterSynced: false,
          fixtureFailures: 0,
          discoveredMatches: []
        };
        const errorMessage = error instanceof Error ? error.message : "Unknown scope ingestion error";
        const minimumMatches = scope.league_id === canonicalLeagueId
          ? configForLeague(canonicalLeagueId)?.minimum_matches ?? 1
          : 1;
        const completedScopes = upsertCompletedScope(metadataRecord(jobMetadata).completed_scopes, {
          source_league_id: scope.league_id,
          canonical_league_id: canonicalLeagueId,
          season: scope.season,
          status: "completed_with_errors",
          roster_synced: attempt.rosterSynced,
          fixture_failures: attempt.fixtureFailures,
          failed_fixture_ids: attempt.failedIds ?? [],
          ...(attempt.recovery ? { known_fixture_recovery: attempt.recovery } : {}),
          ...(attempt.subscription ? { calendar_subscription: attempt.subscription } : {}),
          fixtures_discovered: attempt.discoveredMatches.length,
          upcoming_fixtures_discovered: attempt.discoveredMatches.filter((fixture) => fixture.status === "SCHEDULED").length,
          fixture_ids: attempt.discoveredMatches.map((fixture) => String(fixture.id)),
          upcoming_fixture_ids: attempt.discoveredMatches
            .filter((fixture) => fixture.status === "SCHEDULED")
            .map((fixture) => String(fixture.id)),
          minimum_fixtures_required: minimumMatches,
          error_stage: attempt.stage,
          error_message: errorMessage,
          finished_at: new Date().toISOString()
        });
        const scopeErrors = upsertScopeError(metadataRecord(jobMetadata).scope_errors, {
          source_league_id: scope.league_id,
          canonical_league_id: canonicalLeagueId,
          season: scope.season,
          stage: attempt.stage,
          message: errorMessage,
          finished_at: new Date().toISOString()
        });
        hasScopeErrors = true;
        processedScopes = scopeIndex + 1;

        console.error(
          `[ingestion] Scope ${scopeOrdinal}/${scopes.length}: league ${scope.league_id}`
          + `${scope.league_id === canonicalLeagueId ? "" : ` -> ${canonicalLeagueId}`}`
          + `, season ${scope.season}, failed at ${attempt.stage}: ${errorMessage}. Continuing with the next scope.`
        );
        await prisma.ingestionJob.update({
          where: { id: jobId },
          data: {
            processedScopes,
            currentMatchId: null,
            errorMessage,
            metadata: mergeJobMetadata({
              current_scope_index: null,
              current_scope_total_matches: null,
              current_scope_processed_matches: null,
              current_scope_fixture_failures: null,
              current_scope_roster_synced: null,
              current_scope_status: "between_scopes",
              completed_scopes: completedScopes,
              scope_errors: scopeErrors,
              has_scope_errors: true
            })
          }
        });
      }
    );
    if (sequence.stopped) return;

    const scopeRows = metadataRecord(jobMetadata).completed_scopes;
    const sourceHealth = calendarHealth(Array.isArray(scopeRows) ? scopeRows as unknown as CompletedScopeMetadata[] : []);
    const published = subscriptionHealth(Array.isArray(scopeRows) ? scopeRows as unknown as CompletedScopeMetadata[] : []);
    if (published) console.info(JSON.stringify({ scope: "fotmob-subscriptions", ...published }));
    if (sourceHealth.missing || sourceHealth.rostersMissing) {
      console.warn(JSON.stringify({ scope: "fotmob-coverage", ...sourceHealth }));
    }
    if (daily) {
      // A reporting error must never undo a successful ingestion.
      try {
        const reports = await compareProviderCalendars(prisma);
        console.info(JSON.stringify({ scope: "provider-calendar", reports }));
      } catch {
        console.warn(JSON.stringify({ scope: "provider-calendar", unavailable: true }));
      }
    }
    const completedCanonicalScopes = aggregateCompletedCanonicalScopes(scopes, metadataRecord(jobMetadata).completed_scopes);
    const finalHasScopeErrors = completedCanonicalScopes.some((scope) => scope.status !== "completed");
    await prisma.ingestionJob.update({
      where: { id: jobId },
      data: {
        status: finalHasScopeErrors ? "completed_with_errors" : "completed",
        finishedAt: new Date(),
        currentLeagueId: null,
        currentSeason: null,
        currentMatchId: null,
        metadata: mergeJobMetadata({
          current_scope_index: null,
          current_scope_total_matches: null,
          current_scope_processed_matches: null,
          current_scope_status: "completed",
          has_scope_errors: finalHasScopeErrors,
          source_health: sourceHealth,
          completed_canonical_scopes: completedCanonicalScopes
        })
      }
    });
    console.info(`[ingestion] ${jobType} job ${jobId} completed.`);
  } catch (error) {
    console.error(
      `[ingestion] ${jobType} job ${jobId} failed: ${error instanceof Error ? error.message : "Unknown ingestion job error"}`
    );
    const status = error instanceof ScopeTooBroadError ? "failed" : "failed";
    await prisma.ingestionJob.update({
      where: { id: jobId },
      data: {
        status,
        finishedAt: new Date(),
        errorMessage: error instanceof Error ? error.message : "Unknown ingestion job error"
      }
    });
  }
}

async function ensureNormalizedForFantasy(prisma: PrismaClient, result: IngestMatchResult, rulesetId: bigint) {
  if (!result.skipped) return result.playerStatsParsed > 0;

  const [teamStatsCount, playerStatsCount, fantasyPointsCount] = await Promise.all([
    prisma.matchTeamStat.count({ where: { matchId: result.matchId } }),
    prisma.matchPlayerStat.count({ where: { matchId: result.matchId } }),
    prisma.fantasyPoint.count({
      where: {
        matchId: result.matchId,
        rulesetId
      }
    })
  ]);

  if (playerStatsCount === 0) return false;

  const raw = teamStatsCount === 0
    ? await prisma.rawMatchPayload.findUnique({
        where: { matchId: result.matchId },
        select: { matchId: true }
      })
    : null;
  if (raw) {
    const reparsed = await reparse_match(prisma, result.matchId);
    return reparsed.playerStatsParsed > 0;
  }

  return fantasyPointsCount < playerStatsCount;
}

async function runningJob(prisma: PrismaClient) {
  return prisma.ingestionJob.findFirst({
    where: { status: { in: activeStatuses } },
    orderBy: { updatedAt: "desc" }
  });
}

async function scopesForJob(prisma: PrismaClient, job: IngestionJob, client: FotMobClient, access: CalendarAccessWindow) {
  if (job.jobType === "initial_backfill") {
    return scopesForInitialBackfillMode(prisma, backfillModeFromMetadata(job.metadata), initialBackfillTargetLeagueIds(job.metadata));
  }
  if (job.jobType === "incremental_update") return buildIncrementalScopes(prisma, client, incrementalTargetLeagueIds(job.metadata), access);
  throw new Error(`Unsupported ingestion job type: ${job.jobType}`);
}

async function scopesForInitialBackfillMode(prisma: PrismaClient, mode: InitialBackfillMode, targetLeagueIds?: readonly number[]) {
  if (mode === "current_league_47" && targetLeagueIds) throw new Error("Target league ids require full initial-backfill mode.");
  const configs = targetLeagueIds
    ? enabledLeagueIngestionConfigs().filter((config) => targetLeagueIds.includes(config.league_id))
    : undefined;
  if (targetLeagueIds && configs?.length !== targetLeagueIds.length) {
    const configured = new Set(configs?.map((config) => config.league_id) ?? []);
    const missing = targetLeagueIds.filter((leagueId) => !configured.has(leagueId));
    throw new Error(`Initial backfill target contains disabled or unknown league ids: ${missing.join(", ")}.`);
  }
  const baseScopes = mode === "current_league_47" ? scopesForCurrentSeasonLeagueBackfill(47) : scopesForInitialBackfill(configs);
  return expandScopesWithAliases(baseScopes, await loadLeagueAliases(prisma));
}

function initialBackfillTargetLeagueIds(metadataValue: unknown) {
  const value = metadataRecord(metadataValue).target_league_ids;
  return Array.isArray(value) ? normalizeTargetLeagueIds(value.map(Number)) : undefined;
}

function backfillModeFromMetadata(metadataValue: unknown): InitialBackfillMode {
  return metadataRecord(metadataValue).backfill_mode === "current_league_47" ? "current_league_47" : "full";
}

function isCompleteFullBackfill(metadataValue: unknown) {
  return backfillModeFromMetadata(metadataValue) === "full" && initialBackfillTargetLeagueIds(metadataValue) === undefined;
}

function canCurrentWorkerRunJob(_job: IngestionJob, _input: RunJobInput) {
  // Pre-Turnstile-bypass era used to route `current_league_47` jobs to a
  // dedicated browser-mode worker because matchDetails required a real
  // Chromium session. The unified worker now handles every job type via the
  // unsigned playbyplay next-data endpoint, so there is nothing to gate on.
  return true;
}

async function createLockedJob(
  prisma: PrismaClient,
  input: {
    jobType: "initial_backfill" | "incremental_update";
    data: Prisma.IngestionJobCreateInput;
  }
) {
  return prisma.$transaction(async (tx) => {
    const lockRows = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(2026051901) AS locked`;
    if (!lockRows[0]?.locked) {
      const existing = await tx.ingestionJob.findFirst({
        where: { status: { in: activeStatuses } },
        orderBy: { updatedAt: "desc" }
      });
      if (existing) return { job: existing, started: false };
      throw new Error("Another ingestion start request is in progress.");
    }

    const existing = await tx.ingestionJob.findFirst({
      where: { status: { in: activeStatuses } },
      orderBy: { updatedAt: "desc" }
    });
    if (existing) return { job: existing, started: false };

    const job = await tx.ingestionJob.create({ data: input.data });
    return { job, started: true };
  });
}

async function isCancelled(prisma: PrismaClient, jobId: string) {
  const job = await prisma.ingestionJob.findUnique({
    where: { id: jobId },
    select: { status: true }
  });
  return job?.status === "cancelled";
}

export async function buildIncrementalScopes(
  prisma: PrismaClient,
  client: FotMobClient,
  targetLeagueIds?: readonly number[],
  access: CalendarAccessWindow | null = new CalendarAccessWindow()
) {
  const requestedLeagueIds = normalizeTargetLeagueIds(targetLeagueIds);
  const configs = requestedLeagueIds
    ? enabledLeagueIngestionConfigs().filter((config) => requestedLeagueIds.includes(config.league_id))
    : enabledLeagueIngestionConfigs();
  if (requestedLeagueIds && configs.length !== requestedLeagueIds.length) {
    const configured = new Set(configs.map((config) => config.league_id));
    const missing = requestedLeagueIds.filter((leagueId) => !configured.has(leagueId));
    throw new Error(`Incremental ingestion target contains disabled or unknown league ids: ${missing.join(", ")}.`);
  }
  const baseScopes = scopesForIncrementalUpdate(configs);
  const sharedLeagueSeasons = await prisma.leagueSeason.findMany({
    where: {
      source: "fotmob"
    },
    select: {
      leagueId: true,
      season: true
    }
  });
  const seasonsByLeagueId = new Map<number, string>();
  for (const league of sharedLeagueSeasons) {
    const leagueId = Number(league.leagueId);
    if (!Number.isFinite(leagueId)) continue;
    seasonsByLeagueId.set(leagueId, latestSeason(seasonsByLeagueId.get(leagueId), league.season));
  }

  // Tournaments can expand to several seasons which resolve to the very
  // same current season. Resolve once per league and retain unique targets.
  const resolvedBaseScopes = new Map<string, IngestionScope>();
  const providerSeasons = new Map<number, string>();
  for (const scope of baseScopes) {
    const config = configs.find((candidate) => candidate.league_id === scope.league_id);
    const providerSeason = providerSeasons.get(scope.league_id)
      ?? (config && access && !access.paused()
        ? await resolveProviderCurrentSeason(client, config, scope.season, access)
        : scope.season);
    providerSeasons.set(scope.league_id, providerSeason);
    const season = latestSeason(scope.season, seasonsByLeagueId.get(scope.league_id));
    const latestProviderSeason = latestSeason(season, providerSeason);
    resolvedBaseScopes.set(`${scope.league_id}:${latestProviderSeason}`, {
      ...scope,
      season: latestProviderSeason,
      include_live: true,
      include_upcoming: true,
      force_refresh: false,
      force_reparse: false
    });
  }
  return expandScopesWithAliases([...resolvedBaseScopes.values()], await loadLeagueAliases(prisma));
}

function incrementalTargetLeagueIds(metadataValue: unknown) {
  const value = metadataRecord(metadataValue).target_league_ids;
  return Array.isArray(value) ? normalizeTargetLeagueIds(value.map(Number)) : undefined;
}

function normalizeTargetLeagueIds(value: readonly number[] | undefined) {
  if (value === undefined) return undefined;
  const normalized = [...new Set(value.filter((leagueId) => Number.isSafeInteger(leagueId) && leagueId > 0))].sort((a, b) => a - b);
  if (normalized.length === 0) throw new Error("At least one positive target league id is required.");
  return normalized;
}

async function loadLeagueAliases(prisma: PrismaClient): Promise<LeagueAlias[]> {
  const dbLeagues = await prisma.coreLeague.findMany({
    select: {
      id: true,
      name: true,
      country: true
    }
  });
  const aliases: LeagueAlias[] = parseLeagueAliases(process.env.MACHETE_FOTMOB_LEAGUE_ALIASES);

  for (const league of dbLeagues) {
    const sourceLeagueId = Number(league.id);
    if (!Number.isSafeInteger(sourceLeagueId) || sourceLeagueId <= 0) continue;

    const canonicalLeagueId = canonicalLeagueIdForIdentity({
      id: league.id,
      name: league.name,
      country: league.country
    });
    if (!canonicalLeagueId || canonicalLeagueId === sourceLeagueId) continue;

    aliases.push({ sourceLeagueId, canonicalLeagueId });
  }

  return dedupeAliases(aliases);
}

function latestSeason(first: string | undefined, second: string | undefined) {
  if (!first) return second ?? "";
  if (!second) return first;
  return seasonRank(second) > seasonRank(first) ? second : first;
}

function seasonRank(season: string) {
  const parts = season.match(/\d{2,4}/g);
  if (!parts?.length) return Number.NEGATIVE_INFINITY;

  const startYear = Number(parts[0]);
  if (!Number.isFinite(startYear)) return Number.NEGATIVE_INFINITY;

  let endYear = startYear;
  if (parts[1]) {
    endYear = Number(parts[1]);
    if (parts[1].length === 2) {
      endYear = Math.floor(startYear / 100) * 100 + endYear;
      if (endYear < startYear) endYear += 100;
    }
  }

  return endYear * 10_000 + startYear;
}

function mergeMetadata(current: Prisma.JsonValue, next: Record<string, unknown>) {
  const base = current && typeof current === "object" && !Array.isArray(current) ? current : {};
  return jsonValue({ ...base, ...next });
}

function jsonValue(value: unknown): Prisma.InputJsonValue {
  if (value === null || value === undefined) return {};
  return value as Prisma.InputJsonValue;
}

function metadataRecord(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function metadataNumber(metadata: Record<string, unknown>, key: string) {
  const value = metadata[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function metadataBoolean(metadata: Record<string, unknown>, key: string) {
  const value = metadata[key];
  return typeof value === "boolean" ? value : null;
}

type CompletedScopeMetadata = {
  known_fixture_recovery?: RecoveryEvidence;
  calendar_subscription?: SubscriptionEvidence;
  failed_fixture_ids?: string[];
  source_league_id: number;
  canonical_league_id: number;
  season: string;
  status: "completed" | "completed_with_errors";
  roster_synced: boolean;
  fixture_failures: number;
  fixtures_discovered: number;
  upcoming_fixtures_discovered: number;
  fixture_ids?: string[];
  upcoming_fixture_ids?: string[];
  minimum_fixtures_required: number;
  error_stage?: string;
  error_message?: string;
  finished_at: string;
};

function upsertCompletedScope(value: unknown, next: CompletedScopeMetadata) {
  const scopes = Array.isArray(value)
    ? value.filter((item): item is CompletedScopeMetadata => Boolean(item) && typeof item === "object")
    : [];
  return [
    ...scopes.filter((scope) => !(
      Number(scope.source_league_id) === next.source_league_id
      && String(scope.season) === next.season
    )),
    next
  ];
}

type ScopeErrorMetadata = {
  source_league_id: number;
  canonical_league_id: number;
  season: string;
  stage: string;
  message: string;
  finished_at: string;
};

function upsertScopeError(value: unknown, next: ScopeErrorMetadata) {
  const errors = Array.isArray(value)
    ? value.filter((item): item is ScopeErrorMetadata => Boolean(item) && typeof item === "object")
    : [];
  return [
    ...errors.filter((error) => !(
      Number(error.source_league_id) === next.source_league_id
      && String(error.season) === next.season
    )),
    next
  ];
}

export function aggregateCompletedCanonicalScopes(scopes: IngestionScope[], value: unknown) {
  const completed = Array.isArray(value)
    ? value.filter((item): item is CompletedScopeMetadata => Boolean(item) && typeof item === "object")
    : [];
  const keys = new Map<string, { canonicalLeagueId: number; season: string; sourceLeagueIds: number[] }>();
  for (const scope of scopes) {
    const canonicalLeagueId = scopeCanonicalLeagueId(scope);
    const key = `${canonicalLeagueId}:${scope.season}`;
    const entry = keys.get(key) ?? { canonicalLeagueId, season: scope.season, sourceLeagueIds: [] };
    if (!entry.sourceLeagueIds.includes(scope.league_id)) entry.sourceLeagueIds.push(scope.league_id);
    keys.set(key, entry);
  }

  return [...keys.values()].map((entry) => {
    const rows = entry.sourceLeagueIds.map((sourceLeagueId) => completed.find((row) =>
      Number(row.source_league_id) === sourceLeagueId
      && Number(row.canonical_league_id) === entry.canonicalLeagueId
      && String(row.season) === entry.season
    ));
    const successful = rows.length > 0 && rows.every((row) => row?.status === "completed");
    const fixtureIds = new Set(rows.flatMap((row) => Array.isArray(row?.fixture_ids) ? row.fixture_ids.map(String) : []));
    const upcomingFixtureIds = new Set(rows.flatMap((row) =>
      Array.isArray(row?.upcoming_fixture_ids) ? row.upcoming_fixture_ids.map(String) : []
    ));
    const hasExactFixtureIds = rows.every((row) => Array.isArray(row?.fixture_ids));
    const hasExactUpcomingFixtureIds = rows.every((row) => Array.isArray(row?.upcoming_fixture_ids));
    return {
      league_id: entry.canonicalLeagueId,
      season: entry.season,
      status: successful ? "completed" : "completed_with_errors",
      source_league_ids: entry.sourceLeagueIds.sort((left, right) => left - right),
      fixtures_discovered: hasExactFixtureIds
        ? fixtureIds.size
        : rows.reduce((total, row) => total + (row?.fixtures_discovered ?? 0), 0),
      upcoming_fixtures_discovered: hasExactUpcomingFixtureIds
        ? upcomingFixtureIds.size
        : rows.reduce((total, row) => total + (row?.upcoming_fixtures_discovered ?? 0), 0),
      finished_at: rows.map((row) => row?.finished_at).filter((item): item is string => Boolean(item)).sort().at(-1) ?? null
    };
  });
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
export class CalendarAccessWindow {
  private denied = new Set<number>();
  private until = 0;
  reset() { this.denied.clear(); this.until = 0; }
  paused(now = Date.now()) {
    if (this.until && now >= this.until) this.reset();
    return this.until > now;
  }
  observe(league: number, error: unknown, now = Date.now()) {
    if (!(error instanceof FotMobAccessError) || error.status !== 403 || !error.path.startsWith("/data/leagues")) {
      this.reset();
      return;
    }
    this.denied.add(league);
    if (this.denied.size >= 3) this.until = now + 5 * 60_000;
  }
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
export function subscriptionHealth(scopes: CompletedScopeMetadata[]) {
  const sources = scopes.flatMap(s => s.calendar_subscription ? [s.calendar_subscription] : []);
  if (!sources.length) return null;
  const accepted = sources.filter(r => r.status === "read");
  return {
    read: accepted.length, attempts: sources.length,
    events: accepted.reduce((n, r) => n + r.total, 0),
    otherSeason: sources.filter(r => r.status === "different-season").reduce((n, r) => n + r.total, 0),
    missing: accepted.reduce((n, r) => n + r.missing.length, 0),
    changed: accepted.reduce((n, r) => n + r.changed.length, 0),
    added: accepted.reduce((n, r) => n + r.added.length, 0),
    corrected: accepted.reduce((n, r) => n + r.corrected.length, 0)
  };
}

export function calendarHealth(scopes: CompletedScopeMetadata[]) {
  const missing = scopes.filter(s => s.error_stage === "discovering_fixtures" ||
    s.fixtures_discovered < s.minimum_fixtures_required).length;
  return {
    total: scopes.length, missing, discovered: scopes.length - missing,
    rostersMissing: scopes.filter(s => !s.roster_synced).length,
    deferred: scopes.filter(s => s.error_message === "CALENDAR_ACCESS_PAUSED").length,
    knownVerified: scopes.reduce((n, s) => n + (s.known_fixture_recovery?.verified.length ?? 0), 0),
    playerDetails: scopes.reduce((n, s) => n + (s.known_fixture_recovery?.detailed.length ?? 0), 0),
    failedFixtures: scopes.reduce((n, s) => n + (s.fixture_failures ?? 0), 0)
  };
}
