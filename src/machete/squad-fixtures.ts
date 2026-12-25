/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#calendar-forecast-horizon */
import { sportsRuSeasonAliases } from "./squad-price-roster";
import {
  type PlannerFixture, type TeamStrengthSide, type TeamStrengthBlock, type TeamStrengthProfile,
  type TeamStrengthProfiles, type TeamStrengthMatchInput, fixtureStrengthProjection,
  fixtureStrengthWithBookmaker, fillTeamStrengthStatsFromScore, addPromotedTeamStrengthProfiles,
  numericOrNull, fixtureOddsAreFresh
} from "./squad-team-strength";
import { type PlannerRoundFixtures } from "./squad-projection";
import { type PrismaClient } from "@prisma/client";
import { formatDate } from "@/lib/format";
import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import { FPL_PROVIDER, FPL_SEASON } from "@/lib/providers/fpl";
import { providerTeamShortName } from "@/lib/teams/display";
import { fixtureDifficultyFromSignal } from "./squad-fixture-calendar";
import { feederLeagueIdFor } from "./player-season-prior";
import { type SharedLeagueSeasonOption } from "./shared_read_model";
import { type FantasyPositionGroup } from "./squad_logic";
import { type FantasyFixtureProjection, fixtureMultiplier, sum, fixtureSignalWeights } from "./squad-formulas";
import { type ScopeContest, fantasyContestClient, fantasyTeamShortNamesByTeamId } from "./squad-roster";

export type FantasyBookmakerFavorite = {
  fixtureId: string;
  roundId: string;
  roundLabel: string;
  kickoffAt: string | null;
  teamId: string;
  teamName: string;
  teamFullName: string;
  opponentTeamId: string | null;
  opponentName: string;
  opponentFullName: string;
  side: "H" | "A";
  teamOver15Probability: number;
  cleanSheetProbability: number;
  oddsFetchedAt: string;
  source: "FONBET";
};

type PlannerMatch = {
  id: string;
  coreMatchId?: string;
  round: string | null;
  providerRoundId?: string | null;
  providerRoundLabel?: string | null;
  providerRoundOrdinal?: number | null;
  providerRoundStatus?: string | null;
  matchDate: Date | null;
  homeTeamId: string | null;
  awayTeamId: string | null;
  homeTeamName: string | null;
  awayTeamName: string | null;
  homeTeamFullName?: string | null;
  awayTeamFullName?: string | null;
  finished: boolean;
  cancelled: boolean;
  homeOver15Probability?: number | null;
  awayOver15Probability?: number | null;
  homeCleanSheetProbability?: number | null;
  awayCleanSheetProbability?: number | null;
  oddsFetchedAt?: Date | null;
};

type TeamStrengthSample = {
  teamId: string;
  side: TeamStrengthSide;
  xgFor: number | null;
  xgAgainst: number | null;
  weight: number;
};

const maxProjectionRounds = 10;
const teamStrengthHalfLifeDays = 180;
const teamStrengthOverallPriorMatches = 6;
const teamStrengthVenuePriorMatches = 8;
const upcomingRoundFixturesCacheTtlMs = 5 * 60_000;
const upcomingRoundFixturesCache = new ExpiringPromiseCache<string, PlannerRoundFixtures>(20);

export async function loadUpcomingRoundFixtures(
  prisma: PrismaClient,
  league: SharedLeagueSeasonOption,
  provider = "SPORTS_RU",
  contestId: string | null = null,
  scheduleRevision: string | null = null
) {
  const key = `${provider}:${contestId ?? "no-contest"}:${scheduleRevision ?? "no-schedule"}:${league.leagueId}:${league.season}`;
  return upcomingRoundFixturesCache.getOrCreate(key, upcomingRoundFixturesCacheTtlMs, () =>
    loadUpcomingRoundFixturesUncached(prisma, league, provider, contestId)
  );
}

