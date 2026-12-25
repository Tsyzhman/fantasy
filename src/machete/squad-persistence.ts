/** @spec spec://modules/agents/FEAT-017-squad-workflows#squads
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
import { Prisma, type PrismaClient } from "@prisma/client";
import { OFFICIAL_TRANSFER_ROSTER_SOURCE } from "@/core_data/models";
import { FPL_PROVIDER, FPL_SEASON } from "@/lib/providers/fpl";
import { fpl202627Rules } from "@/lib/providers/fpl-rules";
import { loadSportsRuFantasyPositionsByPlayerId, sportsRuSeasonAliases } from "./squad-price-roster";
import {
  countFantasySquadTransfers, fantasyTransferBudget, nextBankedTransfers,
  fantasyProviderPlaceholderPlannerPlayer, isFantasyProviderPlaceholderPlayerId,
  isFantasySquadPlayerId, parseFantasyProviderPlaceholders, normalizeFantasyHorizon,
  normalizeFantasyPosition, summarizeFantasySquad, createFantasySquadRoundPlans,
  validateFantasySquadForSave, type FantasyPlannerPlayer, type FantasyProviderPlaceholder,
  type FantasySquadRules, type FantasySquadSelection, type FantasySquadRoundPlan
} from "./squad_logic";

export const maxFantasySquadNameLength = 80;

async function ensureFantasyContest(
  tx: Prisma.TransactionClient,
  input: {
    contestId?: string | null;
    provider: string;
    leagueId: bigint;
    season: string;
    rules: FantasySquadRules;
  }
) {
  const delegate = (tx as unknown as { fantasyContest?: PrismaClient["fantasyContest"] }).fantasyContest;
  if (!delegate) {
    return { id: input.contestId ?? `test-${input.provider}-${input.leagueId}-${input.season}` };
  }
  if (input.contestId) {
    const existing = await delegate.findUnique({ where: { id: input.contestId }, select: { id: true } });
    if (!existing) throw new Error("Fantasy contest does not exist for the selected provider and league season.");
    return existing;
  }
  if (input.provider === FPL_PROVIDER) {
    const existing = await delegate.findUnique({
      where: { provider_leagueId_season: { provider: FPL_PROVIDER, leagueId: input.leagueId, season: FPL_SEASON } },
      select: { id: true }
    });
    if (!existing) throw new Error("FPL contest is not synchronized yet.");
    return existing;
  }
  return delegate.upsert({
    where: {
      provider_leagueId_season: {
        provider: input.provider,
        leagueId: input.leagueId,
        season: input.season
      }
    },
    update: {
      budgetLimit: input.rules.budgetLimit,
      squadSize: input.rules.squadSize,
      maxPlayersPerTeam: input.rules.maxPlayersPerTeam
    },
    create: {
      provider: input.provider,
      leagueId: input.leagueId,
      season: input.season,
      name: `${input.provider} ${input.leagueId} ${input.season}`,
      budgetLimit: input.rules.budgetLimit,
      squadSize: input.rules.squadSize,
      maxPlayersPerTeam: input.rules.maxPlayersPerTeam
    },
    select: { id: true }
  });
}

/** @spec spec://modules/agents/FEAT-017-squad-workflows#squads */
export async function saveFantasySquad(
  prisma: PrismaClient,
  input: {
    userId: string;
    leagueId: bigint;
    season: string;
    squadId?: string | null;
    name?: string;
    horizonRounds: number;
    selections: FantasySquadSelection[];
    roundPlans?: FantasySquadRoundPlan[];
    roundPlanRoundIds?: string[];
    rules: FantasySquadRules;
    provider?: string;
    contestId?: string | null;
    providerPlaceholders?: FantasyProviderPlaceholder[];
    resetTransferBaseline?: boolean;
    expectedUpdatedAt?: Date;
    expectedSportsPublicationId?: string | null;
    importedPublication?: { tourName?: string; id: string; firstMatchAt: Date };
    publication?: { tourName?: string; id: string; firstMatchAt: Date; baseline: string[]; expectedUpdatedAt: Date; profileId: string };
    providerSquadId?: string;
    strategy?: import("./squad_logic").FantasySquadStrategy;
  },
  transaction?: Prisma.TransactionClient
) {
  const horizonRounds = normalizeFantasyHorizon(input.horizonRounds, input.rules.horizonOptions);
  const name = normalizeFantasySquadName(input.name);
  const save = async (tx: Prisma.TransactionClient) => {
    const provider = input.provider ?? "SPORTS_RU";
    const providerPlaceholders = parseFantasyProviderPlaceholders(input.providerPlaceholders, provider);
    const placeholdersById = new Map(providerPlaceholders.map((placeholder) => [placeholder.playerId, placeholder]));
    const selectionIds = new Set(input.selections.map((selection) => selection.playerId));
    if (selectionIds.size !== input.selections.length || input.selections.some((selection) =>
      !/^\d+$/.test(selection.playerId) && !placeholdersById.has(selection.playerId)
    )) {
      throw new Error("Fantasy squad contains an invalid provider placeholder.");
    }
    const canonicalSelections = input.selections.filter((selection) => !isFantasyProviderPlaceholderPlayerId(selection.playerId));
    const roundPlans = (input.roundPlans ?? createFantasySquadRoundPlans(input.selections)).map((plan) => ({
      ...plan,
      selections: plan.selections.map((selection) => {
        const placeholder = placeholdersById.get(selection.playerId);
        return placeholder ? { ...selection, purchasePrice: placeholder.price } : selection;
      })
    }));
    if (roundPlans.some((plan) => plan.selections.some((selection) =>
      !/^\d+$/.test(selection.playerId) && !placeholdersById.has(selection.playerId)
    ))) {
      throw new Error("Fantasy squad round plan contains an invalid provider placeholder.");
    }
    const usedPlaceholderIds = new Set(
      roundPlans.flatMap((plan) => plan.selections.map((selection) => selection.playerId))
        .filter(isFantasyProviderPlaceholderPlayerId)
    );
    const storedProviderPlaceholders = providerPlaceholders.filter((placeholder) => usedPlaceholderIds.has(placeholder.playerId));
    const contest = await ensureFantasyContest(tx, {
      contestId: input.contestId,
      provider,
      leagueId: input.leagueId,
      season: input.season,
      rules: input.rules
    });
    const selectedPlayerIds = [...new Set(canonicalSelections.map((selection) => selection.playerId))].map(BigInt);
    const sportsSeasons = sportsRuSeasonAliases(input.season);
    const [fotmobRosterRows, sportsRosterRows, fplPriceRows, sportsPositionsByPlayerId] = await Promise.all([
      provider === FPL_PROVIDER || selectedPlayerIds.length === 0
        ? Promise.resolve([] as Array<{ playerId: bigint; teamId: bigint; position: string | null; source: string }>)
        : tx.$queryRaw<Array<{ playerId: bigint; teamId: bigint; position: string | null; source: string }>>(Prisma.sql`
          SELECT
            "player_id" AS "playerId",
            "team_id" AS "teamId",
            "position",
            "source"
          FROM "team_player_seasons"
          WHERE "league_id" = ${input.leagueId}
            AND "season" = ${input.season}
            AND "player_id" IN (${Prisma.join(selectedPlayerIds)})
            AND "active" = TRUE
          FOR SHARE
        `),
      provider === FPL_PROVIDER || selectedPlayerIds.length === 0
        ? Promise.resolve([] as Array<{ playerId: bigint; teamId: bigint; position: string | null }>)
        : tx.$queryRaw<Array<{ playerId: bigint; teamId: bigint; position: string | null }>>(Prisma.sql`
          SELECT
            prices."player_id" AS "playerId",
            prices."team_id" AS "teamId",
            prices."position"
          FROM "fantasy_player_prices" prices
          INNER JOIN "league_season_teams" season_team
            ON season_team."league_id" = ${input.leagueId}
            AND season_team."season" = ${input.season}
            AND season_team."team_id" = prices."team_id"
            AND season_team."active" = TRUE
          WHERE prices."provider" = 'SPORTS_RU'
            AND prices."contest_id" = ${contest.id}
            AND prices."league_id" = ${input.leagueId}
            AND prices."season" IN (${Prisma.join(sportsSeasons)})
            AND prices."player_id" IN (${Prisma.join(selectedPlayerIds)})
            AND prices."team_id" IS NOT NULL
          ORDER BY prices."last_seen_at" DESC
          FOR SHARE OF prices, season_team
        `),
      provider === FPL_PROVIDER
        ? tx.fantasyPlayerPrice.findMany({
            where: { contestId: contest.id, provider: FPL_PROVIDER, playerId: { in: selectedPlayerIds } },
            select: { playerId: true, teamId: true, position: true, price: true },
            orderBy: { lastSeenAt: "desc" }
          })
        : Promise.resolve([] as Array<{ playerId: bigint | null; teamId: bigint | null; position: string | null; price: number }>),
      provider === FPL_PROVIDER
        ? Promise.resolve(new Map<string, string>())
        : loadSportsRuFantasyPositionsByPlayerId(tx, {
            leagueId: input.leagueId,
            season: input.season,
            contestId: contest.id
          })
    ]);
    const fplRosterByPlayerId = new Map(
      fplPriceRows
        .filter((row) => row.playerId && row.teamId)
        .map((row) => [String(row.playerId), { playerId: row.playerId!, teamId: row.teamId!, position: row.position }] as const)
    );
    const rosterByPlayerId = provider === FPL_PROVIDER
      ? fplRosterByPlayerId
      : authoritativeFantasyRosterByPlayerId(fotmobRosterRows, sportsRosterRows);
    if (selectedPlayerIds.length !== canonicalSelections.length || rosterByPlayerId.size !== selectedPlayerIds.length) {
      throw new Error("Fantasy squad contains a player who is no longer active in the selected league and season.");
    }
    const positionByPlayerId = new Map(
      canonicalSelections.map((selection) => [
        selection.playerId,
        (provider === FPL_PROVIDER
          ? fplPriceRows.find((row) => String(row.playerId) === selection.playerId)?.position
          : sportsPositionsByPlayerId.get(selection.playerId))
        ?? rosterByPlayerId.get(selection.playerId)?.position
        ?? null
      ])
    );
    if (canonicalSelections.some((selection) => normalizeFantasyPosition(positionByPlayerId.get(selection.playerId)) === "UNK")) {
      throw new Error("Fantasy squad contains a player without an authoritative fantasy position.");
    }
    const resolvedPool = input.selections.map((selection) => {
      const placeholder = placeholdersById.get(selection.playerId);
      if (placeholder) {
        return fantasyProviderPlaceholderPlannerPlayer(placeholder, String(input.leagueId), horizonRounds);
      }
      const position = positionByPlayerId.get(selection.playerId)!;
      const teamId = String(rosterByPlayerId.get(selection.playerId)!.teamId);
      return {
        id: selection.playerId,
        playerId: selection.playerId,
        teamId,
        name: `Player ${selection.playerId}`,
        teamName: `Team ${teamId}`,
        leagueName: String(input.leagueId),
        position,
        positionGroup: normalizeFantasyPosition(position),
        price: selection.purchasePrice ?? 0,
        priceSource: provider === FPL_PROVIDER ? "FPL" as const : "ESTIMATED" as const,
        predictedFp: null,
        valueScore: 0,
        roundPoints: [],
        fixtures: [],
        fixtureDifficulties: []
      };
    });
    const resolvedSummary = summarizeFantasySquad(resolvedPool, input.selections, input.rules, horizonRounds);
    if (resolvedSummary.violations.length > 0) {
      throw new Error(`Fantasy squad changed during save: ${resolvedSummary.violations[0]}`);
    }
    const bank = resolvedSummary.bank;
    let squad: { id: string; name: string };
    if (input.squadId) {
      const ownedSquad = await tx.userFantasySquad.findFirst({
        where: {
          id: input.squadId,
          userId: input.userId,
          provider,
          contestId: contest.id,
          leagueId: input.leagueId,
          season: input.season
        },
        select: { id: true, updatedAt: true, filters: true, players: { select: { playerId: true } } }
      });
      if (!ownedSquad) throw new Error("Fantasy squad does not belong to the selected user, league, and season.");
      const publication = input.publication;
      if (input.expectedSportsPublicationId !== undefined &&
          input.expectedSportsPublicationId !== sportsPublicationId(ownedSquad.filters)) {
        throw new Error("SPORTS_PUBLICATION_CHANGED");
      }
      const transferBaselinePlayerIds = input.publication?.baseline ?? resolveFantasySquadTransferBaseline({
        stored: fantasySquadTransferBaselineFromFilters(ownedSquad.filters),
        previousPlayerIds: (ownedSquad.players ?? []).map((player) => String(player.playerId)),
        nextPlayerIds: input.selections.map((selection) => selection.playerId),
        squadSize: input.rules.squadSize,
        reset: input.resetTransferBaseline === true
      });
      squad = await tx.userFantasySquad.update({
        where: {
          id: ownedSquad.id, updatedAt: publication?.expectedUpdatedAt ?? input.expectedUpdatedAt ?? ownedSquad.updatedAt,
          ...(publication ? { user: { externalProfiles: { some: { provider: "SPORTS_RU", providerUserId: publication.profileId } } } } : {})
        },
        data: {
          name,
          budgetLimit: input.rules.budgetLimit,
          bank,
          horizonRounds,
          filters: fantasySquadFiltersPayload({
            previousFilters: ownedSquad.filters,
            sportsPublicationId: (publication ?? input.importedPublication)?.id,
            sportsPublicationTour: (publication ?? input.importedPublication)?.tourName,
            sportsPreviousRoundIds: publication ? fantasySquadRoundIdsFromFilters(ownedSquad.filters) : undefined,
            sportsPublicationAt: (publication ?? input.importedPublication)?.firstMatchAt.toISOString(),
            providerSquadId: input.providerSquadId,
            strategy: input.strategy,
            roundPlans,
            providerPlaceholders: storedProviderPlaceholders,
            roundPlanRoundIds: normalizeFantasySquadRoundIds(input.roundPlanRoundIds),
            transferBaselinePlayerIds
          })
        },
        select: { id: true, name: true }
      });
    } else {
      const transferBaselinePlayerIds = resolveFantasySquadTransferBaseline({
        stored: null,
        previousPlayerIds: [],
        nextPlayerIds: input.selections.map((selection) => selection.playerId),
        squadSize: input.rules.squadSize,
        reset: input.resetTransferBaseline === true
      });
      squad = await tx.userFantasySquad.create({
        data: {
          userId: input.userId,
          provider,
          contestId: contest.id,
          leagueId: input.leagueId,
          season: input.season,
          name,
          budgetLimit: input.rules.budgetLimit,
          bank,
          horizonRounds,
          filters: fantasySquadFiltersPayload({
            sportsPublicationId: input.importedPublication?.id,
            sportsPublicationTour: input.importedPublication?.tourName,
            sportsPublicationAt: input.importedPublication?.firstMatchAt.toISOString(),
            strategy: input.strategy,
            providerSquadId: input.providerSquadId,
            roundPlans,
            providerPlaceholders: storedProviderPlaceholders,
            roundPlanRoundIds: normalizeFantasySquadRoundIds(input.roundPlanRoundIds),
            transferBaselinePlayerIds
          })
        },
        select: { id: true, name: true }
      });
    }

    await tx.userFantasySquadPlayer.deleteMany({ where: { squadId: squad.id } });
    await tx.userFantasySquadPlayer.createMany({
      data: input.selections.flatMap((selection, index) => {
        if (isFantasyProviderPlaceholderPlayerId(selection.playerId)) return [];
        return [{
          squadId: squad.id,
          playerId: BigInt(selection.playerId),
          teamId: rosterByPlayerId.get(selection.playerId)!.teamId,
          position: positionByPlayerId.get(selection.playerId)!,
          isStarter: selection.isStarter,
          isLocked: selection.isLocked,
          isCaptain: selection.isCaptain,
          isViceCaptain: selection.isViceCaptain,
          slotIndex: selection.slotIndex ?? index,
          purchasePrice: selection.purchasePrice
        }];
      })
    });

    return squad;
  };
  return transaction ? save(transaction) : prisma.$transaction(save);
}

