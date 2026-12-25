import type { Prisma, PrismaClient } from "@prisma/client";
import type { FotMobFixture } from "@/providers/fotmob/types";
import { enqueueCurrentXiTeamsSnapshotRefresh } from "@/machete/fantasy-player-pool-refresh-queue";
import { verifyKnownFixture, verifyReplacement, type KnownFixture } from "./fixture-recovery";
import { extractPlayerDetail } from "./player-detail";

import { createFotMobClient, FotMobFixtureDetailsUnavailableError, type FotMobClient } from "./fotmob_client";
import type { IngestionScope } from "./ingestion-scope";
import { canonicalLeagueIdForIdentity, targetLeagueForCanonicalId } from "./league-aliases";
import { configForLeague } from "./league-season-policy";
import {
  CORE_SCHEMA_VERSION,
  DEFAULT_PARSER_VERSION,
  FOTMOB_SOURCE,
  SPORTS_RU_MATCH_SOURCE,
  asRecord,
  payloadHash,
  sourceIdToBigInt,
  type MatchShotData,
  type ParsedMatchPayload
} from "./models";
import { normalizeParsedMatchPayloadLinks, type ParsedPayloadDataQuality } from "./payload-normalization";
import { parse_match_metadata, parse_payload, parse_shots } from "./parsers";
import {
  CoreEventRepository,
  CoreIngestionRepository,
  CoreMatchRepository,
  CorePlayerRepository,
  CoreShotRepository,
  CoreStatsRepository,
  CoreTeamRepository,
  RawPayloadRepository
} from "./repositories";
import { assertCupSeasonDate, validate_ingestion_scope } from "./scope-validation";

export type IngestMatchOptions = {
  client?: FotMobClient;
  parserVersion?: string;
  schemaVersion?: string;
  leagueId?: bigint | string | number | null;
  season?: string | null;
  forceRefresh?: boolean;
  forceReparse?: boolean;
  requireDetailedPayload?: boolean;
  rawReceivedAt?: Date | null;
  expectedFixture?: KnownFixture;
};

export type IngestMatchResult = {
  matchId: bigint;
  fetched: boolean;
  skipped: boolean;
  rawPayloadHash?: string;
  shotsParsed: number;
  playerStatsParsed: number;
  teamStatsParsed: number;
  dataQuality: ParsedPayloadDataQuality;
};

const emptyDataQuality: ParsedPayloadDataQuality = {
  repaired: {
    teamStatsTeamIds: 0,
    teamStatsOpponentTeamIds: 0,
    playerStatsTeamIds: 0,
    playerStatsOpponentTeamIds: 0,
    shotTeamIds: 0,
    shotOpponentTeamIds: 0,
    eventTeamIds: 0
  },
  dropped: {
    teamStats: 0,
    playerStats: 0
  }
};

type PrismaIngestionClient = PrismaClient | Prisma.TransactionClient;

