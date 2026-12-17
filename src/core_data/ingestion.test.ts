import assert from "node:assert/strict";
import test from "node:test";
import type { Prisma, PrismaClient } from "@prisma/client";

import { FotMobFixtureDetailsUnavailableError, type FotMobClient } from "./fotmob_client";
import { run_next_ingestion_job } from "./ingestion-jobs";
import { discover_matches_for_scope, fixtureRequiresDetailedPayload, ingest_match, ingest_scope } from "./ingestion";
import { createIngestionScope } from "./ingestion-scope";
import { parse_players } from "./parsers";
import { CorePlayerRepository, CoreStatsRepository } from "./repositories";
import { ScopeTooBroadError } from "./scope-validation";

test("scope discovery uses league-season fixtures only and does not load team history", async () => {
  const calls: string[] = [];
  const client: FotMobClient = {
    async getLeague() {
      throw new Error("not used");
    },
    async getTeams() {
      calls.push("getTeams");
      throw new Error("team history discovery is forbidden");
    },
    async getFixtures(leagueId, season) {
      calls.push(`getFixtures:${leagueId}:${season}`);
      return [
        {
          id: "1",
          leagueId,
          homeTeamId: "10",
          awayTeamId: "20",
          kickoffAt: "2023-08-01T12:00:00.000Z",
          status: "FINISHED",
          homeScore: 1,
          awayScore: 0
        }
      ];
    },
    async getFixtureDetails() {
      throw new Error("detail fetching should happen after discovery validation");
    },
    async getPlayer() {
      throw new Error("not used");
    }
  };

  const matches = await discover_matches_for_scope(client, createIngestionScope({ league_id: 47, season: "2023/2024", max_matches: 700 }));

  assert.equal(matches.length, 1);
  assert.deepEqual(calls, ["getFixtures:47:2023/2024"]);
});

test("scope validation blocks before matchDetails fetching", async () => {
  let detailsFetched = false;
  const client: FotMobClient = {
    async getLeague() {
      throw new Error("not used");
    },
    async getTeams() {
      throw new Error("not used");
    },
    async getFixtures(leagueId) {
      return Array.from({ length: 701 }, (_, index) => ({
        id: String(index + 1),
        leagueId,
        homeTeamId: "10",
        awayTeamId: "20",
        kickoffAt: "2023-08-01T12:00:00.000Z",
        status: "FINISHED" as const,
        homeScore: 1,
        awayScore: 0
      }));
    },
    async getFixtureDetails() {
      detailsFetched = true;
      throw new Error("should not fetch details");
    },
    async getPlayer() {
      throw new Error("not used");
    }
  };

  await assert.rejects(
    discover_matches_for_scope(client, createIngestionScope({ league_id: 47, season: "2023/2024", max_matches: 700 })),
    ScopeTooBroadError
  );
  assert.equal(detailsFetched, false);
});

test("upcoming fixtures are persisted without requesting unavailable match details", () => {
  assert.equal(fixtureRequiresDetailedPayload({ status: "SCHEDULED" }), false);
  assert.equal(fixtureRequiresDetailedPayload({ status: "LIVE" }), true);
  assert.equal(fixtureRequiresDetailedPayload({ status: "FINISHED" }), true);
});