export function authoritativeFantasyRosterByPlayerId<T extends {
  playerId: bigint;
  teamId: bigint;
  position: string | null;
  source?: string | null;
}>(fotmobRows: T[], sportsRows: T[]) {
  const rosterByPlayerId = new Map(fotmobRows.map((row) => [String(row.playerId), row]));
  const protectedPlayerIds = new Set(
    fotmobRows
      .filter((row) => row.source === OFFICIAL_TRANSFER_ROSTER_SOURCE)
      .map((row) => String(row.playerId))
  );
  const sportsPlayerIds = new Set<string>();
  for (const row of sportsRows) {
    const playerId = String(row.playerId);
    if (sportsPlayerIds.has(playerId) || protectedPlayerIds.has(playerId)) continue;
    sportsPlayerIds.add(playerId);
    rosterByPlayerId.set(playerId, row);
  }
  return rosterByPlayerId;
}

export function fantasySquadRoundPlansFromFilters(
  filters: unknown,
  fallbackSelections: FantasySquadSelection[],
  playersById?: ReadonlyMap<string, FantasyPlannerPlayer>
) {
  const fallback = createFantasySquadRoundPlans(fallbackSelections);
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return fallback;
  const rawPlans = (filters as { roundPlans?: unknown }).roundPlans;
  if (!Array.isArray(rawPlans)) return fallback;

  return fallback.map((fallbackPlan, roundOffset) => {
    const raw = rawPlans.find((item) => item && typeof item === "object" && !Array.isArray(item) && Number((item as { roundOffset?: unknown }).roundOffset) === roundOffset);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallbackPlan;
    const rawSelections = Array.isArray((raw as { selections?: unknown }).selections) ? (raw as { selections: unknown[] }).selections : [];
    const seen = new Set<string>();
    const selections = rawSelections.flatMap((item, index): FantasySquadSelection[] => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const record = item as Record<string, unknown>;
      const playerId = typeof record.playerId === "string" && isFantasySquadPlayerId(record.playerId) ? record.playerId : null;
      if (!playerId || seen.has(playerId) || (playersById && !playersById.has(playerId))) return [];
      seen.add(playerId);
      const purchasePrice = Number(record.purchasePrice);
      return [{
        playerId,
        isStarter: record.isStarter !== false,
        isLocked: record.isLocked === true,
        isCaptain: record.isCaptain === true,
        isViceCaptain: record.isViceCaptain === true,
        slotIndex: Number.isInteger(Number(record.slotIndex)) ? Math.max(0, Number(record.slotIndex)) : index,
        purchasePrice: Number.isFinite(purchasePrice) ? purchasePrice : null
      }];
    });
    return {
      roundOffset,
      linkedToPrevious: roundOffset > 0 && (raw as { linkedToPrevious?: unknown }).linkedToPrevious !== false,
      selections: selections.length > 0 || fallbackSelections.length === 0 ? selections : fallbackPlan.selections
    };
  });
}