export async function ingest_match(prisma: PrismaClient, match_id: bigint | string | number, options: IngestMatchOptions = {}): Promise<IngestMatchResult> {
  const matchId = sourceIdToBigInt(match_id, "match");
  if (!matchId) throw new Error("match_id is required.");

  const matchRepository = new CoreMatchRepository(prisma);
  const rawRepository = new RawPayloadRepository(prisma);
  const [existingMatch, existingRaw] = await Promise.all([matchRepository.find(matchId), rawRepository.find(matchId)]);

  if (options.forceReparse && existingRaw && existingRaw.source !== SPORTS_RU_MATCH_SOURCE) {
    return reparse_match(prisma, matchId, options.parserVersion ?? DEFAULT_PARSER_VERSION);
  }

  if (
    !options.forceRefresh
    && (!existingRaw || (existingRaw.isFinal && existingRaw.source === FOTMOB_SOURCE))
    && existingMatch?.finished
    && existingMatch.rawReceivedAt
    && existingMatch.normalizedAt
    && (await hasNormalizedDetailedMatchPayload(prisma, matchId))
  ) {
    return {
      matchId,
      fetched: false,
      skipped: true,
      rawPayloadHash: existingRaw?.payloadHash,
      shotsParsed: 0,
      playerStatsParsed: 0,
      teamStatsParsed: 0,
      dataQuality: emptyDataQuality
    };
  }

  const client = options.client ?? createFotMobClient();
  let details: Awaited<ReturnType<FotMobClient["getFixtureDetails"]>>;
  try {
    details = await client.getFixtureDetails(String(match_id));
  } catch (error) {
    if (error instanceof FotMobFixtureDetailsUnavailableError) {
      if (options.requireDetailedPayload) {
        throw new Error(
          `${error.message}. This ingestion scope requires detailed match payloads, so the job is failing instead of creating a misleading partial database.`
        );
      }
      console.warn(`[core_data] ${error.message}; skipping matchDetails fetch until FotMob exposes a usable payload.`);
      return {
        matchId,
        fetched: false,
        skipped: true,
        shotsParsed: 0,
        playerStatsParsed: 0,
        teamStatsParsed: 0,
        dataQuality: emptyDataQuality
      };
    }
    throw error;
  }
  const rawReceivedAt = new Date();

  const payloadMatch = parse_match_metadata(canonicalMatchPayload(details));
  const payloadMatchId = payloadMatch.id && payloadMatch.id !== 0n ? payloadMatch.id : matchId;
  const scopeLeagueId = sourceIdToBigInt(options.leagueId, "league");
  const payloadLeagueId = scopeLeagueId ?? payloadMatch.leagueId;
  const payloadSeason = options.season ?? payloadMatch.season ?? null;
  if (payloadMatchId !== matchId) {
    console.warn(
      `[core_data] Requested FotMob match ${String(matchId)} resolved to canonical match ${String(payloadMatchId)}; storing canonical payload under its real id.`
    );
  }

  return persist_match_payload(prisma, details, {
    ...options,
    ...(existingRaw?.source === SPORTS_RU_MATCH_SOURCE && existingMatch
      ? { expectedFixture: { ...existingMatch, rawPayload: { source: existingRaw.source, payloadHash: existingRaw.payloadHash } } }
      : {}),
    matchId: payloadMatchId,
    leagueId: payloadLeagueId ?? options.leagueId,
    season: payloadSeason,
    fetched: true,
    rawReceivedAt
  });
}

export async function discover_matches_for_scope(client: FotMobClient, scope: IngestionScope) {
  const fixtures = await client.getFixtures(String(scope.league_id), scope.season);
  const skipIds = parseFotMobSkipList(process.env.MACHETE_FOTMOB_SKIP_FIXTURE_IDS);
  const skipped: string[] = [];
  const discovered = fixtures.filter((fixture) => {
    if (skipIds.has(fixture.id)) {
      skipped.push(fixture.id);
      return false;
    }
    if (fixture.status === "FINISHED") return scope.include_finished;
    if (fixture.status === "LIVE") return scope.include_live;
    return scope.include_upcoming;
  });
  if (skipped.length > 0) {
    console.warn(
      `[core_data] Skipping ${skipped.length} fixture(s) via MACHETE_FOTMOB_SKIP_FIXTURE_IDS for league ${scope.league_id} / ${scope.season}: ${skipped.join(", ")}`
    );
  }
  validate_ingestion_scope(scope, discovered);
  const distinct = new Map<string, FotMobFixture>();
  for (const fixture of discovered) {
    const previous = distinct.get(fixture.id);
    if (previous && (previous.homeTeamId !== fixture.homeTeamId || previous.awayTeamId !== fixture.awayTeamId
      || previous.kickoffAt !== fixture.kickoffAt || previous.status !== fixture.status
      || previous.homeScore !== fixture.homeScore || previous.awayScore !== fixture.awayScore)) {
      throw new Error(`Conflicting FotMob fixture ${fixture.id}`);
    }
    distinct.set(fixture.id, fixture);
  }
  return [...distinct.values()];
}

export function fixtureRequiresDetailedPayload(fixture: Pick<FotMobFixture, "status">) {
  return fixture.status === "FINISHED" || fixture.status === "LIVE";
}

function parseFotMobSkipList(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(raw.split(/[\s,;]+/).map((value) => value.trim()).filter(Boolean));
}

