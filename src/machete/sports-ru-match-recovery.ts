/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import { Prisma, type PrismaClient } from "@prisma/client";

import { payloadHash, SPORTS_RU_MATCH_SOURCE } from "@/core_data/models";
import { createLogger } from "@/lib/logger";
import { FPL_PROVIDER } from "@/lib/providers/fpl";
import { sportsRuGraphqlRequest } from "@/lib/providers/sports-ru-fantasy";
import { enqueueCurrentXiTeamsSnapshotRefresh } from "./fantasy-player-pool-refresh-queue";
import { loadReviewedSportsRuMatchPlayers } from "./sports-ru-reviewed-match-players";
import { normalizeFantasyPosition } from "./squad_logic";
import type { SportsRuFantasySyncScope } from "./sports_ru_fantasy_config";

type PlayerStats = {
  minutesPlayed: number | null;
  substitutedIn: number | null;
  substitutedOut: number | null;
  goalsScored: number | null;
  assists: number | null;
  saves: number | null;
  yellowCards: number | null;
  redCards: number | null;
  goalsConceded: number | null;
  xG: string | null;
  xA: string | null;
  shotsOnGoal: number | null;
  shotsOffGoal: number | null;
  shotsBlocked: number | null;
  chancesCreated: number | null;
  interceptions: number | null;
  ballRecovery: number | null;
  wasFouled: number | null;
  penaltyWon: number | null;
};

type LineupPlayer = {
  player: { id: string; fieldPosition?: string | null; dateOfBirth?: string | null } | null;
  lineupStarting: boolean | null;
  position: string | null;
  jerseyNumber: string | null;
  stat: PlayerStats | null;
};

type MatchSide = {
  team: { id: string };
  score: number | null;
  xG: number | null;
  stat: {
    shotsTotal: number | null;
    shotsOnTarget: number | null;
    shotsOffTarget: number | null;
    shotsBlocked: number | null;
    ballPossession: number | null;
    cornerKicks: number | null;
    fouls: number | null;
    yellowCards: number | null;
    totalRedCards: number | null;
    offsides: number | null;
    shotsSaved: number | null;
  } | null;
  lineup: LineupPlayer[];
};

type Protocol = {
  id: string;
  matchStatus: string;
  scheduledAt: string;
  hasLineups: boolean;
  hasPersonStat: boolean;
  home: MatchSide;
  away: MatchSide;
};

type Tour = { id: string; status: string; season: { id: string }; matches: Protocol[] };

const playerFields = "minutesPlayed substitutedIn substitutedOut goalsScored assists saves:shotsFacedSaved " +
  "yellowCards redCards goalsConceded xG xA shotsOnGoal shotsOffGoal shotsBlocked chancesCreated " +
  "interceptions ballRecovery wasFouled penaltyWon";
const sideFields = "team{id} score xG stat{shotsTotal shotsOnTarget shotsOffTarget shotsBlocked ballPossession " +
  "cornerKicks fouls yellowCards totalRedCards offsides shotsSaved} " +
  "lineup(skipPreview:true){lineupStarting position jerseyNumber player{id fieldPosition dateOfBirth} stat{" + playerFields + "}}";

const logger = createLogger("sports-ru-match-recovery");
const retryableTransactionErrors = new Set(["P2024", "P2028", "P2034"]);
const recoverableTourStatuses = ["FINISHED", "IN_PROGRESS"];
const maximumConfirmedKickoffCorrectionMs = 6 * 3_600_000;
type PlayerBinding = { playerId: bigint; teamId: bigint; position: string | null; birthDate?: string };
const unprocessedMatch = {
  finished: false,
  cancelled: false,
  normalizedAt: null,
  rawReceivedAt: null,
  rawPayload: { is: null },
  playerStats: { none: {} },
  teamStats: { none: {} }
} satisfies Prisma.CoreMatchWhereInput;