export function fantasySquadTransferBaselineFromFilters(filters: unknown): string[] | null {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return null;
  const raw = (filters as { transferBaselinePlayerIds?: unknown }).transferBaselinePlayerIds;
  if (!Array.isArray(raw)) return null;
  const ids = [...new Set(raw.filter((value): value is string => typeof value === "string" && value.trim().length > 0))];
  return ids.length > 0 ? ids : null;
}

export function resolveFantasySquadTransferBaseline(input: {
  stored: string[] | null;
  previousPlayerIds: string[];
  nextPlayerIds: string[];
  squadSize: number;
  reset?: boolean;
}) {
  if (input.reset) return uniquePlayerIds(input.nextPlayerIds);
  if (input.stored && input.stored.length > 0) return uniquePlayerIds(input.stored);
  if (input.previousPlayerIds.length === input.squadSize) return uniquePlayerIds(input.previousPlayerIds);
  if (input.nextPlayerIds.length === input.squadSize) return uniquePlayerIds(input.nextPlayerIds);
  return uniquePlayerIds(input.nextPlayerIds);
}

function uniquePlayerIds(values: string[]) {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#data */
export function fantasySquadFiltersPayload(input: {
  sportsPublicationId?: string;
  sportsPublicationAt?: string;
  sportsPreviousRoundIds?: string[];
  sportsPublicationTour?: string;
  providerSquadId?: string;
  previousFilters?: unknown;
  strategy?: import("./squad_logic").FantasySquadStrategy;
  roundPlans: FantasySquadRoundPlan[];
  providerPlaceholders: FantasyProviderPlaceholder[];
  roundPlanRoundIds: string[];
  transferBaselinePlayerIds: string[];
}) {
  const previousFilters = input.previousFilters && typeof input.previousFilters === "object" && !Array.isArray(input.previousFilters)
    ? { ...input.previousFilters as Prisma.InputJsonObject } : {};
  delete previousFilters.transferBaselinePlayerIds;
  return {
    ...previousFilters,
    ...(input.sportsPublicationId ? { sportsPublicationId: input.sportsPublicationId, sportsPublicationAt: input.sportsPublicationAt, sportsPublicationTour: input.sportsPublicationTour } : {}),
    ...(input.sportsPreviousRoundIds ? { sportsPreviousRoundIds: input.sportsPreviousRoundIds } : {}),
    ...(input.strategy ? { strategy: input.strategy } : {}),
    ...(input.providerSquadId ? { globalStrategyBinding: { providerSquadId: input.providerSquadId } } : {}),
    roundPlans: input.roundPlans,
    providerPlaceholders: input.providerPlaceholders,
    roundPlanRoundIds: input.roundPlanRoundIds,
    ...(input.transferBaselinePlayerIds.length > 0 ? { transferBaselinePlayerIds: input.transferBaselinePlayerIds } : {})
  };
}

export function sportsPublicationId(filters: unknown) {
  const id = (filters as { sportsPublicationId?: unknown } | null)?.sportsPublicationId;
  return typeof id === "string" ? id : null;
}

export function savedFantasySquadTransferState(filters: unknown, openingFreeTransfers: number | null) {
  const value = filters && typeof filters === "object" ? (filters as { strategy?: unknown }).strategy : null;
  const strategy: import("./squad_logic").FantasySquadStrategy = value === "GLOBAL_AUTO" || value === "reliable" || value === "upside" ? value : "balanced";
  return {
    strategy,
    sportsPublicationId: sportsPublicationId(filters),
    sportsPublicationTour: typeof (filters as { sportsPublicationTour?: unknown } | null)?.sportsPublicationTour === "string" ? (filters as { sportsPublicationTour: string }).sportsPublicationTour : undefined,
    sportsPreviousRoundIds: normalizeFantasySquadRoundIds((filters as { sportsPreviousRoundIds?: unknown } | null)?.sportsPreviousRoundIds),
    transferBaselinePlayerIds: fantasySquadTransferBaselineFromFilters(filters),
    openingFreeTransfers
  };
}

export async function loadOpeningFreeTransfers(
  prisma: Pick<Prisma.TransactionClient, "fantasyUserGameweekState">,
  input: { userId: string; provider: string; contestId: string | null }
) {
  if (input.provider !== FPL_PROVIDER || !input.contestId) return null;
  const state = await prisma.fantasyUserGameweekState.findFirst({
    where: { userId: input.userId, contestId: input.contestId, provider: FPL_PROVIDER },
    orderBy: { gameweek: "desc" },
    select: { bankedFreeTransfers: true }
  });
  return state?.bankedFreeTransfers ?? fpl202627Rules.initialFreeTransfers;
}

export function fantasySquadRoundIdsFromFilters(filters: unknown) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return [];
  return normalizeFantasySquadRoundIds((filters as { roundPlanRoundIds?: unknown }).roundPlanRoundIds);
}