async function loadUpcomingRoundFixturesUncached(
  prisma: PrismaClient,
  league: SharedLeagueSeasonOption,
  provider: string,
  contestId: string | null
) {
  const now = new Date();
  const activeRoundLookback = new Date(now.getTime() - 21 * 24 * 60 * 60 * 1000);
  const providerMatches = await loadProviderPlannerMatches(prisma, provider, contestId, activeRoundLookback, now);
  if (providerMatches !== null) {
    return finalizeProviderPlannerMatches(prisma, league, providerMatches, now);
  }
  const [matches, teamStrength, seasonTeams] = await Promise.all([
    prisma.coreMatch.findMany({
      where: {
        leagueId: league.leagueId,
        season: league.season,
        cancelled: false,
        // Keep the beginning of an in-progress round. Its already completed
        // fixtures must stay in the round total alongside the remaining ones.
        OR: [{ finished: false }, { matchDate: { gte: activeRoundLookback } }]
      },
      include: {
        homeTeam: { select: { name: true } },
        awayTeam: { select: { name: true } },
        oddsSnapshots: {
          where: { provider: "FONBET", status: "AVAILABLE" },
          orderBy: { fetchedAt: "desc" },
          take: 1
        }
      },
      orderBy: [{ matchDate: "asc" }, { id: "asc" }],
      take: 180
    }),
    loadTeamStrengthProfiles(prisma, league.leagueId),
    prisma.leagueSeasonTeam.findMany({
      where: {
        leagueId: league.leagueId,
        season: league.season,
        active: true
      },
      select: {
        teamId: true,
        metadata: true,
        team: { select: { name: true } }
      }
    })
  ]);
  const missingShortNameTeamIds = seasonTeams
    .filter((row) => !providerTeamShortName({ metadata: row.metadata }))
    .map((row) => row.teamId);
  const fallbackSeasonTeams = missingShortNameTeamIds.length > 0
    ? await prisma.leagueSeasonTeam.findMany({
        where: { teamId: { in: missingShortNameTeamIds } },
        select: { teamId: true, metadata: true },
        orderBy: { updatedAt: "desc" }
      })
    : [];
  const shortNameByTeamId = fantasyTeamShortNamesByTeamId(seasonTeams, fallbackSeasonTeams);
  const teamFullNameById = new Map(seasonTeams.map((row) => [String(row.teamId), row.team.name]));
  const coreFixtures = buildPlannerRoundFixtures(
    matches.map((match) => {
      const odds = match.oddsSnapshots[0];
      const freshOdds = odds && fixtureOddsAreFresh(odds.fetchedAt, now) ? odds : null;
      return {
      id: String(match.id),
      round: match.round,
      matchDate: match.matchDate,
      homeTeamId: match.homeTeamId ? String(match.homeTeamId) : null,
      awayTeamId: match.awayTeamId ? String(match.awayTeamId) : null,
      homeTeamName: (match.homeTeamId ? shortNameByTeamId.get(String(match.homeTeamId)) : null) ?? match.homeTeam?.name ?? null,
      awayTeamName: (match.awayTeamId ? shortNameByTeamId.get(String(match.awayTeamId)) : null) ?? match.awayTeam?.name ?? null,
      homeTeamFullName: match.homeTeam?.name ?? null,
      awayTeamFullName: match.awayTeam?.name ?? null,
      finished: match.finished,
      cancelled: match.cancelled,
      homeOver15Probability: freshOdds?.homeOver15Probability ?? null,
      awayOver15Probability: freshOdds?.awayOver15Probability ?? null,
      homeCleanSheetProbability: freshOdds?.homeCleanSheetProbability ?? null,
      awayCleanSheetProbability: freshOdds?.awayCleanSheetProbability ?? null,
      oddsFetchedAt: freshOdds?.fetchedAt ?? null
      };
    }),
    now
  );

  if (coreFixtures.rounds.length > 0) {
    return applyFixtureStrength({ ...coreFixtures, teamShortNameById: shortNameByTeamId, teamFullNameById }, teamStrength);
  }

  const legacyFixtures = await loadLegacyMacheteUpcomingRoundFixtures(prisma, league, now);
  return applyFixtureStrength({ ...legacyFixtures, teamShortNameById: shortNameByTeamId, teamFullNameById }, teamStrength);
}