export async function recoverSportsRuMatchStats(
  db: PrismaClient,
  scope: Pick<SportsRuFantasySyncScope, "leagueId" | "season">,
  seasonId: string,
  fetchImpl: typeof fetch = fetch
) {
  const matchScope = { ...unprocessedMatch, leagueId: scope.leagueId, season: scope.season };
  const trackedFixture = {
    provider: "SPORTS_RU",
    status: "CLOSED",
    kickoffAt: { lte: new Date() },
    mappingStatus: "MATCHED",
    match: { is: matchScope }
  } satisfies Prisma.FantasyProviderFixtureWhereInput;
  const rounds = await db.fantasyProviderRound.findMany({
    where: {
      provider: "SPORTS_RU",
      status: { in: recoverableTourStatuses },
      contest: { leagueId: scope.leagueId, season: scope.season, provider: "SPORTS_RU" },
      fixtures: { some: trackedFixture }
    },
    orderBy: { ordinal: "desc" },
    take: 3,
    select: {
      providerRoundId: true,
      contestId: true,
      fixtures: { where: trackedFixture, select: {
        id: true, providerFixtureId: true, providerHomeTeamId: true, providerAwayTeamId: true,
        homeTeamId: true, awayTeamId: true, matchId: true, kickoffAt: true
      } }
    }
  });
  const result = { attempted: rounds.reduce((count, round) => count + round.fixtures.length, 0), recovered: 0,
    unverified: 0, failed: 0, unmappedSubstitutes: 0 };
  if (!rounds.length) return result;

  const bindings = new Map<string, PlayerBinding | null>();
  const priceRows = await db.fantasyPlayerPrice.findMany({
    where: { contestId: rounds[0].contestId, provider: "SPORTS_RU", providerStatPlayerId: { not: null }, playerId: { not: null } },
    select: { playerId: true, providerStatPlayerId: true, teamId: true, position: true }
  });
  for (const row of priceRows) {
    if (!row.providerStatPlayerId || row.playerId === null || row.teamId === null) continue;
    const previous = bindings.get(row.providerStatPlayerId);
    if (previous === null || (previous !== undefined && (previous.playerId !== row.playerId || previous.teamId !== row.teamId))) {
      bindings.set(row.providerStatPlayerId, null);
    } else {
      bindings.set(row.providerStatPlayerId, { playerId: row.playerId, teamId: row.teamId, position: row.position });
    }
  }
  for (const identity of await loadReviewedSportsRuMatchPlayers(db, scope)) {
    if (!bindings.has(identity.statId)) bindings.set(identity.statId, identity);
  }

  for (const round of rounds) {
    let protocols: Map<string, Protocol>;
    try {
      protocols = await fetchTourProtocols(round.providerRoundId, seasonId, fetchImpl);
    } catch (error) {
      result.failed += round.fixtures.length;
      logger.warn("Sports.ru tour protocol unavailable.", { ...scope, tourId: round.providerRoundId, error });
      continue;
    }
    for (const fixture of round.fixtures) {
      const protocol = protocols.get(fixture.providerFixtureId);
      const matchId = fixture.matchId;
      const homeId = fixture.homeTeamId;
      const awayId = fixture.awayTeamId;
      const kickoff = fixture.kickoffAt;
      if (!protocol || !protocol.hasLineups || !protocol.hasPersonStat || protocol.matchStatus !== "CLOSED"
          || !matchId || !homeId || !awayId || homeId === awayId || !kickoff || Date.parse(protocol.scheduledAt) !== +kickoff
          || protocol.home?.team?.id !== fixture.providerHomeTeamId || protocol.away?.team?.id !== fixture.providerAwayTeamId
          || !validScore(protocol.home.score) || !validScore(protocol.away.score)) {
        result.unverified++;
        continue;
      }
      const home = mapLineup(protocol.home.lineup, matchId, homeId, awayId, true, bindings);
      const away = mapLineup(protocol.away.lineup, matchId, awayId, homeId, false, bindings);
      if (!home || !away || new Set([...home.rows, ...away.rows].map(row => row.playerId)).size !== home.rows.length + away.rows.length) {
        result.unverified++;
        continue;
      }

      const persist = () => db.$transaction(async tx => {
        const current = await tx.fantasyProviderFixture.findFirst({
          where: { id: fixture.id, ...trackedFixture, kickoffAt: kickoff, matchId, homeTeamId: homeId, awayTeamId: awayId },
          select: { match: { select: { matchDate: true } } }
        });
        const canonicalKickoff = current?.match?.matchDate;
        if (!canonicalKickoff) return false;
        const changedKickoff = +canonicalKickoff !== +kickoff;
        if (changedKickoff) {
          if (Math.abs(+canonicalKickoff - +kickoff) > maximumConfirmedKickoffCorrectionMs) return false;
          const confirmation = await tx.fantasyProviderFixture.findFirst({
            where: {
              provider: FPL_PROVIDER, matchId, homeTeamId: homeId, awayTeamId: awayId, kickoffAt: kickoff,
              mappingStatus: "MATCHED", status: "FINISHED",
              contest: { leagueId: scope.leagueId, season: scope.season, provider: FPL_PROVIDER }
            },
            select: { id: true }
          });
          if (!confirmation) return false;
        }
        const observedAt = new Date();
        const update = await tx.coreMatch.updateMany({
          where: { ...matchScope, id: matchId, homeTeamId: homeId, awayTeamId: awayId, matchDate: canonicalKickoff },
          data: {
            started: true, finished: true, status: "FINISHED", homeScore: protocol.home.score, awayScore: protocol.away.score,
            ...(changedKickoff ? { matchDate: kickoff, utcTime: kickoff } : {}),
            rawReceivedAt: observedAt, normalizedAt: observedAt
          }
        });
        if (update.count !== 1) return false;
        await tx.matchPlayerStat.createMany({ data: [...home.rows, ...away.rows] });
        await tx.matchTeamStat.createMany({ data: [teamStats(protocol.home, matchId, homeId, awayId, true),
          teamStats(protocol.away, matchId, awayId, homeId, false)] });
        await tx.rawMatchPayload.create({ data: {
          matchId, source: SPORTS_RU_MATCH_SOURCE, fetchedAt: observedAt, isFinal: true,
          payload: { seasonId, tourId: round.providerRoundId, protocol } as Prisma.InputJsonValue,
          payloadHash: payloadHash(protocol), parserVersion: "sports-ru-match-protocol-v1"
        } });
        await enqueueCurrentXiTeamsSnapshotRefresh(tx, { leagueId: scope.leagueId, season: scope.season, teamIds: [homeId, awayId] });
        return true;
      }, { timeout: 30_000, maxWait: 10_000 });

      try {
        const updated = await persist().catch(error => {
          if (error instanceof Prisma.PrismaClientKnownRequestError && retryableTransactionErrors.has(error.code)) return persist();
          throw error;
        });
        if (updated) {
          result.recovered++;
          result.unmappedSubstitutes += home.unmappedSubstitutes + away.unmappedSubstitutes;
        } else {
          result.unverified++;
        }
      } catch (error) {
        result.failed++;
        logger.warn("Sports.ru match recovery failed.", { ...scope, providerFixtureId: fixture.providerFixtureId, error });
      }
    }
  }
  return result;
}