export function fantasySquadRoundShift(storedRoundIds: string[], currentRoundIds: string[]) {
  const currentRoundId = currentRoundIds[0];
  if (!currentRoundId || storedRoundIds.length === 0 || storedRoundIds[0] === currentRoundId) return 0;

  const exactIndex = storedRoundIds.indexOf(currentRoundId);
  if (exactIndex > 0) return exactIndex;

  const storedRoundNumber = fantasyRoundNumber(storedRoundIds[0]);
  const currentRoundNumber = fantasyRoundNumber(currentRoundId);
  if (storedRoundNumber === null || currentRoundNumber === null || currentRoundNumber <= storedRoundNumber) return 0;
  return currentRoundNumber - storedRoundNumber;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
export function rolloverFantasySquadRoundPlans(input: {
  plans: FantasySquadRoundPlan[];
  shift: number;
  fallbackSelections: FantasySquadSelection[];
  pool: FantasyPlannerPlayer[];
  rules: FantasySquadRules;
}) {
  const plans = input.plans.length > 0 ? input.plans : createFantasySquadRoundPlans(input.fallbackSelections);
  const shift = Math.max(0, Math.floor(input.shift));
  if (shift === 0) return plans.map(cloneFantasySquadRoundPlan);

  const validate = (selections: FantasySquadSelection[]) =>
    validateFantasySquadForSave({ pool: input.pool, selections, rules: input.rules, horizon: 1 });
  const preferredStartIndex = Math.min(shift, plans.length - 1);
  const startCandidates = [
    ...plans.slice(0, preferredStartIndex + 1).reverse(),
    ...plans.slice(preferredStartIndex + 1),
    { roundOffset: 0, linkedToPrevious: false, selections: input.fallbackSelections }
  ];
  const validStart = startCandidates
    .map((plan) => validate(plan.selections))
    .find((result) => result.ok);
  const startSelections = validStart?.ok ? validStart.selections : [];
  const rolled = createFantasySquadRoundPlans(startSelections);
  const budget = fantasyTransferBudget(input.rules);
  let availableTransfers = budget.perRound;

  for (let roundOffset = 1; roundOffset < rolled.length; roundOffset += 1) {
    availableTransfers = budget.byRound?.[roundOffset] ?? availableTransfers;
    const sourceIndex = roundOffset + shift;
    if (sourceIndex >= plans.length) {
      rolled[roundOffset].selections = rolled[roundOffset - 1].selections.map((selection) => ({ ...selection }));
      availableTransfers = nextBankedTransfers(availableTransfers, 0, budget);
      continue;
    }

    const sourcePlan = plans[sourceIndex];
    const validated = validate(sourcePlan.selections);
    const previousSelections = rolled[roundOffset - 1].selections;
    const transferCount = validated.ok ? countFantasySquadTransfers(previousSelections, validated.selections) : Number.POSITIVE_INFINITY;
    if (!validated.ok || transferCount > availableTransfers) {
      rolled[roundOffset].selections = previousSelections.map((selection) => ({ ...selection }));
      rolled[roundOffset].linkedToPrevious = true;
      availableTransfers = nextBankedTransfers(availableTransfers, 0, budget);
      continue;
    }
    availableTransfers = nextBankedTransfers(availableTransfers, transferCount, budget);

    rolled[roundOffset] = {
      roundOffset,
      linkedToPrevious: sourcePlan.linkedToPrevious,
      selections: validated.selections.map((selection) => ({ ...selection }))
    };
  }

  return rolled;
}

function normalizeFantasySquadRoundIds(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim().slice(0, 128))
    .slice(0, 5);
}