export async function ingest_scope(
  prisma: PrismaClient,
  scope: IngestionScope,
  options: { client?: FotMobClient; parserVersion?: string; schemaVersion?: string; onMatchStart?: (matchId: bigint) => Promise<void> | void } = {}
) {
  const client = options.client ?? createFotMobClient();
  const fixtures = await discover_matches_for_scope(client, scope);
  let fetched = 0;
  let skipped = 0;
  let fixtureOnly = 0;
  let failed = 0;
  const affectedMatchIds: bigint[] = [];

  for (const fixture of fixtures) {
    const matchId = sourceIdToBigInt(fixture.id, "match");
    if (!matchId) continue;
    await options.onMatchStart?.(matchId);
    try {
      const canonicalLeagueId = BigInt(scope.canonical_league_id ?? scope.league_id);
      await upsert_discovered_fixture(prisma, fixture, canonicalLeagueId, scope.season);
      if (!fixtureRequiresDetailedPayload(fixture)) {
        fixtureOnly += 1;
        continue;
      }
      const result = await ingest_match(prisma, fixture.id, {
        client,
        leagueId: canonicalLeagueId,
        season: scope.season,
        parserVersion: options.parserVersion,
        schemaVersion: options.schemaVersion,
        forceRefresh: scope.force_refresh,
        forceReparse: scope.force_reparse,
        requireDetailedPayload: scope.require_detailed_payloads
      });
      // The unsigned detailed FotMob payload can omit fixture-list metadata
      // such as round, score and status. Re-apply the authoritative fixture
      // entry after parsing so null detail fields cannot erase those values.
      await upsert_discovered_fixture(prisma, fixture, canonicalLeagueId, scope.season);
      if (result.skipped) skipped += 1;
      else fetched += result.fetched ? 1 : 0;
      if (!result.skipped) affectedMatchIds.push(result.matchId);
    } catch (error) {
      failed += 1;
      console.warn(`[core_data] Match ingestion failed for ${fixture.id}: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  return {
    scope,
    matchesDiscovered: fixtures.length,
    fetched,
    skipped,
    fixtureOnly,
    failed,
    affectedMatchIds
  };
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
export async function persist_match_payload(
  prisma: PrismaClient,
  payload: unknown,
  options: IngestMatchOptions & { matchId?: bigint | null; fetched?: boolean } = {}
): Promise<IngestMatchResult> {
  const canonicalPayload = canonicalMatchPayload(payload);
  const parsed = parse_payload(canonicalPayload);
  const matchId = options.matchId ?? parsed.match.id;
  if (!matchId || matchId === 0n) throw new Error("FotMob match payload does not contain a usable match id.");

  const overrideLeagueId = canonicalSourceLeagueId(options.leagueId, parsed.leagues);
  const parsedLeague = parsed.match.leagueId ? parsed.leagues.find((league) => league.id === parsed.match.leagueId) : undefined;
  const parsedCanonicalLeagueId = parsed.match.leagueId
    ? sourceIdToBigInt(
        canonicalLeagueIdForIdentity({
          id: parsed.match.leagueId,
          name: parsedLeague?.name,
          country: parsedLeague?.country
        }),
        "league"
      )
    : null;
  const resolvedLeagueId = overrideLeagueId ?? parsedCanonicalLeagueId ?? parsed.match.leagueId;
  const enriched: ParsedMatchPayload = {
    ...parsed,
    leagues: scopedLeagues(parsed.leagues, resolvedLeagueId),
    match: {
      ...parsed.match,
      id: matchId,
      leagueId: resolvedLeagueId,
      season: options.season ?? parsed.match.season ?? null
    },
    teamStats: parsed.teamStats.map((row) => ({ ...row, matchId })),
    playerStats: parsed.playerStats.map((row) => ({ ...row, matchId })),
    events: parsed.events.map((row) => ({ ...row, matchId })),
    shots: parsed.shots.map((row) => ({ ...row, matchId }))
  };

  if (resolvedLeagueId && options.season) {
    assertCupSeasonDate(Number(resolvedLeagueId), options.season, enriched.match.utcTime ?? enriched.match.matchDate);
  }
  const normalized = normalizeParsedMatchPayloadLinks(enriched);
  // @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
  // A positive but unrelated provider ID must not create a third club or
  // cross-contaminate player histories. Missing IDs remain unknown.
  const { homeTeamId, awayTeamId } = normalized.parsed.match;
  // Legacy flat imports can carry unresolved placeholder links. Only
  // match pages and verified fixtures establish an authoritative pair.
  const headerTeams = asRecord(asRecord(canonicalPayload).header).teams;
  const hasPair = Array.isArray(headerTeams) && headerTeams.length === 2;
  if ((options.expectedFixture || hasPair) && homeTeamId && awayTeamId) {
    for (const stat of [...normalized.parsed.teamStats, ...normalized.parsed.playerStats]) {
      for (const club of [stat.teamId, stat.opponentTeamId]) {
        if (club && club !== homeTeamId && club !== awayTeamId) {
          throw new Error(`FotMob match ${matchId} contains statistics for unrelated team ${club}`);
        }
      }
    }
  }
  if (options.expectedFixture) {
    const { provisional: _provisional, ...verified } = verifyKnownFixture(options.expectedFixture, canonicalPayload);
    Object.assign(normalized.parsed.match, verified);
    for (const team of normalized.parsed.teamStats) {
      if (team.teamId === normalized.parsed.match.homeTeamId) team.goals = verified.homeScore;
      if (team.teamId === normalized.parsed.match.awayTeamId) team.goals = verified.awayScore;
    }
    verifyReplacement(options.expectedFixture, normalized.parsed);
  }
  const rawPayloadHash = payloadHash(canonicalPayload);
  const isFinal = normalized.parsed.match.finished && hasDetailedMatchPayload(canonicalPayload);
  await persistParsedPayloadAndMaybeRaw(prisma, normalized.parsed, {
    expected: options.expectedFixture,
    matchId,
    payload: canonicalPayload,
    payloadHash: rawPayloadHash,
    parserVersion: options.parserVersion ?? DEFAULT_PARSER_VERSION,
    schemaVersion: options.schemaVersion ?? CORE_SCHEMA_VERSION,
    isFinal,
    rawReceivedAt: options.rawReceivedAt ?? null
  });

  await invalidate_shotmap_cache_for_match(prisma, matchId);

  return {
    matchId,
    fetched: options.fetched ?? false,
    skipped: false,
    rawPayloadHash,
    shotsParsed: normalized.parsed.shots.length,
    playerStatsParsed: normalized.parsed.playerStats.length,
    teamStatsParsed: normalized.parsed.teamStats.length,
    dataQuality: normalized.dataQuality
  };
}

export async function reparse_match(prisma: PrismaClient, match_id: bigint | string | number, parser_version = DEFAULT_PARSER_VERSION) {
  const matchId = sourceIdToBigInt(match_id, "match");
  if (!matchId) throw new Error("match_id is required.");

  const raw = await new RawPayloadRepository(prisma).find(matchId);
  const existingMatch = await new CoreMatchRepository(prisma).find(matchId);
  if (!raw) {
    if (existingMatch?.finished) {
      throw new Error(`Match ${String(match_id)} is finalized, so raw payload is not stored anymore. Re-fetch the match with ingestion backfill instead.`);
    }
    throw new Error(`No raw FotMob payload stored for match ${String(match_id)}.`);
  }

  if (raw.source === SPORTS_RU_MATCH_SOURCE) {
    throw new Error("This match was recovered from Sports.ru. Fetch the full FotMob protocol to reparse it.");
  }

  const result = await persist_match_payload(prisma, raw.payload, {
    matchId,
    leagueId: existingMatch?.leagueId ?? undefined,
    season: existingMatch?.season ?? undefined,
    parserVersion: parser_version,
    schemaVersion: raw.schemaVersion ?? CORE_SCHEMA_VERSION,
    fetched: false
  });

  return {
    ...result,
    fetched: false
  };
}

export async function backfill_league_season(
  prisma: PrismaClient,
  league_id: bigint | string | number,
  season: string,
  options: { client?: FotMobClient; parserVersion?: string; schemaVersion?: string } = {}
) {
  const leagueId = sourceIdToBigInt(league_id, "league");
  if (!leagueId) throw new Error("league_id is required.");

  const client = options.client ?? createFotMobClient();
  const ingestionRepository = new CoreIngestionRepository(prisma);
  const run = await ingestionRepository.createRun({ jobType: "BACKFILL_LEAGUE_SEASON", leagueId, season });
  let matchesFetched = 0;
  let matchesSkipped = 0;
  let matchesFailed = 0;

  try {
    const scope = {
      source: "fotmob" as const,
      league_id: Number(league_id),
      season,
      date_from: null,
      date_to: null,
      include_finished: true,
      include_live: false,
      include_upcoming: false,
      max_matches: null,
      force_refresh: false,
      force_reparse: false,
      require_detailed_payloads: false
    };
    const fixtures = await discover_matches_for_scope(client, scope);
    await new CoreMatchRepository(prisma).upsertLeague({
      id: leagueId,
      name: `FotMob league ${String(league_id)}`,
      country: null,
      rawRef: String(league_id)
    });

    for (const fixture of fixtures) {
      await upsert_discovered_fixture(prisma, fixture, leagueId, season);
    }

    for (const fixture of fixtures) {
      try {
        const result = await ingest_match(prisma, fixture.id, {
          client,
          leagueId,
          season,
          parserVersion: options.parserVersion,
          schemaVersion: options.schemaVersion
        });

        if (result.skipped) matchesSkipped += 1;
        else if (result.fetched) matchesFetched += 1;

        await ingestionRepository.upsertCheckpoint({
          jobType: "BACKFILL_LEAGUE_SEASON",
          leagueId,
          season,
          lastProcessedMatchId: result.matchId,
          lastProcessedDate: new Date(),
          cursor: { match_id: fixture.id }
        });
      } catch (error) {
        matchesFailed += 1;
        console.warn(`[core_data] Backfill failed for match ${fixture.id}: ${error instanceof Error ? error.message : "unknown error"}`);
      }
    }

    await ingestionRepository.updateRun(run.id, {
      status: matchesFailed > 0 ? "COMPLETED_WITH_ERRORS" : "SUCCEEDED",
      finishedAt: new Date(),
      matchesDiscovered: fixtures.length,
      matchesFetched,
      matchesSkipped,
      matchesFailed
    });

    return {
      runId: run.id,
      matchesDiscovered: fixtures.length,
      matchesFetched,
      matchesSkipped,
      matchesFailed
    };
  } catch (error) {
    await ingestionRepository.updateRun(run.id, {
      status: "ERROR",
      finishedAt: new Date(),
      matchesFetched,
      matchesSkipped,
      matchesFailed,
      errorMessage: error instanceof Error ? error.message : "Unknown backfill error"
    });
    throw error;
  }
}

// @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
// Coordinates and the credited shooter can change after the live feed.
// Only the same unique provider event in both maps proves supersession.
export function supersededLiveShots(matchId: bigint, previous: unknown, current: unknown, stored: MatchShotData[], existing: MatchShotData[]) {
  const index = (payload: unknown, rows: ParsedMatchPayload["shots"]) => {
    const root = asRecord(payload);
    const shots = asRecord(asRecord(root.content).shotmap).shots;
    if (String(asRecord(root.general).matchId) !== String(matchId) ||
        !Array.isArray(shots) || !shots.length || shots.length !== rows.length) return null;
    const byId = new Map<string, string>();
    for (const [i, shot] of shots.entries()) {
      const { id, eventId } = asRecord(shot);
      const key = String(id ?? eventId ?? "");
      if (!/^[1-9]\d*$/.test(key) || byId.has(key) || rows[i].matchId !== matchId) return null;
      byId.set(key, rows[i].sourceFingerprint);
    }
    return byId;
  };
  const before = parse_shots(previous);
  const live = index(previous, before);
  const final = index(current, stored);
  if (!live || !final) return [];
  const retained = new Set(final.values());
  const paired = new Set([...live].flatMap(([key, hash]) => final.has(key) ? [hash] : []));
  // Postgres JSON and the original JS float can differ at the last digit.
  // Locate that observation only when the correspondence is one-to-one.
  const near = (a: number | null, b: number | null) => a != null && b != null && Math.abs(a - b) < 1e-10;
  const same = (a: MatchShotData, b: MatchShotData) =>
    a.matchId === b.matchId && a.playerId === b.playerId && a.teamId === b.teamId &&
    a.eventType === b.eventType && a.minute === b.minute && a.addedTime === b.addedTime &&
    near(a.x, b.x) && near(a.y, b.y);
  return existing.flatMap(row => {
    if (row.matchId !== matchId || retained.has(row.sourceFingerprint)) return [];
    if (paired.has(row.sourceFingerprint)) return [row.sourceFingerprint];
    const matches = before.filter(shot => same(row, shot));
    return matches.length === 1 && paired.has(matches[0].sourceFingerprint)
      && existing.filter(shot => same(row, shot)).length === 1 ? [row.sourceFingerprint] : [];
  });
}

async function persistParsedPayloadAndMaybeRaw(
  prisma: PrismaClient,
  parsed: ParsedMatchPayload,
  raw: {
    expected?: KnownFixture;
    matchId: bigint;
    payload: unknown;
    payloadHash: string;
    parserVersion: string;
    schemaVersion: string;
    isFinal: boolean;
    rawReceivedAt: Date | null;
  }
) {
  const operation = async (tx: PrismaIngestionClient) => {
    const expected = raw.expected;
    if (expected?.fromSubscription) {
      // Reserve the new UID inside the same transaction as the verified final.
      // An existing result wins the race. Never replace it with a new import.
      await tx.coreMatch.create({ data: { id: expected.id, source: FOTMOB_SOURCE } });
    } else if (expected) {
      // Lock the observed revision before replacing any fallback rows. A
      // concurrent Sports.ru publication changes updatedAt and wins this race.
      const locked = await tx.coreMatch.updateMany({
        where: { id: expected.id, updatedAt: expected.updatedAt, leagueId: expected.leagueId,
          season: expected.season, homeTeamId: expected.homeTeamId, awayTeamId: expected.awayTeamId,
          rawPayload: { is: expected.rawPayload },
          ...(expected.historicalGap ? { finished: true, cancelled: false, normalizedAt: null,
            playerStats: { none: {} }, homeScore: expected.homeScore, awayScore: expected.awayScore } : {}) },
        data: { updatedAt: new Date() }
      });
      if (locked.count !== 1) throw new Error("Match changed during reconciliation");
      if (expected.rawPayload?.source === SPORTS_RU_MATCH_SOURCE) {
        await tx.matchPlayerStat.deleteMany({
          where: { matchId: expected.id, playerId: { notIn: parsed.playerStats.map(p => p.playerId) } }
        });
      }
    }
    await upsertParsedPayload(tx, parsed);
    // @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats
    // Persist only per-player metrics before retiring a final match payload.
    const detail = extractPlayerDetail(parsed.match, parsed.playerStats, raw.payload);
    if (detail) {
      await tx.matchPlayerDetail.upsert({
        where: { matchId: detail.matchId },
        create: detail,
        update: { ...detail, fetchedAt: new Date() }
      });
    }
    if (expected && expected.leagueId && expected.season && expected.homeTeamId && expected.awayTeamId) {
      await enqueueCurrentXiTeamsSnapshotRefresh(tx, {
        leagueId: expected.leagueId, season: expected.season, teamIds: [expected.homeTeamId, expected.awayTeamId]
      });
    }
    const repository = new RawPayloadRepository(tx);
    if (raw.isFinal) {
      const prior = parsed.shots.length ? await repository.find(raw.matchId) : null;
      if (prior?.source === FOTMOB_SOURCE && prior.isFinal === false) {
        const existing = await tx.matchShot.findMany({ where: { matchId: raw.matchId } });
        const obsolete = supersededLiveShots(raw.matchId, canonicalMatchPayload(prior.payload), raw.payload, parsed.shots, existing);
        if (obsolete.length) await tx.matchShot.deleteMany({
          where: { matchId: raw.matchId, sourceFingerprint: { in: obsolete } }
        });
      }
      await repository.delete(raw.matchId);
    } else {
      await repository.upsert(raw);
    }

    if (raw.rawReceivedAt && parsed.playerStats.length > 0) {
      const normalizedAt = new Date(Math.max(Date.now(), raw.rawReceivedAt.getTime()));
      await new CoreMatchRepository(tx).recordPromotionTiming(raw.matchId, raw.rawReceivedAt, normalizedAt);
    }
  };

  if (typeof (prisma as { $transaction?: unknown }).$transaction === "function") {
    await prisma.$transaction(async (tx) => operation(tx), { timeout: 20_000 });
    return;
  }

  await operation(prisma);
}

async function upsertParsedPayload(prisma: PrismaIngestionClient, parsed: ParsedMatchPayload) {
  const matchRepository = new CoreMatchRepository(prisma);
  const teamRepository = new CoreTeamRepository(prisma);
  const playerRepository = new CorePlayerRepository(prisma);
  const statsRepository = new CoreStatsRepository(prisma);

  for (const league of parsed.leagues) {
    await matchRepository.upsertLeague(league);
  }
  await matchRepository.ensureLeaguePlaceholders(missingReferencedLeagueIds(parsed));
  await teamRepository.upsertMany(parsed.teams);
  await teamRepository.ensurePlaceholders(missingReferencedTeamIds(parsed));
  await playerRepository.upsertMany(parsed.players);
  await playerRepository.ensurePlaceholders(missingReferencedPlayerIds(parsed));
  await matchRepository.upsert(parsed.match);
  await upsertMatchDerivedSeasonLinks(prisma, parsed);
  await statsRepository.upsertTeamStats(parsed.teamStats);
  await statsRepository.upsertPlayerStats(parsed.playerStats);
  await new CoreEventRepository(prisma).replaceMatchEvents(parsed.match.id, parsed.events);
  await new CoreShotRepository(prisma).upsertShots(parsed.shots);
}

async function upsertMatchDerivedSeasonLinks(prisma: PrismaIngestionClient, parsed: ParsedMatchPayload) {
  const leagueId = parsed.match.leagueId;
  const season = parsed.match.season;
  if (!leagueId || !season) return;

  await prisma.leagueSeason.upsert({
    where: {
      leagueId_season: {
        leagueId,
        season
      }
    },
    update: {
      source: FOTMOB_SOURCE
    },
    create: {
      leagueId,
      season,
      source: FOTMOB_SOURCE,
      calendarType: null,
      isCurrent: false,
      providerSeason: season,
      name: null,
      country: null,
      metadata: { derived_from_match_payload: true }
    }
  });

  const now = new Date();
  const teamIds = uniqueBigints([
    parsed.match.homeTeamId,
    parsed.match.awayTeamId,
    ...parsed.teamStats.flatMap((row) => [row.teamId, row.opponentTeamId]),
    ...parsed.playerStats.flatMap((row) => [row.teamId, row.opponentTeamId])
  ].filter((teamId): teamId is bigint => teamId !== null && teamId !== undefined && teamId > 0n));

  for (const teamId of teamIds) {
    await prisma.leagueSeasonTeam.upsert({
      where: {
        leagueId_season_teamId: {
          leagueId,
          season,
          teamId
        }
      },
      update: {
        active: true,
        lastSeenAt: now
      },
      create: {
        leagueId,
        season,
        teamId,
        source: FOTMOB_SOURCE,
        active: true,
        firstSeenAt: now,
        lastSeenAt: now,
        metadata: { derived_from_match_payload: true }
      }
    });
  }

  const seenPlayerTeams = new Set<string>();
  for (const row of parsed.playerStats) {
    if (!row.teamId || row.teamId <= 0n || !row.playerId || row.playerId <= 0n) continue;
    const key = `${row.teamId}:${row.playerId}`;
    if (seenPlayerTeams.has(key)) continue;
    seenPlayerTeams.add(key);
    await prisma.teamPlayerSeason.upsert({
      where: {
        leagueId_season_teamId_playerId: {
          leagueId,
          season,
          teamId: row.teamId,
          playerId: row.playerId
        }
      },
      // Match payloads describe the club a player represented in that match,
      // not the player's current club. Only the FotMob season-roster sync may
      // activate a TeamPlayerSeason row.
      update: {
        lastSeenAt: now
      },
      create: {
        leagueId,
        season,
        teamId: row.teamId,
        playerId: row.playerId,
        source: FOTMOB_SOURCE,
        active: false,
        position: row.position,
        shirtNumber: row.shirtNumber,
        nationality: null,
        age: null,
        photoUrl: null,
        firstSeenAt: now,
        lastSeenAt: now
      }
    });
  }
}

function missingReferencedLeagueIds(parsed: ParsedMatchPayload) {
  const knownLeagueIds = new Set(parsed.leagues.map((league) => String(league.id)));
  return uniqueBigints([parsed.match.leagueId].filter((leagueId): leagueId is bigint => leagueId !== null && leagueId !== undefined && leagueId > 0n)).filter(
    (leagueId) => !knownLeagueIds.has(String(leagueId))
  );
}

function missingReferencedTeamIds(parsed: ParsedMatchPayload) {
  const knownTeamIds = new Set(parsed.teams.map((team) => String(team.id)));
  return referencedTeamIds(parsed).filter((teamId) => !knownTeamIds.has(String(teamId)));
}

function referencedTeamIds(parsed: ParsedMatchPayload) {
  return uniqueBigints([
    ...parsed.teams.map((team) => team.id),
    parsed.match.homeTeamId,
    parsed.match.awayTeamId,
    ...parsed.teamStats.flatMap((row) => [row.teamId, row.opponentTeamId]),
    ...parsed.playerStats.flatMap((row) => [row.teamId, row.opponentTeamId]),
    ...parsed.events.map((row) => row.teamId),
    ...parsed.shots.flatMap((row) => [row.teamId, row.opponentTeamId])
  ].filter((teamId): teamId is bigint => teamId !== null && teamId !== undefined && teamId > 0n));
}

function missingReferencedPlayerIds(parsed: ParsedMatchPayload) {
  const knownPlayerIds = new Set(parsed.players.map((player) => String(player.id)));
  return referencedPlayerIds(parsed).filter((playerId) => !knownPlayerIds.has(String(playerId)));
}

function referencedPlayerIds(parsed: ParsedMatchPayload) {
  return uniqueBigints([
    ...parsed.players.map((player) => player.id),
    ...parsed.playerStats.map((row) => row.playerId),
    ...parsed.events.flatMap((row) => [row.playerId, row.relatedPlayerId]),
    ...parsed.shots.map((row) => row.playerId)
  ].filter((playerId): playerId is bigint => playerId !== null && playerId !== undefined && playerId > 0n));
}

export async function upsert_discovered_fixture(
  prisma: PrismaClient,
  fixture: { id: string; leagueId: string; homeTeamId: string; awayTeamId: string; kickoffAt: string; status: string; homeScore?: number; awayScore?: number },
  leagueId: bigint,
  season: string
) {
  assertCupSeasonDate(Number(leagueId), season, fixture.kickoffAt);
  await new CoreMatchRepository(prisma).upsertLeague(scopeLeagueData(leagueId));
  const teamRepository = new CoreTeamRepository(prisma);
  await teamRepository.ensurePlaceholders([
    sourceIdToBigInt(fixture.homeTeamId, "team"),
    sourceIdToBigInt(fixture.awayTeamId, "team")
  ]);

  const match = parse_match_metadata(fixture);
  await new CoreMatchRepository(prisma).upsert({
    ...match,
    leagueId,
    season,
    status: fixture.status,
    finished: fixture.status === "FINISHED",
    started: fixture.status === "FINISHED" || fixture.status === "LIVE",
    homeScore: fixture.homeScore ?? null,
    awayScore: fixture.awayScore ?? null
  });
}

function canonicalSourceLeagueId(value: bigint | string | number | null | undefined, leagues: ParsedMatchPayload["leagues"]) {
  const sourceLeagueId = sourceIdToBigInt(value, "league");
  if (!sourceLeagueId) return null;

  const sourceLeague = leagues.find((league) => league.id === sourceLeagueId);
  const canonicalLeagueId = canonicalLeagueIdForIdentity({
    id: sourceLeagueId,
    name: sourceLeague?.name,
    country: sourceLeague?.country
  });

  return sourceIdToBigInt(canonicalLeagueId, "league");
}

function scopedLeagues(leagues: ParsedMatchPayload["leagues"], leagueId: bigint | null) {
  if (!leagueId) return leagues;
  return [leagues.find((league) => league.id === leagueId) ?? scopeLeagueData(leagueId)];
}

function scopeLeagueData(leagueId: bigint) {
  const config = configForLeague(Number(leagueId));
  const targetLeague = targetLeagueForCanonicalId(leagueId);
  return {
    id: leagueId,
    name: targetLeague?.name ?? config?.name ?? `FotMob league ${String(leagueId)}`,
    country: targetLeague?.country ?? null,
    rawRef: String(leagueId)
  };
}

async function invalidate_shotmap_cache_for_match(prisma: PrismaClient, matchId: bigint) {
  const cacheRows = await prisma.shotmapComparisonsCache.findMany({
    select: {
      cacheKey: true,
      sourceMatchIds: true
    }
  });
  const matchIdStrings = new Set([String(matchId), matchId.toString()]);
  const staleKeys = cacheRows
    .filter((row) => jsonArray(row.sourceMatchIds).some((value) => matchIdStrings.has(String(value))))
    .map((row) => row.cacheKey);

  if (staleKeys.length > 0) {
    await prisma.shotmapComparisonsCache.deleteMany({
      where: {
        cacheKey: { in: staleKeys }
      }
    });
  }
}

async function hasNormalizedDetailedMatchPayload(prisma: PrismaClient, matchId: bigint) {
  const client = prisma as PrismaClient & {
    matchTeamStat?: { count?: (input: unknown) => Promise<number> };
    matchPlayerStat?: { count?: (input: unknown) => Promise<number> };
    matchShot?: { count?: (input: unknown) => Promise<number> };
  };
  if (
    typeof client.matchTeamStat?.count !== "function" ||
    typeof client.matchPlayerStat?.count !== "function" ||
    typeof client.matchShot?.count !== "function"
  ) {
    return false;
  }

  const [teamStatsCount, playerStatsCount, shotsCount] = await Promise.all([
    client.matchTeamStat.count({ where: { matchId } }),
    client.matchPlayerStat.count({ where: { matchId } }),
    client.matchShot.count({ where: { matchId } })
  ]);

  return teamStatsCount > 0 || playerStatsCount > 0 || shotsCount > 0;
}

function canonicalMatchPayload(payload: unknown) {
  const record = asRecord(payload);
  const raw = asRecord(record.raw);
  return Object.keys(raw).length > 0 ? raw : payload;
}

function hasDetailedMatchPayload(payload: unknown) {
  const content = asRecord(asRecord(payload).content);
  return ["playerStats", "shotmap", "lineup", "stats", "matchFacts"].some((key) => content[key] !== undefined);
}

function jsonArray(value: unknown) {
  return Array.isArray(value) ? value : [];
}

function uniqueBigints(values: bigint[]) {
  const seen = new Set<string>();
  const result: bigint[] = [];
  for (const value of values) {
    const key = String(value);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}
