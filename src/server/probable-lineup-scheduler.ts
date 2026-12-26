/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#freshness */
import { runWebSync, scheduleWebSync, type WebSyncState, type WebSyncTrigger } from "./web-scheduler-activation";
import { LineupsNotPublishedError, ProbableLineupParseError } from "@/machete/probable-lineup-parsers";
import { recordFootballSourceCheck } from "./football-source-health";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { enqueueCurrentXiTeamsSnapshotRefresh } from "@/machete/fantasy-player-pool-refresh-queue";
import {
  applyProbableLineupTeamPlan,
  buildProbableLineupSyncPlan,
  fetchProbableLineupPage,
  PROBABLE_LINEUP_SOURCE_DEFINITIONS,
  type ProbableLineupSourceKey
} from "@/machete/probable-lineup-sync";

export const PROBABLE_LINEUP_SYNC_HOUR_UTC = 14;
export const PROBABLE_LINEUP_SYNC_MINUTE_UTC = 30;

const logger = createLogger("probable-lineups:scheduler");

type SourceRunResult = {
  source: ProbableLineupSourceKey;
  status: "SUCCEEDED" | "PARTIAL" | "FAILED" | "NOT_PUBLISHED";
  parsedTeams: number;
  appliedTeams: number;
  unchangedTeams: number;
  skippedTeams: number;
  failedTeams: number;
  error: string | null;
};

export type ProbableLineupScheduledRunResult = {
  started: boolean;
  sourceFailures: number;
  teamFailures: number;
  skippedTeams: number;
  appliedTeams: number;
  unchangedTeams: number;
  sources: SourceRunResult[];
};

const globalForScheduler = globalThis as unknown as {
  probableLineupScheduler?: WebSyncState;
};

export function startProbableLineupScheduler() {
  if (process.env.PROBABLE_LINEUP_SYNC_ENABLED === "false") return;
  const state = probableLineupSchedulerState();
  if (state.started) return;

  state.started = true;
  void runProbableLineupSyncNow("STARTUP")
    .catch(error => logger.error("Probable-lineup startup failed.", { error }))
    .finally(() => scheduleNextRun(state));
  logger.info("Started probable-lineup scheduler with startup catch-up.", {
    scheduledTime: `${String(PROBABLE_LINEUP_SYNC_HOUR_UTC).padStart(2, "0")}:${String(PROBABLE_LINEUP_SYNC_MINUTE_UTC).padStart(2, "0")} UTC`
  });
}

/** @spec spec://common/INFRA-006-continuous-deployment#runtime */
export async function runProbableLineupSyncNow(
  trigger: WebSyncTrigger,
  sourceKeys?: readonly ProbableLineupSourceKey[]
): Promise<ProbableLineupScheduledRunResult> {
  if (trigger !== "MANUAL" && process.env.PROBABLE_LINEUP_SYNC_ENABLED === "false") {
    return emptyRunResult(false);
  }

  const definitions = selectProbableLineupSourceDefinitions(sourceKeys);
  const completed = await runWebSync(probableLineupSchedulerState(), "lineups", trigger, async () => {
    const sources: SourceRunResult[] = [];
    for (const definition of definitions) {
      try {
        const fetchedAt = new Date();
        const page = await fetchProbableLineupPage(definition);
        const plan = await buildProbableLineupSyncPlan(prisma, { definition, page, fetchedAt });
        let appliedTeams = 0;
        let unchangedTeams = 0;
        let failedTeams = 0;

        for (const team of plan.teams) {
          if (team.status === "NO_UPCOMING_FIXTURE") continue;
          if (team.status === "TEAM_UNMATCHED" || team.status === "PLAYERS_UNMATCHED") {
            logger.warn("Probable lineup skipped for one team; that team's prior flags were preserved.", {
              trigger,
              source: definition.key,
              team: team.databaseTeamName ?? team.sourceLineup.teamName,
              status: team.status,
              problems: team.problems,
              unresolvedPlayers: team.playerResolutions
                .filter((player) => player.reason !== "MATCHED")
                .map((player) => ({
                  sourceName: player.sourcePlayer.fullName ?? player.sourcePlayer.name,
                  reason: player.reason,
                  alternatives: player.alternatives.map((alternative) => alternative.playerName)
                }))
            });
            continue;
          }
          // @spec spec://modules/machete/INFRA-004-sorareinside-starters#freshness
          try {
            const result = await applyProbableLineupTeamPlan(prisma, team, undefined, (change, tx) =>
              enqueueCurrentXiTeamsSnapshotRefresh(tx, change)
            );
            if (result.status === "APPLIED") appliedTeams += 1;
            else unchangedTeams += 1;
          } catch (error) {
            failedTeams += 1;
            logger.error("Probable lineup failed for one team; that team's prior flags were preserved.", {
              trigger,
              source: definition.key,
              team: team.databaseTeamName ?? team.sourceLineup.teamName,
              error: errorMessage(error)
            });
          }
        }

        const skippedTeams = plan.teams.filter((team) =>
          team.status === "TEAM_UNMATCHED" || team.status === "PLAYERS_UNMATCHED"
        ).length;
        const status = failedTeams > 0 || skippedTeams > 0 ? "PARTIAL" : "SUCCEEDED";
        const unavailable = plan.teams.filter(t => t.status === "NO_UPCOMING_FIXTURE").length;
        const result: SourceRunResult = {
          source: definition.key,
          status,
          parsedTeams: plan.parsedTeams,
          appliedTeams,
          unchangedTeams,
          skippedTeams: skippedTeams + unavailable,
          failedTeams,
          error: null
        };
        sources.push(result);

        await recordFootballSourceCheck(prisma, {
          source: definition.source, leagueId: definition.leagueId, season: plan.season,
          status: status === "PARTIAL" ? "PARTIAL" : appliedTeams + unchangedTeams ? "PUBLISHED" : "NO_OPEN_ROUND",
          reason: status === "PARTIAL" ? "INCOMPLETE" : undefined,
          lastGoodAt: status === "SUCCEEDED" && appliedTeams + unchangedTeams ? fetchedAt : null
        });
        const message = "Probable-lineup source synchronized.";
        if (status === "SUCCEEDED") logger.info(message, { trigger, ...result });
        else logger.warn(message, { trigger, ...result });
      } catch (error) {
        const unpublished = error instanceof LineupsNotPublishedError;
        await recordFootballSourceCheck(prisma, {
          source: definition.source, leagueId: definition.leagueId, status: unpublished ? "NOT_PUBLISHED" : "FAILED",
          reason: unpublished ? undefined : error instanceof ProbableLineupParseError ? "PARSER" : "FETCH_OR_APPLY"
        });
        const result: SourceRunResult = {
          source: definition.key,
          status: unpublished ? "NOT_PUBLISHED" : "FAILED",
          parsedTeams: 0,
          appliedTeams: 0,
          unchangedTeams: 0,
          skippedTeams: 0,
          failedTeams: 0,
          error: errorMessage(error)
        };
        sources.push(result);
        if (unpublished) {
          logger.info("Probable lineups are not yet published.", { trigger, source: definition.key });
          continue;
        }
        logger.error("Probable-lineup source failed; its prior starting flags were preserved.", {
          trigger,
          ...result
        });
      }
    }
    const result = summarizeRun(sources);
    logger.info("Probable-lineup synchronization cycle finished.", { trigger, ...result });
    return result;
  });
  if (completed) return completed;
  logger.info("Probable-lineup trigger skipped while busy or inactive.", { trigger });
  return emptyRunResult(false);
}