function fantasyRoundNumber(roundId: string) {
  const match = roundId.match(/^(?:round:|fpl:event:|sports-ru:tour:|[a-z0-9-]+:round:)(\d+)(?::|$)/i);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

function cloneFantasySquadRoundPlan(plan: FantasySquadRoundPlan): FantasySquadRoundPlan {
  return {
    ...plan,
    selections: plan.selections.map((selection) => ({ ...selection }))
  };
}

export function normalizeFantasySquadName(value: string | null | undefined, fallback = "My squad") {
  const normalized = value?.replace(/\s+/g, " ").trim() || fallback;
  return normalized.slice(0, maxFantasySquadNameLength).trim() || fallback;
}

export function defaultFantasySquadNameForUser(user: { name?: string | null; email?: string | null }) {
  const displayName = user.name?.replace(/\s+/g, " ").trim()
    || user.email?.split("@", 1)[0]?.replace(/\s+/g, " ").trim()
    || "User";
  const suffix = " squad";
  const stem = displayName.slice(0, maxFantasySquadNameLength - suffix.length).trimEnd() || "User";
  return `${stem}${suffix}`;
}

export function uniqueFantasySquadName(existingNames: Iterable<string>, requestedName: string | null | undefined) {
  const baseName = normalizeFantasySquadName(requestedName);
  const used = new Set([...existingNames].map((name) => normalizeFantasySquadName(name).toLocaleLowerCase()));
  if (!used.has(baseName.toLocaleLowerCase())) return baseName;

  for (let index = 2; index < 10_000; index += 1) {
    const suffix = ` (${index})`;
    const stem = baseName.slice(0, Math.max(1, maxFantasySquadNameLength - suffix.length)).trimEnd();
    const candidate = `${stem}${suffix}`;
    if (!used.has(candidate.toLocaleLowerCase())) return candidate;
  }

  return `${baseName.slice(0, maxFantasySquadNameLength - 14)} ${Date.now()}`;
}
