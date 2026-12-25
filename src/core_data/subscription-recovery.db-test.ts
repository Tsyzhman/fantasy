/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import assert from "node:assert/strict";
import test from "node:test";
import { randomInt } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { FotMobClient } from "@/providers/fotmob/client";
import { createIngestionScope } from "./ingestion-scope";
import { persist_match_payload } from "./ingestion";
import { historicalProtocolGaps } from "./fixture-recovery";
import { publishedFixture } from "./subscription-recovery";
import { run_ingestion_job_by_id } from "./ingestion-jobs";

test("a failed league list can recover only separately verified subscription IDs and does not attest full coverage",
  { skip: !process.env.DATABASE_URL }, async () => {
    const rolledBack = new Error("test rollback");
    await assert.rejects(prisma.$transaction(async tx => {
      const leagueId = 47n;
      const season = "2098/2099";
      const start = BigInt(randomInt(10000000, 99999999));
      const [home, away, known, added, conflict, played] = [1n, 2n, 3n, 4n, 5n, 6n].map(n => n + start);
      await tx.coreLeague.upsert({ where: { id: leagueId }, create: { id: leagueId, name: "England" }, update: {} });
      await tx.leagueSeason.create({ data: { leagueId, season, isCurrent: true } });
      await tx.coreTeam.createMany({ data: [{ id: home, name: "Home" }, { id: away, name: "Away" }] });
      const kickoff = (d: number) => new Date(Date.UTC(2098, 8, d, 19));
      await tx.coreMatch.create({ data: {
        leagueId, season, id: known, homeTeamId: home, awayTeamId: away, utcTime: kickoff(1), status: "SCHEDULED"
      } });
      const fail = async () => { throw new Error("Unavailable league list"); };
      const games = [known, added, conflict, played].map((id, i) => ({
        id, kickoff: kickoff(i + 2), year: 2098, home: "Home", away: "Away"
      }));
      const client: FotMobClient = {
        getFixtures: fail, getTeams: fail, getLeague: fail, getFixtureDetails: fail, getPlayer: fail,
        getPublishedCalendar: async () => games,
        async getKnownMatchPage(id) {
          const game = games.find(g => String(g.id) === id)!;
          const finished = game.id === played;
          return {
            general: { matchId: id, parentLeagueId: 47, leagueId: 47, season,
              homeTeam: { id: Number(home), name: "Home" }, awayTeam: { id: Number(away), name: "Away" } },
            header: {
              teams: [{ id: Number(home), name: game.id === conflict ? "Other" : "Home", score: 1 },
                { id: Number(away), name: "Away", score: 0 }],
              status: { started: finished, finished, utcTime: game.kickoff.toISOString() }
            }
          };
        }
      };
      const job = await tx.ingestionJob.create({ data: {
        jobType: "incremental_update", totalScopes: 1, metadata: { target_league_ids: [47] }
      } });
      await run_ingestion_job_by_id(tx as PrismaClient, job.id, { client });
      const saved = await tx.ingestionJob.findUniqueOrThrow({ where: { id: job.id } });
      const result = JSON.parse(JSON.stringify(saved.metadata)).completed_scopes[0];
      assert.equal(result.error_stage, "discovering_fixtures");
      assert.equal(result.fixtures_discovered, 0);
      assert.equal(result.calendar_subscription.total, 4);
      assert.deepEqual(result.calendar_subscription.corrected, [String(known)]);
      assert.deepEqual(result.calendar_subscription.added, [String(added)]);
      assert.equal(await tx.coreMatch.count({ where: { id: played } }), 0);
      assert.equal(await tx.coreMatch.count({ where: { id: conflict } }), 0);
      const rows = await tx.coreMatch.findMany({ where: { id: { in: [known, added] } }, orderBy: { id: "asc" } });
      assert.deepEqual(rows.map(m => m.utcTime), [kickoff(2), kickoff(3)]);
      assert.ok(rows.every(m => !m.finished && m.homeTeamId === home && m.awayTeamId === away));
      throw rolledBack;
    }, { timeout: 15_000 }), (error: unknown) => error === rolledBack);
  });