async function loadProviderPlannerMatches(
  prisma: PrismaClient,
  provider: string,
  contestId: string | null,
  activeRoundLookback: Date,
  now: Date
): Promise<PlannerMatch[] | null> {
  if (!contestId || !["SPORTS_RU", FPL_PROVIDER].includes(provider)) return null;
  const delegate = (prisma as unknown as {
    fantasyProviderFixture?: PrismaClient["fantasyProviderFixture"];
  }).fantasyProviderFixture;
  // Old narrow unit-test doubles do not expose the newly generated delegate.
  // The real Prisma client always does; an empty real table therefore returns
  // an empty schedule and never falls back to FotMob rounds.
  if (!delegate) return null;

  const fixtures = await delegate.findMany({
    where: {
      contestId,
      roundId: { not: null },
      OR: [
        { kickoffAt: { gte: activeRoundLookback } },
        { status: null },
        { status: { notIn: ["FINISHED", "COMPLETED", "PLAYED", "CANCELLED", "POSTPONED"] } }
      ]
    },
    include: {
      round: true,
      homeTeam: { select: { name: true } },
      awayTeam: { select: { name: true } },
      match: {
        include: {
          oddsSnapshots: {
            where: { provider: "FONBET", status: "AVAILABLE" },
            orderBy: { fetchedAt: "desc" },
            take: 1
          }
        }
      }
    },
    orderBy: [{ kickoffAt: "asc" }, { providerFixtureId: "asc" }],
    take: 500
  });

  return fixtures.flatMap((fixture): PlannerMatch[] => {
    if (!fixture.round) return [];
    const odds = fixture.match?.oddsSnapshots[0];
    const freshOdds = odds && fixtureOddsAreFresh(odds.fetchedAt, now) ? odds : null;
    const status = fixture.status?.toUpperCase() ?? "";
    const finished = fixture.match?.finished === true || ["FINISHED", "COMPLETED", "PLAYED", "CLOSED"].includes(status);
    const postponed = fixture.match?.cancelled === true || ["CANCELLED", "POSTPONED"].includes(status);
    return [{
      id: `provider-fixture:${provider.toLocaleLowerCase("en-US")}:${fixture.providerFixtureId}`,
      coreMatchId: fixture.matchId?.toString(),
      round: fixture.sourceRoundLabel,
      providerRoundId: fantasyProviderRoundKey(provider, fixture.round.ordinal, fixture.round.providerRoundId),
      providerRoundLabel: fixture.round.name,
      providerRoundOrdinal: fixture.round.ordinal,
      providerRoundStatus: fixture.round.status,
      matchDate: fixture.kickoffAt ?? fixture.match?.matchDate ?? null,
      homeTeamId: fixture.homeTeamId ? String(fixture.homeTeamId) : null,
      awayTeamId: fixture.awayTeamId ? String(fixture.awayTeamId) : null,
      homeTeamName: fixture.homeTeam?.name ?? fixture.providerHomeTeamName ?? providerTeamIdLabel(fixture.providerHomeTeamId),
      awayTeamName: fixture.awayTeam?.name ?? fixture.providerAwayTeamName ?? providerTeamIdLabel(fixture.providerAwayTeamId),
      homeTeamFullName: fixture.homeTeam?.name ?? fixture.providerHomeTeamName ?? providerTeamIdLabel(fixture.providerHomeTeamId),
      awayTeamFullName: fixture.awayTeam?.name ?? fixture.providerAwayTeamName ?? providerTeamIdLabel(fixture.providerAwayTeamId),
      finished,
      cancelled: postponed || leftoverFixtureInClosedProviderRound(fixture.round.status, finished),
      homeOver15Probability: freshOdds?.homeOver15Probability ?? null,
      awayOver15Probability: freshOdds?.awayOver15Probability ?? null,
      homeCleanSheetProbability: freshOdds?.homeCleanSheetProbability ?? null,
      awayCleanSheetProbability: freshOdds?.awayCleanSheetProbability ?? null,
      oddsFetchedAt: freshOdds?.fetchedAt ?? null
    }];
  });
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
export async function fantasyContestCacheMetadata(
  prisma: PrismaClient,
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season"> & Partial<SharedLeagueSeasonOption>,
  provider: string,
  contestId?: string | null,
  resolved?: ScopeContest
) {
  const inScope = resolved && resolved.id === contestId && resolved.provider === provider
    && resolved.leagueId === league.leagueId && resolved.season === league.season;
  const contest = inScope ? resolved : await fantasyContestClient(prisma).findFirst({
    where: {
      ...(contestId ? { id: contestId } : {}),
      provider,
      leagueId: league.leagueId,
      season: provider === FPL_PROVIDER ? FPL_SEASON : { in: sportsRuSeasonAliases(league.season) }
    },
    orderBy: { lastSyncedAt: "desc" },
    select: { id: true, lastSyncedAt: true, scheduleRevision: true, updatedAt: true }
  });
  const scoreRevision = provider === FPL_PROVIDER && contest?.updatedAt ? ":" + contest.updatedAt.toISOString() : "";
  return {
    // Preserve an explicitly requested ID so the uncached loader can reject
    // an out-of-scope contest instead of silently selecting another one.
    contestId: contest?.id ?? contestId ?? null,
    revision: contest
      ? `${contest.lastSyncedAt?.toISOString() ?? "never"}:${contest.scheduleRevision ?? "no-schedule"}${scoreRevision}`
      : "no-contest"
  };
}

async function finalizeProviderPlannerMatches(
  prisma: PrismaClient,
  league: SharedLeagueSeasonOption,
  matches: PlannerMatch[],
  now: Date
) {
  const [teamStrength, seasonTeams] = await Promise.all([
    loadTeamStrengthProfiles(prisma, league.leagueId),
    prisma.leagueSeasonTeam.findMany({
      where: { leagueId: league.leagueId, season: league.season, active: true },
      select: { teamId: true, metadata: true, team: { select: { name: true } } }
    })
  ]);
  const missingShortNameTeamIds = seasonTeams
    .filter((row) => !providerTeamShortName({ metadata: row.metadata }))
    .map((row) => row.teamId);
  const fallbackSeasonTeams = missingShortNameTeamIds.length > 0
    ? await prisma.leagueSeasonTeam.findMany({
        where: { teamId: { in: missingShortNameTeamIds } },
        select: { teamId: true, metadata: true },
        orderBy: { updatedAt: "desc" }
      })
    : [];
  const shortNameByTeamId = fantasyTeamShortNamesByTeamId(seasonTeams, fallbackSeasonTeams);
  const rounds = buildPlannerRoundFixtures(matches.map((match) => ({
    ...match,
    homeTeamName: (match.homeTeamId ? shortNameByTeamId.get(match.homeTeamId) : null) ?? match.homeTeamName,
    awayTeamName: (match.awayTeamId ? shortNameByTeamId.get(match.awayTeamId) : null) ?? match.awayTeamName
  })), now);
  const teamFullNameById = new Map(seasonTeams.map((row) => [String(row.teamId), row.team.name]));
  return applyFixtureStrength({ ...rounds, teamShortNameById: shortNameByTeamId, teamFullNameById }, teamStrength);
}

export function fantasyProviderRoundKey(provider: string, ordinal: number, providerRoundId: string) {
  if (provider === FPL_PROVIDER) return `fpl:event:${ordinal}`;
  if (provider === "SPORTS_RU") return `sports-ru:tour:${ordinal}:${encodeURIComponent(providerRoundId)}`;
  return `${provider.toLocaleLowerCase("en-US").replace(/_/g, "-")}:round:${ordinal}:${encodeURIComponent(providerRoundId)}`;
}

function providerTeamIdLabel(providerTeamId: string) {
  const words = providerTeamId.trim().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!words) return "—";
  if (/^\d+$/.test(words)) return `#${words}`;
  return words.replace(/(^|\s)\p{L}/gu, (letter) => letter.toLocaleUpperCase("en-US"));
}

