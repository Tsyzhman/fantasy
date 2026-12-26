/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import { type PrismaClient } from "@prisma/client";
import { createLogger } from "@/lib/logger";
import { getActiveScoringModelBundleForSource } from "@/lib/scoring";
import { usesPersonalSquadAlt } from "@/lib/scoring/user-preferences";
import { loadHistoricalOpponentFactors } from "./historical-opponent-strength";
import { FANTASY_PROJECTION_CALIBRATION } from "./fantasy_projection_calibration";
import { loadFantasyProjectionCalibration } from "./fantasy_projection_service";
import { feederLeagueIdFor, leagueAttackTranslationFactor } from "./player-season-prior";
import { type ResolvedFantasyHistory } from "./squad-history";
import {
  createSharedMacheteReadContext, loadSharedMachetePlayerRows, type SharedLeagueSeasonOption,
  type SharedMachetePlayerRow, type SharedRosterOverride
} from "./shared_read_model";
import {
  friendAlternativeScoringModel, resolvedExpectedProjectionConfig, resolvedAlternativeProjectionConfig
} from "./squad-formulas";

const opponentForecastLogger = createLogger("historical-opponent-forecast");

export async function loadProjectedPlayerRows(
  prisma: PrismaClient,
  userId: string,
  league: SharedLeagueSeasonOption,
  history: ResolvedFantasyHistory,
  playerIds?: bigint[],
  deferFormulaProjections = false,
  rosterOverrides: SharedRosterOverride[] = [],
  ignoreStarterFlags = false,
  includeHistoricalOpponentFactors = false
) {
  const [modelBundle, preference] = await Promise.all([
    getActiveScoringModelBundleForSource("MACHETE", prisma),
    prisma.userScoringPreference.findUnique({ where: { userId_modelSource: { userId, modelSource: "MACHETE" } } })
  ]);
  const readTimeScoringModel = friendAlternativeScoringModel(modelBundle.model, preference);
  const expectedProjectionConfig = resolvedExpectedProjectionConfig(modelBundle.model);
  const alternativeProjectionConfig = resolvedAlternativeProjectionConfig(preference);
  const baseModelVersion = `${modelBundle.identity.configuredModelSource}:${modelBundle.identity.configuredModelId ?? "built-in"}:v${modelBundle.identity.configuredModelVersion}`;
  const readContext = createSharedMacheteReadContext();
  const projectionLeagueIds = [...new Set(history.projectionScopes.map((scope) => scope.leagueId))];
  const historicalOpponentFactors = !deferFormulaProjections && includeHistoricalOpponentFactors
    ? loadHistoricalOpponentFactors(prisma, projectionLeagueIds).catch((error: unknown) => {
        opponentForecastLogger.warn("Historical opponent factors are unavailable.", {
          leagueId: String(league.leagueId),
          error: error instanceof Error ? error.message : String(error)
        });
        return undefined;
      })
    : Promise.resolve(undefined);
  const [rawRows, rawFriendRows, calibration] = await Promise.all([
    loadSharedMachetePlayerRows(prisma, {
      scopes: history.historyScopes,
      rosterScopes: history.rosterScopes,
      matchWindow: history.matchWindow,
      combineTeamCompetitions: true,
      fallbackToRecentPlayerHistory: history.includePlayerHistory,
      fallbackToRecentClubHistory: true,
      scoringModel: modelBundle.model,
      playerIds,
      rosterOverrides,
      ignoreStarterFlags,
      readContext
    }),
    deferFormulaProjections
      ? Promise.resolve([])
      : historicalOpponentFactors.then((factors) => loadSharedMachetePlayerRows(prisma, {
          scopes: history.projectionScopes,
          rosterScopes: history.rosterScopes,
          matchWindow: { kind: "days", days: 365 },
          combineTeamCompetitions: true,
          fallbackToRecentPlayerHistory: false,
          fallbackToRecentClubHistory: true,
          fallbackLeagueIds: projectionLeagueIds,
          scoringModel: modelBundle.model,
          playerIds,
          rosterOverrides,
          ignoreStarterFlags,
          historicalOpponentFactors: factors,
          readContext
        })),
    loadFantasyProjectionCalibration(prisma, {
      leagueId: league.leagueId,
      currentSeason: league.season,
      scoringModel: modelBundle.model,
      modelCacheKey: `${baseModelVersion}:${modelBundle.identity.configuredModelUpdatedAt?.toISOString() ?? "built-in"}`
    })
  ]);
  const archivedRows = await addArchivedPlayerSeasonMetrics(
    prisma,
    deferFormulaProjections ? rawRows : [...rawRows, ...rawFriendRows],
    league
  );
  const rows = archivedRows.slice(0, rawRows.length);
  const friendRows = deferFormulaProjections ? rawFriendRows : archivedRows.slice(rawRows.length);

  return {
    calculatedAt: new Date().toISOString(),
    modelVersion: calibration
      ? `${baseModelVersion}+${FANTASY_PROJECTION_CALIBRATION.featureVersion}@${calibration.trainingSeason}`
      : `${baseModelVersion}+uncalibrated`,
    calibration,
    scoringModel: readTimeScoringModel,
    standardExpected: !modelBundle.model.projectionFormulaConfig && !modelBundle.model.customFormulaEnabled,
    standardAlt: !usesPersonalSquadAlt(preference),
    expectedProjectionConfig,
    alternativeProjectionConfig,
    friendRows: friendRows.map((row) => {
      const { teamId, playerId } = fantasyPlannerSharedRowIdentity(row.id);
      return { ...row, teamId, playerId };
    }),
    rows: rows.map((row) => {
      const { teamId, playerId } = fantasyPlannerSharedRowIdentity(row.id);
      return {
        ...row,
        teamId,
        playerId
      };
    })
  };
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#league-translation */
export async function addArchivedPlayerSeasonMetrics(
  prisma: PrismaClient,
  rows: SharedMachetePlayerRow[],
  league: SharedLeagueSeasonOption
) {
  if (rows.length === 0) return rows;
  const identities = rows.map((row) => fantasyPlannerSharedRowIdentity(row.id));
  const playerIds = [...new Set(identities.map((identity) => identity.playerId))]
    .filter((value) => /^\d+$/.test(value))
    .map(BigInt);
  const [archives, currentStats, teamStatRows] = await Promise.all([
    prisma.playerSeasonArchive.findMany({
      where: {
        playerId: { in: playerIds },
        season: { lt: league.season },
        aggregateScope: "LEAGUE"
      },
      orderBy: [{ season: "desc" }, { fetchedAt: "desc" }, { id: "asc" }]
    }),
    prisma.matchPlayerStat.findMany({
      where: {
        playerId: { in: playerIds },
        match: { leagueId: league.leagueId, season: league.season }
      },
      // A team filter can change the query plan and the order of floating
      // point additions. Use the same unique sequence for every player.
      orderBy: [{ playerId: "asc" }, { matchId: "asc" }],
      select: { playerId: true, matchId: true, minutes: true, xg: true, xa: true, goals: true, assists: true }
    }),
    prisma.matchPlayerStat.findMany({
      where: {
        teamId: { in: [...new Set(identities.map((identity) => identity.teamId))].filter((value) => /^\d+$/.test(value)).map(BigInt) },
        match: { leagueId: league.leagueId, season: league.season }
      },
      select: { teamId: true, matchId: true }
    })
  ]);
  const archivesByPlayer = new Map<string, typeof archives>();
  for (const archive of archives) {
    const key = String(archive.playerId);
    const values = archivesByPlayer.get(key) ?? [];
    values.push(archive);
    archivesByPlayer.set(key, values);
  }
  const currentByPlayer = new Map<string, { minutes: number; xg: number; xa: number; appearances: Set<string> }>();
  for (const stat of currentStats) {
    const key = String(stat.playerId);
    const current = currentByPlayer.get(key) ?? { minutes: 0, xg: 0, xa: 0, appearances: new Set<string>() };
    current.minutes += Math.max(0, stat.minutes ?? 0);
    current.xg += Math.max(0, stat.xg ?? stat.goals ?? 0);
    current.xa += Math.max(0, stat.xa ?? stat.assists ?? 0);
    if ((stat.minutes ?? 0) > 0 || stat.xg !== null || stat.xa !== null) current.appearances.add(String(stat.matchId));
    currentByPlayer.set(key, current);
  }
  const statMatchesByTeam = new Map<string, Set<string>>();
  for (const stat of teamStatRows) {
    if (!stat.teamId) continue;
    const key = String(stat.teamId);
    const matches = statMatchesByTeam.get(key) ?? new Set<string>();
    matches.add(String(stat.matchId));
    statMatchesByTeam.set(key, matches);
  }

  return rows.map((row) => {
    const identity = fantasyPlannerSharedRowIdentity(row.id);
    const options = archivesByPlayer.get(identity.playerId) ?? [];
    const archive = preferredArchivedSeason(options, identity.teamId, league.leagueId);
    if (!archive || !archive.appearances || archive.appearances <= 0) return row;
    const current = currentByPlayer.get(identity.playerId);
    return {
      ...row,
      rawMetrics: {
        ...(row.rawMetrics ?? {}),
        current_season_minutes: current?.minutes ?? 0,
        current_season_appearances: current?.appearances.size ?? 0,
        current_season_xg: current?.xg ?? 0,
        current_season_xa: current?.xa ?? 0,
        current_team_stat_matches: statMatchesByTeam.get(identity.teamId)?.size ?? 0,
        archive_prior_season: archive.season,
        archive_prior_league_id: Number(archive.leagueId),
        archive_prior_team_id: Number(archive.teamId),
        archive_prior_appearances: archive.appearances,
        archive_prior_minutes: archive.minutes,
        archive_prior_goals: archive.goals,
        archive_prior_assists: archive.assists,
        archive_prior_team_matches: archive.teamMatches,
        archive_prior_same_team: String(archive.teamId) === identity.teamId ? 1 : 0,
        archive_tier_factor: leagueAttackTranslationFactor(archive.leagueId, league.leagueId)
      }
    };
  });
}

export function preferredArchivedSeason<T extends {
  season: string;
  teamId: bigint;
  leagueId: bigint;
  appearances: number | null;
}>(options: T[], currentTeamId: string, currentLeagueId: bigint) {
  const latestSeason = options.find((candidate) => (candidate.appearances ?? 0) > 0)?.season;
  if (!latestSeason) return null;
  const latest = options.filter((candidate) => candidate.season === latestSeason && (candidate.appearances ?? 0) > 0);
  const feederLeagueId = feederLeagueIdFor(currentLeagueId);
  const sameClub = (candidate: T) => String(candidate.teamId) === currentTeamId;
  return (
    latest.find((candidate) => candidate.leagueId === currentLeagueId && sameClub(candidate)) ??
    latest.find((candidate) => candidate.leagueId === currentLeagueId) ??
    latest.find((candidate) => candidate.leagueId === feederLeagueId && sameClub(candidate)) ??
    latest.find((candidate) => candidate.leagueId === feederLeagueId) ??
    latest
      .filter(sameClub)
      .sort((left, right) => (right.appearances ?? 0) - (left.appearances ?? 0))[0] ??
    [...latest].sort((left, right) => (right.appearances ?? 0) - (left.appearances ?? 0))[0] ??
    null
  );
}

export function fantasyPlannerSharedRowIdentity(rowId: string) {
  const parts = rowId.split(":");
  return parts[0] === "combined"
    ? { teamId: parts[1] ?? "", playerId: parts[2] ?? "" }
    : { teamId: parts[2] ?? "", playerId: parts[3] ?? "" };
}