test("a new final needs a matching header, writes once and cannot overwrite a newer revision",
  { skip: !process.env.DATABASE_URL }, async () => {
    const rolledBack = new Error("test rollback");
    await assert.rejects(prisma.$transaction(async tx => {
      const leagueId = 47n;
      const season = "2024/2025";
      const start = BigInt(randomInt(10000000, 99999999));
      const [home, away, id] = [1n, 2n, 3n].map(n => n + start);
      await tx.coreLeague.upsert({ where: { id: leagueId }, create: { id: leagueId, name: "England" }, update: {} });
      await tx.leagueSeason.upsert({ where: { leagueId_season: { leagueId, season } }, create: { leagueId, season }, update: {} });
      await tx.coreTeam.createMany({ data: [{ id: home, name: "Home" }, { id: away, name: "Away" }] });
      const kickoff = new Date("2024-12-15T17:00:00Z");
      const game = { id, kickoff, year: 2024, home: "Home", away: "Away" };
      const scope = createIngestionScope({ league_id: 47, season });
      const page = {
        general: { matchId: String(id), leagueId: 47, parentLeagueId: 47, season,
          homeTeam: { id: Number(home), name: "Home" }, awayTeam: { id: Number(away), name: "Away" } },
        header: {
          teams: [{ id: Number(home), name: "Home", score: 2 }, { id: Number(away), name: "Away", score: 0 }],
          status: { started: true, finished: true, utcTime: kickoff.toISOString() }
        }
      };
      const expected = await publishedFixture(tx, scope, game, page);
      const result = await persist_match_payload(tx as PrismaClient, page, { expectedFixture: expected, leagueId, season });
      assert.equal(result.playerStatsParsed, 0);
      const saved = await tx.coreMatch.findUniqueOrThrow({ where: { id } });
      assert.deepEqual([saved.finished, saved.homeScore, saved.awayScore, saved.homeTeamId, saved.awayTeamId],
        [true, 2, 0, home, away]);
      await assert.rejects(publishedFixture(tx, scope, game, page), /Existing match/);
      assert.equal(await tx.matchPlayerStat.count({ where: { matchId: id } }), 0);
      throw rolledBack;
    }, { timeout: 15_000 }), (error: unknown) => error === rolledBack);
  });

test("old missing finals share a ten-match limit and a cooldown, empty sheets cannot overwrite a result",
  { skip: !process.env.DATABASE_URL }, async () => {
    const rollback = new Error("test rollback");
    await assert.rejects(prisma.$transaction(async tx => {
      const leagueId = 47n;
      const season = "2098/2099";
      const start = BigInt(randomInt(10000000, 99999999));
      const [home, away] = [start - 2n, start - 1n];
      const ids = Array.from({ length: 14 }, (_, i) => start + BigInt(i));
      const kickoff = new Date(Date.now() - 30 * 86_400_000);
      const scope = createIngestionScope({ league_id: 47, season, require_detailed_payloads: true });
      const read = (now = new Date()) => historicalProtocolGaps(tx as PrismaClient, [scope], now);
      await tx.coreLeague.upsert({ where: { id: leagueId }, create: { id: leagueId, name: "England" }, update: {} });
      await tx.leagueSeason.create({ data: { leagueId, season, isCurrent: true } });
      await tx.coreTeam.createMany({ data: [{ id: home, name: "Home" }, { id: away, name: "Away" }] });
      await tx.coreMatch.createMany({ data: ids.map(id => ({
        leagueId, season, id, homeTeamId: home, awayTeamId: away, utcTime: kickoff, updatedAt: kickoff,
        started: true, finished: true, homeScore: 1, awayScore: 0, status: "FINISHED"
      })) });
      assert.deepEqual(await read(), []);
      const contest = await tx.fantasyContest.create({ data: { leagueId, season, name: "Recovered" } });
      await tx.fantasyPlayerPoolSnapshot.create({ data: {
        leagueId, season, contestId: contest.id, variant: "BASE", revision: "a", historySettingsKey: "a",
        metadata: {}, calculatedAt: new Date()
      } });
      await tx.ingestionJob.create({ data: { jobType: "incremental_update", finishedAt: new Date(),
        metadata: { completed_scopes: [{ known_fixture_recovery: {
          verified: [String(ids[0])], failed: [{ id: String(ids[1]) }], unresolved: [String(ids[2])]
        } }] }
      } });
      const gaps = await read();
      assert.deepEqual(gaps.map(g => g.id), ids.slice(2, 12));
      assert.ok(gaps.every(g => g.historicalGap && g.utcTime?.getTime() === +kickoff && g.rawPayload === null));
      assert.deepEqual((await read(new Date(Date.now() + 8 * 86_400_000))).map(g => g.id), ids.slice(0, 10));
      const fail = async () => { throw new Error("No list"); };
      const client: FotMobClient = {
        getFixtures: fail, getTeams: fail, getLeague: fail, getFixtureDetails: fail, getPlayer: fail,
        async getKnownMatchPage(id) {
          return {
            general: { matchId: id, parentLeagueId: 47, leagueId: 47, season,
              homeTeam: { id: Number(home) }, awayTeam: { id: Number(away) } },
            header: { teams: [{ id: Number(home), score: 1 }, { id: Number(away), score: 0 }],
              status: { started: true, finished: true, utcTime: kickoff.toISOString() } }
          };
        }
      };
      const job = await tx.ingestionJob.create({ data: {
        jobType: "incremental_update", totalScopes: 1, metadata: { target_league_ids: [47] }
      } });
      await run_ingestion_job_by_id(tx as PrismaClient, job.id, { client });
      const saved = await tx.ingestionJob.findUniqueOrThrow({ where: { id: job.id } });
      const result = JSON.parse(JSON.stringify(saved.metadata)).completed_scopes[0].known_fixture_recovery;
      assert.deepEqual(result.fixture_only, gaps.map(g => String(g.id)));
      assert.deepEqual(result.failed, []);
      assert.deepEqual((await read()).map(g => g.id), ids.slice(12));
      assert.equal(await tx.coreMatch.count({ where: {
        id: { in: ids }, updatedAt: kickoff, normalizedAt: null, homeScore: 1, awayScore: 0
      } }), 14);
      throw rollback;
    }, { timeout: 15_000 }), (error: unknown) => error === rollback);
  });