test("scheduled fixture-only ingestion persists the match and never requests details", async () => {
  const matchUpserts: unknown[] = [];
  let detailsRequested = false;
  const prisma = {
    coreLeague: {
      async upsert() { return {}; },
      async createMany() { return { count: 0 }; }
    },
    coreTeam: {
      async createMany() { return { count: 2 }; }
    },
    coreMatch: {
      async upsert(input: unknown) {
        matchUpserts.push(input);
        return {};
      }
    }
  } as unknown as PrismaClient;
  const client: FotMobClient = {
    async getLeague() { throw new Error("not used"); },
    async getTeams() { throw new Error("not used"); },
    async getFixtures(leagueId) {
      return [{
        id: "5795363",
        leagueId,
        homeTeamId: "9825",
        awayTeamId: "118795",
        kickoffAt: "2026-08-21T19:00:00.000Z",
        status: "SCHEDULED"
      }];
    },
    async getFixtureDetails() {
      detailsRequested = true;
      throw new Error("scheduled fixtures must not request details");
    },
    async getPlayer() { throw new Error("not used"); }
  };

  const result = await ingest_scope(
    prisma,
    createIngestionScope({ league_id: 47, season: "2026/2027", include_upcoming: true }),
    { client }
  );

  assert.equal(detailsRequested, false);
  assert.equal(matchUpserts.length, 1);
  assert.equal(result.matchesDiscovered, 1);
  assert.equal(result.fixtureOnly, 1);
  assert.equal(result.fetched, 0);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 0);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
test("finished fixture metadata is re-applied after detailed ingestion", async () => {
  const operations: string[] = [];
  const matchUpserts: Array<{
    update?: {
      round?: string | null;
      status?: string | null;
      homeScore?: number | null;
      awayScore?: number | null;
    };
  }> = [];
  let detailsRequested = false;
  const prisma = {
    coreLeague: {
      async upsert() { return {}; },
      async createMany() { return { count: 0 }; }
    },
    coreTeam: {
      async createMany() { return { count: 2 }; }
    },
    coreMatch: {
      async findUnique() {
        operations.push("detail-check");
        return {
          id: 5847120n,
          finished: true,
          rawReceivedAt: new Date("2026-07-26T20:00:00.000Z"),
          normalizedAt: new Date("2026-07-26T20:00:01.000Z")
        };
      },
      async upsert(input: {
        update?: {
          round?: string | null;
          status?: string | null;
          homeScore?: number | null;
          awayScore?: number | null;
        };
      }) {
        operations.push("fixture-upsert");
        matchUpserts.push(input);
        return {};
      }
    },
    rawMatchPayload: {
      async findUnique() {
        return { payloadHash: "existing", source: "fotmob", isFinal: true };
      }
    },
    matchTeamStat: {
      async count() { return 2; }
    },
    matchPlayerStat: {
      async count() { return 44; }
    },
    matchShot: {
      async count() { return 12; }
    }
  } as unknown as PrismaClient;
  const client: FotMobClient = {
    async getLeague() { throw new Error("not used"); },
    async getTeams() { throw new Error("not used"); },
    async getFixtures(leagueId) {
      return [{
        id: "5847120",
        leagueId,
        homeTeamId: "9766",
        awayTeamId: "10012",
        kickoffAt: "2026-07-26T17:00:00.000Z",
        status: "FINISHED",
        round: "1",
        homeScore: 2,
        awayScore: 1
      }];
    },
    async getFixtureDetails() {
      detailsRequested = true;
      throw new Error("an already normalized match should be skipped");
    },
    async getPlayer() { throw new Error("not used"); }
  };

  const result = await ingest_scope(
    prisma,
    createIngestionScope({ league_id: 63, season: "2026/2027", include_upcoming: true }),
    { client }
  );

  assert.equal(detailsRequested, false);
  assert.deepEqual(operations, ["fixture-upsert", "detail-check", "fixture-upsert"]);
  assert.equal(matchUpserts.length, 2);
  assert.equal(matchUpserts[1]?.update?.round, "1");
  assert.equal(matchUpserts[1]?.update?.status, "FINISHED");
  assert.equal(matchUpserts[1]?.update?.homeScore, 2);
  assert.equal(matchUpserts[1]?.update?.awayScore, 1);
  assert.equal(result.fetched, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.failed, 0);
});

test("unavailable FotMob matchDetails are skipped instead of failed", async () => {
  const prisma = {
    coreMatch: {
      async findUnique() {
        return null;
      }
    },
    rawMatchPayload: {
      async findUnique() {
        return null;
      }
    }
  } as unknown as PrismaClient;
  const client: FotMobClient = {
    async getLeague() {
      throw new Error("not used");
    },
    async getTeams() {
      throw new Error("not used");
    },
    async getFixtures() {
      throw new Error("not used");
    },
    async getFixtureDetails(fixtureId) {
      throw new FotMobFixtureDetailsUnavailableError(fixtureId, "empty payload");
    },
    async getPlayer() {
      throw new Error("not used");
    }
  };

  const result = await ingest_match(prisma, "1000008820", { client });

  assert.equal(result.matchId, 1000008820n);
  assert.equal(result.fetched, false);
  assert.equal(result.skipped, true);
});

test("required detailed FotMob matchDetails fail instead of creating partial data", async () => {
  const prisma = {
    coreMatch: {
      async findUnique() {
        return null;
      }
    },
    rawMatchPayload: {
      async findUnique() {
        return null;
      }
    }
  } as unknown as PrismaClient;
  const client: FotMobClient = {
    async getLeague() {
      throw new Error("not used");
    },
    async getTeams() {
      throw new Error("not used");
    },
    async getFixtures() {
      throw new Error("not used");
    },
    async getFixtureDetails(fixtureId) {
      throw new FotMobFixtureDetailsUnavailableError(fixtureId, "match page payload id mismatch: 4813704");
    },
    async getPlayer() {
      throw new Error("not used");
    }
  };

  await assert.rejects(
    ingest_match(prisma, "4813417", { client, requireDetailedPayload: true }),
    /requires detailed match payloads/
  );
});

test("canonical FotMob matchDetails keep the requested scope league and season", async () => {
  const rawUpserts: unknown[] = [];
  const rawDeletes: unknown[] = [];
  const matchUpserts: unknown[] = [];
  const prisma = {
    coreLeague: {
      async createMany() {
        return {};
      },
      async upsert() {
        return {};
      }
    },
    coreTeam: {
      async upsert() {
        return {};
      },
      async createMany() {
        return {};
      }
    },
    corePlayer: {
      async createMany() {
        return {};
      },
      async upsert() {
        return {};
      }
    },
    coreMatch: {
      async findUnique() {
        return null;
      },
      async upsert(input: unknown) {
        matchUpserts.push(input);
        return {};
      }
    },
    leagueSeason: {
      async upsert() {
        return {};
      }
    },
    leagueSeasonTeam: {
      async upsert() {
        return {};
      }
    },
    teamPlayerSeason: {
      async upsert() {
        return {};
      }
    },
    matchTeamStat: {
      async upsert() {
        return {};
      }
    },
    matchPlayerStat: {
      async upsert() {
        return {};
      }
    },
    matchEvent: {
      async deleteMany() {
        return {};
      }
    },
    matchShot: {
      async upsert() {
        return {};
      }
    },
    rawMatchPayload: {
      async findUnique() {
        return null;
      },
      async upsert(input: unknown) {
        rawUpserts.push(input);
        return {};
      },
      async deleteMany(input: unknown) {
        rawDeletes.push(input);
        return { count: 0 };
      }
    },
    shotmapComparisonsCache: {
      async findMany() {
        return [];
      }
    }
  } as unknown as PrismaClient;
  const client: FotMobClient = {
    async getLeague() {
      throw new Error("not used");
    },
    async getTeams() {
      throw new Error("not used");
    },
    async getFixtures() {
      throw new Error("not used");
    },
    async getFixtureDetails() {
      return {
        id: "4813595",
        leagueId: "9999",
        homeTeamId: "8678",
        awayTeamId: "8650",
        kickoffAt: "2026-01-01T18:00:00.000Z",
        status: "FINISHED",
        homeScore: 0,
        awayScore: 2,
        playerStats: [],
        raw: {
          id: 4813595,
          leagueId: 9999,
          season: "2024/2025",
          home: { id: 8678, name: "AFC Bournemouth", score: 0 },
          away: { id: 8650, name: "Liverpool", score: 2 },
          status: { finished: true, started: true, utcTime: "2026-01-01T18:00:00.000Z" },
          content: { matchFacts: {} }
        }
      };
    },
    async getPlayer() {
      throw new Error("not used");
    }
  };

  const result = await ingest_match(prisma, "4813374", { client, leagueId: 47, season: "2025/2026" });

  assert.equal(result.matchId, 4813595n);
  assert.equal(rawUpserts.length, 0);
  assert.equal((rawDeletes[0] as { where?: { matchId?: bigint } }).where?.matchId, 4813595n);
  assert.equal((matchUpserts[0] as { where?: { id?: bigint } }).where?.id, 4813595n);
  assert.equal((matchUpserts[0] as { update?: { leagueId?: bigint } }).update?.leagueId, 47n);
  assert.equal((matchUpserts[0] as { update?: { season?: string } }).update?.season, "2025/2026");
});

// Browser-mode worker segregation was removed alongside the browser
// FotMob provider (b/c the unsigned playbyplay endpoint handles every
// backfill type now). Worker-routing tests that asserted the old
// gate were dropped in the same change.

test("shallow FotMob payloads are not marked final raw payloads", async () => {
  const calls: unknown[] = [];
  const prisma = {
    coreLeague: {
      async createMany() {
        return {};
      },
      async upsert() {
        return {};
      }
    },
    coreTeam: {
      async upsert() {
        return {};
      },
      async createMany() {
        return {};
      }
    },
    corePlayer: {
      async createMany() {
        return {};
      },
      async upsert() {
        return {};
      }
    },
    coreMatch: {
      async upsert() {
        return {};
      }
    },
    matchTeamStat: {
      async upsert() {
        return {};
      }
    },
    matchPlayerStat: {
      async upsert() {
        return {};
      }
    },
    matchEvent: {
      async deleteMany() {
        return {};
      }
    },
    matchShot: {
      async upsert() {
        return {};
      }
    },
    rawMatchPayload: {
      async upsert(input: unknown) {
        calls.push(input);
        return {};
      }
    },
    shotmapComparisonsCache: {
      async findMany() {
        return [];
      }
    }
  } as unknown as PrismaClient;

  const { persist_match_payload } = await import("./ingestion");
  await persist_match_payload(
    prisma,
    {
      id: 1001,
      leagueId: 47,
      home: { id: 10, name: "Home FC", score: 1 },
      away: { id: 20, name: "Away FC", score: 0 },
      status: { finished: true, started: true, utcTime: "2026-05-01T18:00:00.000Z" }
    },
    { matchId: 1001n, fetched: true }
  );

  const rawUpsert = calls[0] as { update?: { isFinal?: boolean }; create?: { isFinal?: boolean } };
  assert.equal(rawUpsert.update?.isFinal, false);
  assert.equal(rawUpsert.create?.isFinal, false);
});

test("match payload persistence creates placeholder teams for player stat team references", async () => {
  const placeholderCalls: unknown[] = [];
  const playerStatCalls: unknown[] = [];
  const teamPlayerSeasonCalls: unknown[] = [];
  const promotionTimingCalls: unknown[] = [];
  const prisma = {
    coreLeague: {
      async createMany() {
        return {};
      },
      async upsert() {
        return {};
      }
    },
    coreTeam: {
      async upsert() {
        return {};
      },
      async createMany(input: unknown) {
        placeholderCalls.push(input);
        return {};
      }
    },
    corePlayer: {
      async createMany() {
        return {};
      },
      async upsert() {
        return {};
      }
    },
    coreMatch: {
      async upsert() {
        return {};
      },
      async update(input: unknown) {
        promotionTimingCalls.push(input);
        return {};
      }
    },
    leagueSeason: {
      async upsert() {
        return {};
      }
    },
    leagueSeasonTeam: {
      async upsert() {
        return {};
      }
    },
    teamPlayerSeason: {
      async upsert(input: unknown) {
        teamPlayerSeasonCalls.push(input);
        return {};
      }
    },
    matchTeamStat: {
      async upsert() {
        return {};
      }
    },
    matchPlayerStat: {
      async upsert(input: unknown) {
        playerStatCalls.push(input);
        return {};
      }
    },
    matchEvent: {
      async deleteMany() {
        return {};
      }
    },
    matchShot: {
      async upsert() {
        return {};
      }
    },
    rawMatchPayload: {
      async findUnique() {
        return null;
      },
      async upsert() {
        return {};
      }
    },
    shotmapComparisonsCache: {
      async findMany() {
        return [];
      }
    }
  } as unknown as PrismaClient;

  const { persist_match_payload } = await import("./ingestion");
  await persist_match_payload(
    prisma,
    {
      id: 1002,
      leagueId: 47,
      season: "2026/2027",
      home: { id: 10, name: "Home FC", score: 1 },
      away: { id: 20, name: "Away FC", score: 0 },
      status: { finished: true, started: true, utcTime: "2026-05-01T18:00:00.000Z" },
      playerStats: [{ id: 999, name: "Loose Team Player", teamId: 30, stats: { minutes: 90 } }]
    },
    { matchId: 1002n, fetched: true, rawReceivedAt: new Date("2026-05-01T18:00:01.000Z") }
  );

  const createMany = placeholderCalls[0] as { data?: Array<{ id: bigint; name: string }> };
  assert.ok(createMany.data?.some((team) => team.id === 30n && team.name === "FotMob team 30"));
  assert.equal(playerStatCalls.length, 1);
  const promotionTiming = promotionTimingCalls[0] as {
    where?: { id?: bigint };
    data?: { rawReceivedAt?: Date; normalizedAt?: Date };
  };
  assert.equal(promotionTiming.where?.id, 1002n);
  assert.equal(promotionTiming.data?.rawReceivedAt?.toISOString(), "2026-05-01T18:00:01.000Z");
  assert.ok((promotionTiming.data?.normalizedAt?.getTime() ?? 0) >= new Date("2026-05-01T18:00:01.000Z").getTime());
  const seasonLink = teamPlayerSeasonCalls[0] as {
    update?: { active?: boolean; lastSeenAt?: Date };
    create?: { active?: boolean; teamId?: bigint; playerId?: bigint };
  };
  assert.equal(seasonLink.update?.active, undefined);
  assert.equal(seasonLink.update?.lastSeenAt instanceof Date, true);
  assert.equal(seasonLink.create?.active, false);
  assert.equal(seasonLink.create?.teamId, 30n);
  assert.equal(seasonLink.create?.playerId, 999n);
});

test("match payload persistence repairs player stat team links from shot ownership", async () => {
  const playerStatCalls: unknown[] = [];
  const prisma = {
    coreLeague: {
      async createMany() {
        return {};
      },
      async upsert() {
        return {};
      }
    },
    coreTeam: {
      async upsert() {
        return {};
      },
      async createMany() {
        return {};
      }
    },
    corePlayer: {
      async createMany() {
        return {};
      },
      async upsert() {
        return {};
      }
    },
    coreMatch: {
      async upsert() {
        return {};
      }
    },
    matchTeamStat: {
      async upsert() {
        return {};
      }
    },
    matchPlayerStat: {
      async upsert(input: unknown) {
        playerStatCalls.push(input);
        return {};
      }
    },
    matchEvent: {
      async deleteMany() {
        return {};
      }
    },
    matchShot: {
      async upsert() {
        return {};
      }
    },
    rawMatchPayload: {
      async findUnique() {
        return null;
      },
      async upsert() {
        return {};
      }
    },
    shotmapComparisonsCache: {
      async findMany() {
        return [];
      }
    }
  } as unknown as PrismaClient;

  const { persist_match_payload } = await import("./ingestion");
  const result = await persist_match_payload(
    prisma,
    {
      id: 1003,
      leagueId: 47,
      home: { id: 10, name: "Home FC", score: 1 },
      away: { id: 20, name: "Away FC", score: 0 },
      status: { finished: true, started: true, utcTime: "2026-05-01T18:00:00.000Z" },
      playerStats: [{ id: 777, name: "Shot Linked Player", stats: { minutes: 90 } }],
      content: {
        shotmap: {
          shots: [{ matchId: 1003, teamId: 10, playerId: 777, playerName: "Shot Linked Player", x: 90, y: 50 }]
        }
      }
    },
    { matchId: 1003n, fetched: true }
  );

  const call = playerStatCalls[0] as { create?: { teamId?: bigint | null; opponentTeamId?: bigint | null } };
  assert.equal(call.create?.teamId, 10n);
  assert.equal(call.create?.opponentTeamId, 20n);
  assert.equal(result.dataQuality.repaired.playerStatsTeamIds, 1);
  assert.equal(result.dataQuality.dropped.playerStats, 0);
});

test("player placeholder creation ignores invalid ids and deduplicates references", async () => {
  const calls: unknown[] = [];
  const prisma = {
    corePlayer: {
      async createMany(input: unknown) {
        calls.push(input);
        return {};
      }
    }
  } as unknown as PrismaClient;

  await new CorePlayerRepository(prisma).ensurePlaceholders([7001n, 0n, null, undefined, 7001n, 7002n]);

  const createMany = calls[0] as { data?: Array<{ id: bigint; name: string }> };
  assert.deepEqual(createMany.data?.map((player) => player.id), [7001n, 7002n]);
  assert.ok(createMany.data?.every((player) => player.name.startsWith("FotMob player ")));
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#player-identity */
test("an ID-only match observation preserves an existing player name", async () => {
  const writes: Prisma.CorePlayerUpsertArgs[] = [];
  const prisma = {
    corePlayer: {
      async upsert(input: Prisma.CorePlayerUpsertArgs) {
        writes.push(input);
        return {};
      }
    }
  } as unknown as PrismaClient;
  const repository = new CorePlayerRepository(prisma);
  const [player] = parse_players({ playerStats: [{ playerId: "1201406", minutes: 72 }] });
  assert.ok(player);
  assert.equal(player.name, "FotMob player 1201406");

  await repository.upsert(player);
  assert.equal(writes[0].create.name, player.name);
  assert.equal(writes[0].update.name, undefined);

  await repository.upsert({ ...player, name: "Pablo Solari" });
  assert.equal(writes[1].update.name, "Pablo Solari");

  const parsed = parse_players({ playerStats: [
    { playerId: "1201406", name: "Pablo Solari" },
    { playerId: "1201406", name: "FotMob player 1201406" }
  ] });
  assert.deepEqual(parsed.map((row) => row.name), ["Pablo Solari"]);
});

test("stats repositories skip invalid required ids and null invalid optional relation ids", async () => {
  const teamStatCalls: unknown[] = [];
  const playerStatCalls: unknown[] = [];
  const prisma = {
    coreTeam: {
      async createMany() {
        return {};
      }
    },
    corePlayer: {
      async createMany() {
        return {};
      }
    },
    matchTeamStat: {
      async upsert(input: unknown) {
        teamStatCalls.push(input);
        return {};
      }
    },
    matchPlayerStat: {
      async upsert(input: unknown) {
        playerStatCalls.push(input);
        return {};
      }
    }
  } as unknown as PrismaClient;
  const repository = new CoreStatsRepository(prisma);

  await repository.upsertTeamStats([
    { matchId: 1n, teamId: 0n, opponentTeamId: 10n },
    { matchId: 1n, teamId: 20n, opponentTeamId: 0n }
  ] as never);
  await repository.upsertPlayerStats([
    { matchId: 1n, playerId: 0n, teamId: 20n, opponentTeamId: 30n },
    { matchId: 1n, playerId: 7001n, teamId: 0n, opponentTeamId: 0n }
  ] as never);

  assert.equal(teamStatCalls.length, 1);
  assert.equal((teamStatCalls[0] as { create?: { opponentTeamId?: bigint | null } }).create?.opponentTeamId, null);
  assert.equal(playerStatCalls.length, 1);
  assert.equal((playerStatCalls[0] as { create?: { teamId?: bigint | null; opponentTeamId?: bigint | null } }).create?.teamId, null);
  assert.equal((playerStatCalls[0] as { create?: { teamId?: bigint | null; opponentTeamId?: bigint | null } }).create?.opponentTeamId, null);
});