async function fetchTourProtocols(tourId: string, seasonId: string, fetchImpl: typeof fetch) {
  const response = await sportsRuGraphqlRequest<{ fantasyQueries: { tour: Tour } }>(
    "https://www.sports.ru/gql/graphql/",
    "{fantasyQueries{tour(id:" + JSON.stringify(tourId) +
      "){id status season{id} matches{id matchStatus scheduledAt hasLineups hasPersonStat home{" +
      sideFields + "} away{" + sideFields + "}}}}}",
    fetchImpl
  );
  const tour = response.fantasyQueries.tour;
  if (tour?.id !== tourId || tour.season?.id !== seasonId || !recoverableTourStatuses.includes(tour.status ?? "")
      || !Array.isArray(tour.matches) || new Set(tour.matches.map(match => match.id)).size !== tour.matches.length) {
    throw new Error("Sports.ru did not confirm the requested active or completed tour.");
  }
  return new Map(tour.matches.map(match => [match.id, match]));
}

function mapLineup(
  lineup: LineupPlayer[],
  matchId: bigint,
  teamId: bigint,
  opponentTeamId: bigint,
  isHome: boolean,
  bindings: ReadonlyMap<string, PlayerBinding | null>
) {
  if (!Array.isArray(lineup) || lineup.length > 40 || lineup.filter(p => p.lineupStarting === true).length !== 11) return null;
  const rows: Prisma.MatchPlayerStatCreateManyInput[] = [];
  let unmappedSubstitutes = 0;
  for (const player of lineup) {
    const stat = player.stat;
    if (!stat || stat.minutesPlayed == null || stat.minutesPlayed === 0) {
      if (player.lineupStarting === true) return null;
      continue;
    }
    const binding = player.player ? bindings.get(player.player.id) : null;
    if (!Number.isInteger(stat.minutesPlayed) || stat.minutesPlayed < 1 || stat.minutesPlayed > 130
        || typeof player.lineupStarting !== "boolean") return null;
    if (!binding || binding.teamId !== teamId
        || (binding.birthDate && player.player?.dateOfBirth?.slice(0, 10) !== binding.birthDate)) {
      if (player.lineupStarting) return null;
      unmappedSubstitutes++;
      continue;
    }
    const position = [player.position, player.player?.fieldPosition, binding.position]
      .map(normalizeFantasyPosition).find(value => value !== "UNK") ?? null;
    if (position === null && player.lineupStarting) return null;
    const shots = [stat.shotsOnGoal, stat.shotsOffGoal, stat.shotsBlocked];
    rows.push({
      matchId, playerId: binding.playerId, teamId, opponentTeamId, isHome, position,
      started: player.lineupStarting,
      shirtNumber: player.jerseyNumber && /^\d{1,3}$/.test(player.jerseyNumber) ? Number(player.jerseyNumber) : null,
      minutes: stat.minutesPlayed,
      substitutedIn: stat.substitutedIn === null ? null : stat.substitutedIn > 0,
      substitutedOut: stat.substitutedOut === null ? null : stat.substitutedOut > 0,
      goals: stat.goalsScored, assists: stat.assists, yellowCards: stat.yellowCards, redCards: stat.redCards,
      saves: stat.saves, goalsConceded: stat.goalsConceded,
      cleanSheet: stat.goalsConceded === null ? null : stat.goalsConceded === 0 && stat.minutesPlayed >= 60,
      xg: nonNegativeDecimal(stat.xG), xa: nonNegativeDecimal(stat.xA),
      shots: shots.every(n => typeof n === "number") ? shots.reduce<number>((total, n) => total + (n ?? 0), 0) : null,
      shotsOnTarget: stat.shotsOnGoal, chancesCreated: stat.chancesCreated, interceptions: stat.interceptions,
      recoveries: stat.ballRecovery, foulsWon: stat.wasFouled, penaltiesWon: stat.penaltyWon
    });
  }
  return rows.length >= 11 && rows.filter(row => row.started && row.position === "GK").length === 1
    ? { rows, unmappedSubstitutes }
    : null;
}

function teamStats(
  side: MatchSide, matchId: bigint, teamId: bigint, opponentTeamId: bigint, isHome: boolean
): Prisma.MatchTeamStatCreateManyInput {
  const stats = side.stat;
  return { matchId, teamId, opponentTeamId, isHome, goals: side.score, xg: side.xG,
    shots: stats?.shotsTotal, shotsOnTarget: stats?.shotsOnTarget, shotsOffTarget: stats?.shotsOffTarget,
    blockedShots: stats?.shotsBlocked, possession: stats?.ballPossession, corners: stats?.cornerKicks,
    offsides: stats?.offsides, fouls: stats?.fouls, yellowCards: stats?.yellowCards, redCards: stats?.totalRedCards,
    saves: stats?.shotsSaved };
}

function validScore(score: number | null): score is number {
  return typeof score === "number" && Number.isSafeInteger(score) && score >= 0;
}

function nonNegativeDecimal(value: string | null) {
  return value && /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value)) ? Number(value) : null;
}