export function leftoverFixtureInClosedProviderRound(roundStatus: string | null | undefined, fixtureFinished: boolean) {
  return providerRoundIsClosed(roundStatus) && !fixtureFinished;
}

function providerRoundIsClosed(status: string | null | undefined) {
  const normalized = status?.trim().toUpperCase() ?? "";
  return normalized === "FINISHED" || normalized === "COMPLETED";
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
export function buildPlannerRoundFixtures(matches: PlannerMatch[], now = new Date()): PlannerRoundFixtures {
  const eligible = matches.filter((match) => !match.cancelled && !leftoverFixtureInClosedProviderRound(match.providerRoundStatus, match.finished));
  const upcoming = eligible.filter((match) => !match.finished && (!match.matchDate || match.matchDate >= startOfTodayUtc(now)));
  const upcomingGroups = groupMatchesByRound(upcoming);
  const sportsRu = upcomingGroups[0]?.id.startsWith("sports-ru:tour:");
  if (sportsRu) upcomingGroups.sort((left, right) => dateMs(left.startsAt) - dateMs(right.startsAt) || left.rank - right.rank);
  const firstUpcomingRoundId = upcomingGroups[0]?.id ?? null;
  const allGroups = groupMatchesByRound(eligible);
  const firstUpcomingIndex = firstUpcomingRoundId === null ? -1 : allGroups.findIndex((group) => group.id === firstUpcomingRoundId);
  // For the first still-open round retain its finished fixtures too. Otherwise
  // a split round becomes a forecast for only the remaining games, which makes
  // the displayed squad total collapse mid-tour. Subsequent rounds keep only
  // their unplayed fixtures; fully completed earlier rounds stay excluded.
  // Sports.ru can mark a tour FINISHED while one postponed match stays
  // NOT_STARTED; that leftover must not keep the planner on the closed tour.
  const grouped = sportsRu
    ? upcomingGroups.map((group) => group.id === firstUpcomingRoundId
      ? { ...group, matches: allGroups[firstUpcomingIndex].matches }
      : group)
    : firstUpcomingIndex >= 0
      ? allGroups.slice(firstUpcomingIndex).map((group) => ({
          ...group,
          matches: group.id === firstUpcomingRoundId ? group.matches : group.matches.filter((match) => !match.finished)
        })).filter((group) => group.matches.length > 0)
      : groupMatchesByRound(eligible.filter((match) => !match.finished));
  const rounds = grouped.slice(0, maxProjectionRounds).map((group, index) => ({
    id: group.id,
    label: group.label || `Round ${index + 1}`,
    startsAt: group.startsAt?.toISOString() ?? null,
    fixtureCount: group.matches.length
  }));
  const selectedRoundIds = new Set(rounds.map((round) => round.id));
  const fixturesByTeamRound = new Map<string, Map<string, PlannerFixture[]>>();
  const teamFullNameById = new Map<string, string>();
  for (const match of eligible) {
    if (match.homeTeamId) teamFullNameById.set(match.homeTeamId, match.homeTeamFullName ?? match.homeTeamName ?? match.homeTeamId);
    if (match.awayTeamId) teamFullNameById.set(match.awayTeamId, match.awayTeamFullName ?? match.awayTeamName ?? match.awayTeamId);
  }

  for (const group of grouped) {
    if (!selectedRoundIds.has(group.id)) continue;
    for (const match of group.matches) {
      if (match.homeTeamId) {
        addTeamFixture(fixturesByTeamRound, group.id, {
          id: match.id,
          coreMatchId: match.coreMatchId,
          roundId: group.id,
          teamId: match.homeTeamId,
          teamName: match.homeTeamName ?? "Team",
          teamFullName: match.homeTeamFullName ?? match.homeTeamName ?? "Team",
          opponentTeamId: match.awayTeamId,
          opponentName: match.awayTeamName ?? "—",
          opponentFullName: match.awayTeamFullName ?? match.awayTeamName ?? "—",
          side: "H",
          kickoffAt: match.matchDate,
          projectedXg: null,
          projectedXga: null,
          attackMultiplier: null,
          defenseMultiplier: null,
          teamOver15Probability: match.homeOver15Probability ?? null,
          cleanSheetProbability: match.homeCleanSheetProbability ?? null,
          oddsFetchedAt: match.oddsFetchedAt ?? null,
          finished: match.finished
        });
      }
      if (match.awayTeamId) {
        addTeamFixture(fixturesByTeamRound, group.id, {
          id: match.id,
          coreMatchId: match.coreMatchId,
          roundId: group.id,
          teamId: match.awayTeamId,
          teamName: match.awayTeamName ?? "Team",
          teamFullName: match.awayTeamFullName ?? match.awayTeamName ?? "Team",
          opponentTeamId: match.homeTeamId,
          opponentName: match.homeTeamName ?? "—",
          opponentFullName: match.homeTeamFullName ?? match.homeTeamName ?? "—",
          side: "A",
          kickoffAt: match.matchDate,
          projectedXg: null,
          projectedXga: null,
          attackMultiplier: null,
          defenseMultiplier: null,
          teamOver15Probability: match.awayOver15Probability ?? null,
          cleanSheetProbability: match.awayCleanSheetProbability ?? null,
          oddsFetchedAt: match.oddsFetchedAt ?? null,
          finished: match.finished
        });
      }
    }
  }

  return {
    rounds,
    fixturesByTeamRound,
    teamShortNameById: new Map(),
    teamFullNameById
  };
}

export function buildBookmakerFavorites(fixtures: PlannerRoundFixtures): FantasyBookmakerFavorite[] {
  const roundOrder = new Map(fixtures.rounds.map((round, index) => [round.id, index]));
  const roundLabel = new Map(fixtures.rounds.map((round) => [round.id, round.label]));
  const favorites: FantasyBookmakerFavorite[] = [];

  for (const round of fixtures.rounds) {
    const fixtureSides = new Map<string, Map<string, PlannerFixture>>();
    for (const teamFixtures of fixtures.fixturesByTeamRound.get(round.id)?.values() ?? []) {
      for (const fixture of teamFixtures) {
        if (fixture.finished) continue;
        const sides = fixtureSides.get(fixture.id) ?? new Map<string, PlannerFixture>();
        sides.set(fixture.teamId, fixture);
        fixtureSides.set(fixture.id, sides);
      }
    }

    for (const sidesByTeam of fixtureSides.values()) {
      const sides = [...sidesByTeam.values()];
      const pricedSides = sides.filter(hasCompleteBookmakerMarket);
      if (pricedSides.length === 0) continue;
      pricedSides.sort(compareBookmakerFavoriteSides);

      const favorite = pricedSides[0];
      const opponentSide = sides.find((side) => side.teamId === favorite.opponentTeamId) ?? null;
      const teamName = favorite.teamName
        ?? fixtures.teamShortNameById.get(favorite.teamId)
        ?? opponentSide?.opponentName
        ?? favorite.teamId;
      const teamFullName = favorite.teamFullName ?? opponentSide?.opponentFullName ?? teamName;

      favorites.push({
        fixtureId: favorite.id,
        roundId: favorite.roundId,
        roundLabel: roundLabel.get(favorite.roundId) ?? favorite.roundId,
        kickoffAt: favorite.kickoffAt?.toISOString() ?? null,
        teamId: favorite.teamId,
        teamName,
        teamFullName,
        opponentTeamId: favorite.opponentTeamId,
        opponentName: favorite.opponentName,
        opponentFullName: favorite.opponentFullName,
        side: favorite.side,
        teamOver15Probability: favorite.teamOver15Probability,
        cleanSheetProbability: favorite.cleanSheetProbability,
        oddsFetchedAt: favorite.oddsFetchedAt.toISOString(),
        source: "FONBET"
      });
    }
  }

  return favorites.sort((left, right) =>
    (roundOrder.get(left.roundId) ?? Number.MAX_SAFE_INTEGER) - (roundOrder.get(right.roundId) ?? Number.MAX_SAFE_INTEGER)
    || right.teamOver15Probability - left.teamOver15Probability
    || right.cleanSheetProbability - left.cleanSheetProbability
    || left.teamName.localeCompare(right.teamName)
  );
}

function hasCompleteBookmakerMarket(fixture: PlannerFixture): fixture is PlannerFixture & {
  teamOver15Probability: number;
  cleanSheetProbability: number;
  oddsFetchedAt: Date;
} {
  return validProbability(fixture.teamOver15Probability)
    && validProbability(fixture.cleanSheetProbability)
    && fixture.oddsFetchedAt instanceof Date
    && !Number.isNaN(fixture.oddsFetchedAt.getTime());
}

function compareBookmakerFavoriteSides(
  left: PlannerFixture & { teamOver15Probability: number; cleanSheetProbability: number },
  right: PlannerFixture & { teamOver15Probability: number; cleanSheetProbability: number }
) {
  return right.teamOver15Probability - left.teamOver15Probability
    || right.cleanSheetProbability - left.cleanSheetProbability
    || Number(left.side === "A") - Number(right.side === "A");
}

function validProbability(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function projectFixtureFantasyPoints(
  basePoints: number,
  positionGroup: FantasyPositionGroup,
  fixture: FantasyFixtureProjection
) {
  return basePoints * fixtureMultiplier(fixture, positionGroup);
}

export function fixtureDifficultyFromMultipliers(
  fixture: Pick<PlannerFixture, "attackMultiplier" | "defenseMultiplier" | "side">,
  positionGroup: FantasyPositionGroup
): number | null {
  const attack = fixture.attackMultiplier;
  const defense = fixture.defenseMultiplier;
  if (attack === null && defense === null) return null;

  const weights = fixtureSignalWeights(positionGroup);
  const weightTotal = weights.attack + weights.defense;
  const attackComponent = attack ?? defense ?? 1;
  const defenseComponent = defense ?? attack ?? 1;
  const score = weightTotal > 0
    ? (attackComponent * weights.attack + defenseComponent * weights.defense) / weightTotal
    : 1;

  return fixtureDifficultyFromSignal(score);
}

export function aggregateRoundDifficulty(
  teamFixtures: PlannerFixture[],
  positionGroup: FantasyPositionGroup
): number | null {
  if (teamFixtures.length === 0) return null;
  const values = teamFixtures
    .map((fixture) => fixtureDifficultyFromMultipliers(fixture, positionGroup))
    .filter((value): value is number => value !== null);
  if (values.length === 0) return null;
  return Math.round(sum(values) / values.length);
}

export function buildTeamStrengthProfilesFromMatches(
  matches: TeamStrengthMatchInput[],
  options: { fallbackToGoals?: boolean } = {}
): TeamStrengthProfiles {
  const samples: TeamStrengthSample[] = [];
  const datedMatches = matches
    .map((match) => teamStrengthMatchDateMs(match.matchDate))
    .filter((value): value is number => value !== null);
  const referenceDateMs = datedMatches.length > 0 ? Math.max(...datedMatches) : null;

  for (const match of matches) {
    const weight = teamStrengthRecencyWeight(match.matchDate, referenceDateMs);
    for (const stat of match.teamStats) {
      const teamId = stat.teamId.trim();
      if (!teamId) continue;

      const opponent = findOpponentTeamStat(match, stat);
      const side = teamStatSide(match, stat);
      if (!side) continue;

      samples.push({
        teamId,
        side,
        xgFor: numericOrNull(stat.xg) ?? (options.fallbackToGoals ? numericOrNull(stat.goals) : null),
        xgAgainst: numericOrNull(opponent?.xg) ?? (options.fallbackToGoals ? numericOrNull(opponent?.goals) : null),
        weight
      });
    }
  }

  const teamIds = new Set(samples.map((sample) => sample.teamId));
  const league = profileFromSamples(samples);
  const byTeamId = new Map<string, TeamStrengthProfile>();
  for (const teamId of teamIds) {
    const teamSamples = samples.filter((sample) => sample.teamId === teamId);
    byTeamId.set(teamId, profileFromSamples(teamSamples, league));
  }

  return {
    byTeamId,
    league
  };
}

function applyFixtureStrength(fixtures: PlannerRoundFixtures, profiles: TeamStrengthProfiles): PlannerRoundFixtures {
  for (const roundFixtures of fixtures.fixturesByTeamRound.values()) {
    for (const teamFixtures of roundFixtures.values()) {
      for (const fixture of teamFixtures) {
        const projection = fixtureStrengthProjection(fixture, profiles);
        fixture.projectedXg = projection.projectedXg;
        fixture.projectedXga = projection.projectedXga;
        const marketProjection = fixtureStrengthWithBookmaker(projection, fixture);
        fixture.attackMultiplier = marketProjection.attackMultiplier;
        fixture.defenseMultiplier = marketProjection.defenseMultiplier;
      }
    }
  }

  return fixtures;
}

async function loadTeamStrengthProfiles(prisma: PrismaClient, leagueId: bigint) {
  const feederLeagueId = feederLeagueIdFor(leagueId);
  const [matches, feederMatches] = await Promise.all([
    loadTeamStrengthMatches(prisma, leagueId),
    feederLeagueId ? loadTeamStrengthMatches(prisma, feederLeagueId) : Promise.resolve([])
  ]);
  const profiles = buildTeamStrengthProfilesFromMatches(matches);
  if (!feederLeagueId || feederMatches.length === 0) {
    return profiles;
  }

  const feederProfiles = buildTeamStrengthProfilesFromMatches(feederMatches, { fallbackToGoals: true });
  return addPromotedTeamStrengthProfiles(profiles, feederProfiles);
}

async function loadTeamStrengthMatches(prisma: PrismaClient, leagueId: bigint): Promise<TeamStrengthMatchInput[]> {
  const matches = await prisma.coreMatch.findMany({
    where: {
      leagueId,
      finished: true,
      cancelled: false
    },
    orderBy: [{ matchDate: "desc" }, { id: "desc" }],
    take: 600,
    select: {
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
      matchDate: true,
      teamStats: {
        select: {
          teamId: true,
          opponentTeamId: true,
          isHome: true,
          xg: true,
          goals: true
        }
      }
    }
  });

  return matches.map((match) => {
    const parsedTeamStats = match.teamStats.map((stat) => ({
      teamId: String(stat.teamId),
      opponentTeamId: stringifyBigInt(stat.opponentTeamId),
      isHome: stat.isHome,
      xg: stat.xg,
      goals: stat.goals
    }));
    return fillTeamStrengthStatsFromScore({
      homeTeamId: stringifyBigInt(match.homeTeamId),
      awayTeamId: stringifyBigInt(match.awayTeamId),
      matchDate: match.matchDate,
      teamStats: parsedTeamStats,
      homeScore: match.homeScore,
      awayScore: match.awayScore
    });
  });
}

async function loadLegacyMacheteUpcomingRoundFixtures(prisma: PrismaClient, league: SharedLeagueSeasonOption, now: Date) {
  const macheteLeague = await prisma.macheteLeague.findFirst({
    where: {
      provider: "FOTMOB",
      providerLeagueId: String(league.leagueId),
      OR: [{ season: { in: sportsRuSeasonAliases(league.season) } }, { season: null }]
    }
  });
  if (!macheteLeague) return buildPlannerRoundFixtures([], now);

  const fixtures = await prisma.macheteFixture.findMany({
    where: {
      leagueId: macheteLeague.id,
      OR: [{ status: { notIn: ["FINISHED", "PLAYED", "CANCELLED", "POSTPONED"] } }, { kickoffAt: { gte: startOfTodayUtc(now) } }]
    },
    include: {
      homeTeam: { select: { providerTeamId: true, name: true, shortName: true } },
      awayTeam: { select: { providerTeamId: true, name: true, shortName: true } }
    },
    orderBy: [{ kickoffAt: "asc" }, { id: "asc" }],
    take: 180
  });

  return buildPlannerRoundFixtures(
    fixtures.map((fixture) => ({
      id: fixture.providerFixtureId ?? fixture.id,
      round: fixture.round ?? null,
      matchDate: fixture.kickoffAt,
      homeTeamId: fixture.homeTeam?.providerTeamId ?? null,
      awayTeamId: fixture.awayTeam?.providerTeamId ?? null,
      homeTeamName: fixture.homeTeam?.shortName ?? fixture.homeTeam?.name ?? null,
      awayTeamName: fixture.awayTeam?.shortName ?? fixture.awayTeam?.name ?? null,
      homeTeamFullName: fixture.homeTeam?.name ?? null,
      awayTeamFullName: fixture.awayTeam?.name ?? null,
      finished: fixture.status === "FINISHED" || fixture.status === "PLAYED",
      cancelled: fixture.status === "CANCELLED" || fixture.status === "POSTPONED"
    })),
    now
  );
}

function groupMatchesByRound<T extends {
  id: string;
  round: string | null;
  matchDate: Date | null;
  providerRoundId?: string | null;
  providerRoundLabel?: string | null;
  providerRoundOrdinal?: number | null;
}>(matches: T[]) {
  const groups = new Map<string, { id: string; label: string; startsAt: Date | null; rank: number; matches: T[] }>();
  for (const match of matches) {
    const roundLabel = normalizeRoundLabel(match.round);
    const dateKey = match.matchDate ? match.matchDate.toISOString().slice(0, 10) : `fixture-${match.id}`;
    const id = match.providerRoundId ?? (roundLabel ? `round:${roundLabel}` : `date:${dateKey}`);
    const label = match.providerRoundLabel ?? (roundLabel ? `Round ${roundLabel}` : formatDate(match.matchDate));
    const existing = groups.get(id);
    if (existing) {
      existing.matches.push(match);
      if (dateMs(match.matchDate) < dateMs(existing.startsAt)) existing.startsAt = match.matchDate;
      continue;
    }

    groups.set(id, {
      id,
      label,
      startsAt: match.matchDate,
      rank: match.providerRoundOrdinal ?? (roundLabel ? Number(roundLabel) || dateMs(match.matchDate) : dateMs(match.matchDate)),
      matches: [match]
    });
  }

  return [...groups.values()].sort((left, right) => left.rank - right.rank || dateMs(left.startsAt) - dateMs(right.startsAt));
}

function addTeamFixture(map: Map<string, Map<string, PlannerFixture[]>>, roundId: string, fixture: PlannerFixture) {
  const roundMap = map.get(roundId) ?? new Map<string, PlannerFixture[]>();
  const fixtures = roundMap.get(fixture.teamId) ?? [];
  fixtures.push(fixture);
  roundMap.set(fixture.teamId, fixtures);
  map.set(roundId, roundMap);
}

function findOpponentTeamStat(match: TeamStrengthMatchInput, stat: TeamStrengthMatchInput["teamStats"][number]) {
  const opponentTeamId =
    stat.opponentTeamId ??
    (stat.teamId === match.homeTeamId ? match.awayTeamId : stat.teamId === match.awayTeamId ? match.homeTeamId : null);

  return (
    match.teamStats.find((candidate) => opponentTeamId && candidate.teamId === opponentTeamId) ??
    match.teamStats.find((candidate) => candidate.teamId !== stat.teamId) ??
    null
  );
}

function teamStatSide(match: TeamStrengthMatchInput, stat: TeamStrengthMatchInput["teamStats"][number]): TeamStrengthSide | null {
  if (stat.isHome === true) return "home";
  if (stat.isHome === false) return "away";
  if (stat.teamId === match.homeTeamId) return "home";
  if (stat.teamId === match.awayTeamId) return "away";
  return null;
}

function profileFromSamples(samples: TeamStrengthSample[], leaguePrior?: TeamStrengthProfile): TeamStrengthProfile {
  if (!leaguePrior) {
    return {
      home: strengthBlock(samples.filter((sample) => sample.side === "home")),
      away: strengthBlock(samples.filter((sample) => sample.side === "away")),
      overall: strengthBlock(samples)
    };
  }

  const overall = strengthBlock(samples, leaguePrior.overall, teamStrengthOverallPriorMatches);
  return {
    home: strengthBlock(
      samples.filter((sample) => sample.side === "home"),
      venueAdjustedStrengthPrior(overall, leaguePrior.home, leaguePrior.overall),
      teamStrengthVenuePriorMatches
    ),
    away: strengthBlock(
      samples.filter((sample) => sample.side === "away"),
      venueAdjustedStrengthPrior(overall, leaguePrior.away, leaguePrior.overall),
      teamStrengthVenuePriorMatches
    ),
    overall
  };
}

function strengthBlock(samples: TeamStrengthSample[], prior?: TeamStrengthBlock, priorMatches = 0): TeamStrengthBlock {
  return {
    matches: samples.length,
    xgForPerMatch: weightedStrengthAverage(samples, "xgFor", prior?.xgForPerMatch ?? null, priorMatches),
    xgAgainstPerMatch: weightedStrengthAverage(samples, "xgAgainst", prior?.xgAgainstPerMatch ?? null, priorMatches)
  };
}

function weightedStrengthAverage(
  samples: TeamStrengthSample[],
  field: "xgFor" | "xgAgainst",
  prior: number | null,
  priorMatches: number
) {
  const known = samples.filter((sample) => sample[field] !== null);
  const sampleWeight = sum(known.map((sample) => sample.weight));
  const priorWeight = prior !== null ? priorMatches : 0;
  if (sampleWeight + priorWeight <= 0) return null;
  return (sum(known.map((sample) => (sample[field] ?? 0) * sample.weight)) + (prior ?? 0) * priorWeight) / (sampleWeight + priorWeight);
}

function venueAdjustedStrengthPrior(overall: TeamStrengthBlock, leagueVenue: TeamStrengthBlock, leagueOverall: TeamStrengthBlock): TeamStrengthBlock {
  return {
    matches: 0,
    xgForPerMatch: venueAdjustedMetric(overall.xgForPerMatch, leagueVenue.xgForPerMatch, leagueOverall.xgForPerMatch),
    xgAgainstPerMatch: venueAdjustedMetric(overall.xgAgainstPerMatch, leagueVenue.xgAgainstPerMatch, leagueOverall.xgAgainstPerMatch)
  };
}

function venueAdjustedMetric(teamOverall: number | null, leagueVenue: number | null, leagueOverall: number | null) {
  if (teamOverall === null) return leagueVenue ?? leagueOverall;
  if (leagueVenue === null || leagueOverall === null || leagueOverall <= 0) return teamOverall;
  return teamOverall * (leagueVenue / leagueOverall);
}

function teamStrengthRecencyWeight(value: Date | string | null | undefined, referenceDateMs: number | null) {
  const valueMs = teamStrengthMatchDateMs(value);
  if (valueMs === null || referenceDateMs === null) return 1;
  const ageDays = Math.max(0, (referenceDateMs - valueMs) / 86_400_000);
  return 0.5 ** (ageDays / teamStrengthHalfLifeDays);
}

function teamStrengthMatchDateMs(value: Date | string | null | undefined) {
  if (!value) return null;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function normalizeRoundLabel(value: string | null) {
  if (!value) return null;
  const match = value.match(/\d+/);
  return match?.[0] ?? value.trim();
}

function stringifyBigInt(value: bigint | null | undefined) {
  return value === null || value === undefined ? null : String(value);
}

function dateMs(value: Date | null) {
  return value?.getTime() ?? Number.MAX_SAFE_INTEGER;
}

function startOfTodayUtc(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}