export function selectProbableLineupSourceDefinitions(sourceKeys?: readonly ProbableLineupSourceKey[]) {
  if (sourceKeys === undefined) return [...PROBABLE_LINEUP_SOURCE_DEFINITIONS];
  if (sourceKeys.length === 0) throw new Error("At least one probable-lineup source is required.");

  const requested = new Set(sourceKeys);
  if (requested.size !== sourceKeys.length) throw new Error("Probable-lineup sources must be unique.");
  const selected = PROBABLE_LINEUP_SOURCE_DEFINITIONS.filter((definition) => requested.has(definition.key));
  if (selected.length !== requested.size) throw new Error("Unknown probable-lineup source.");
  return selected;
}

export function nextProbableLineupSyncAt(now: Date) {
  const runAt = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    PROBABLE_LINEUP_SYNC_HOUR_UTC,
    PROBABLE_LINEUP_SYNC_MINUTE_UTC,
    0
  ));
  if (runAt.getTime() <= now.getTime()) runAt.setUTCDate(runAt.getUTCDate() + 1);

  return {
    runAt,
    delayMs: Math.max(0, runAt.getTime() - now.getTime()),
    label: `${runAt.toISOString().slice(0, 10)} ${String(PROBABLE_LINEUP_SYNC_HOUR_UTC).padStart(2, "0")}:${String(PROBABLE_LINEUP_SYNC_MINUTE_UTC).padStart(2, "0")} UTC`
  };
}

function scheduleNextRun(state: WebSyncState) {
  if (!state.started) return;
  const schedule = nextProbableLineupSyncAt(new Date());
  scheduleWebSync(state, schedule.runAt, () => runProbableLineupSyncNow("SCHEDULED"),
    () => scheduleNextRun(state), error => logger.error("Probable-lineup scheduler failed.", { error }));
  logger.info("Scheduled next probable-lineup synchronization.", { scheduledFor: schedule.label });
}

function probableLineupSchedulerState() {
  return globalForScheduler.probableLineupScheduler ??
    (globalForScheduler.probableLineupScheduler = { started: false });
}

function summarizeRun(sources: SourceRunResult[]): ProbableLineupScheduledRunResult {
  return {
    started: true,
    sourceFailures: sources.filter((source) => source.status === "FAILED").length,
    teamFailures: sources.reduce((total, source) => total + source.failedTeams, 0),
    skippedTeams: sources.reduce((total, source) => total + source.skippedTeams, 0),
    appliedTeams: sources.reduce((total, source) => total + source.appliedTeams, 0),
    unchangedTeams: sources.reduce((total, source) => total + source.unchangedTeams, 0),
    sources
  };
}

function emptyRunResult(started: boolean): ProbableLineupScheduledRunResult {
  return {
    started,
    sourceFailures: 0,
    teamFailures: 0,
    skippedTeams: 0,
    appliedTeams: 0,
    unchangedTeams: 0,
    sources: []
  };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
