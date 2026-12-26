/** @spec spec://modules/telegram/INFRA-005-deadline-pipeline#pipeline
 * @spec spec://modules/telegram/FEAT-007-deadline-assistant#squad-source
 */
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import test, { after } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";
import { parseFplPublishedPicks, FPL_SEASON, FplProviderError } from "@/lib/providers/fpl";
import { executeDueStageJobs } from "./campaigns";
import { fplDeadlineInputs, refreshFplDeadlineInputs } from "./fpl";

after(() => prisma.$disconnect());
test("FPL uses its own finalized picks and prices, leaves plans intact and never sends from the build stage",
  { skip: !process.env.DATABASE_URL }, async () => {
    const rollback = new Error("test rollback");
    await assert.rejects(prisma.$transaction(async tx => {
      // Keep every job, queue entry and subscription inside one test transaction.
      const db = new Proxy(tx, { get(target, key) {
        if (key === "$transaction") return (run: (t: typeof tx) => unknown) => run(tx);
        return Reflect.get(target, key);
      } }) as PrismaClient;
      const scope = { leagueId: 47n, season: FPL_SEASON };
      const now = new Date("2026-12-26T05:11:00Z");
      const suffix = randomUUID();
      const start = BigInt(randomInt(10000000, 99000000));
      const user = await db.user.create({ data: { email: suffix + "@example.test" } });
      const link = await db.telegramLink.create({ data: { userId: user.id, telegramUserId: suffix,
        chatId: suffix, consentAt: now, state: "ACTIVE" } });
      await db.coreLeague.upsert({ where: { id: scope.leagueId }, create: { id: scope.leagueId, name: "England" }, update: {} });
      await db.leagueSeason.upsert({ where: { leagueId_season: scope }, create: scope, update: {} });
      const contest = await db.fantasyContest.create({ data: { ...scope, name: "Fantasy Premier League", provider: "FPL" } });
      const userId = user.id, contestId = contest.id, provider = "FPL";
      const plan = await db.userFantasySquad.create({ data: { userId, ...scope, contestId, provider, name: "Keep me", bank: 7 } });
      const subscription = await db.telegramSubscription.create({ data: {
        ...scope, userId, contestId, linkId: link.id, squadId: plan.id, sourcePreference: "SPORTS_PUBLISHED"
      } });
      const profile = await db.userExternalProfile.create({ data: {
        provider, userId, providerUserId: "1234567", profileUrl: "https://example.test/"
      } });
      const teams = Array.from({ length: 5 }, (_, i) => ({ id: start + BigInt(i), name: "Team " + i }));
      await db.coreTeam.createMany({ data: teams });
      await db.leagueSeasonTeam.createMany({ data: teams.map(t => ({ ...scope, teamId: t.id })) });
      const positions = ["GK","DEF","DEF","DEF","MID","MID","MID","MID","MID","FWD","FWD","GK","DEF","DEF","FWD"];
      const players = positions.map((position, i) => ({ playerId: start + BigInt(i), teamId: teams[Math.floor(i / 3)].id, position }));
      await db.corePlayer.createMany({ data: players.map((p, i) => ({ id: p.playerId, name: "Player " + i })) });
      await db.teamPlayerSeason.createMany({ data: players.map(p => ({ ...scope, ...p })) });
      await db.fantasyPlayerPrice.createMany({ data: players.map((p, i) => ({
        ...scope, ...p, contestId, provider, providerPlayerId: String(i + 1), playerName: "Player " + i,
        price: 6, normalizedName: "player" + i, lastSeenAt: new Date(+now - 3_600_000)
      })) });
      const picks = parseFplPublishedPicks({ picks: players.map((_, i) => ({
        element: i + 1, position: i + 1, multiplier: i > 10 ? 0 : i === 9 ? 2 : 1,
        is_captain: i === 9, is_vice_captain: i === 4, purchase_price: 60
      })), entry_history: { bank: 100, value: 900, event_transfers: 0, event_transfers_cost: 0, points: 56 } }, 16);
      const deadlineAt = new Date("2026-12-26T11:00:00Z");
      const round = await db.fantasyProviderRound.create({ data: { provider, contestId, providerRoundId: "17",
        ordinal: 17, deadlineAt, fetchedAt: now, status: "NEXT", name: "GW17" } });
      const prev = await db.fantasyProviderRound.create({ data: { provider, contestId, providerRoundId: "16",
        ordinal: 16, deadlineAt: new Date(+deadlineAt - 7 * 86400000), fetchedAt: now, status: "FINISHED", name: "GW16" } });
      await db.fantasyProviderFixture.create({ data: {
        contestId, provider, roundId: round.id, providerFixtureId: "game", providerHomeTeamId: "h", providerAwayTeamId: "a",
        homeTeamId: start, awayTeamId: start + 1n, mappingStatus: "MATCHED", kickoffAt: new Date(+deadlineAt + 3600000), fetchedAt: now
      } });
      const read = () => fplDeadlineInputs(db, contestId, now);
      const refresh = () => refreshFplDeadlineInputs(db, {
        async getPublishedPicks(entry, week) {
          assert.equal(entry, "1234567"); assert.equal(week, 16);
          return picks;
        }
      }, contestId, 16, now);
      assert.equal((await read()).complete, false);
      const refused = await refreshFplDeadlineInputs(db, {
        async getPublishedPicks() { throw new FplProviderError("Denied", "HTTP", 403); }
      }, contestId, 16, now);
      assert.equal(refused.failed, 1);
      assert.equal((await read()).complete, false);
      assert.equal((await refresh()).added, 1);
      assert.equal((await refresh()).requested, 0);
      assert.equal((await read()).ready.get(subscription.id)?.players.length, 15);
      assert.deepEqual(await db.userFantasySquad.findUnique({ where: { id: plan.id } }), plan);
      await db.userExternalProfile.update({ where: { id: profile.id }, data: { providerUserId: "7654321" } });
      assert.equal((await read()).ready.size, 0);
      await db.userExternalProfile.update({ where: { id: profile.id }, data: { providerUserId: "1234567" } });
      await db.fantasyProviderRound.update({ where: { id: prev.id }, data: { status: "LIVE" } });
      assert.equal((await read()).ready.size, 0);
      await db.fantasyProviderRound.update({ where: { id: prev.id }, data: { status: "FINISHED" } });
      const campaign = await db.deadlineCampaign.create({ data: {
        contestId, provider, season: scope.season, providerRoundId: "17", deadlineAt, reportDate: "2026-12-26", status: "ACTIVE"
      } });
      const campaignId = campaign.id;
      for (const stage of ["SQUAD_IMPORT", "DATA_REFRESH", "BUILD_REPORTS"]) {
        await db.deadlineStageJob.create({ data: { stage, inputVersion: 1, campaignId, dueAt: now, nextAttemptAt: now } });
        const outcome = await executeDueStageJobs(db, { maxJobs: 1, now, refreshXi: async () => ({
          status: "SUCCEEDED", startedAt: now.toISOString(), totals: {}, byScope: { ["47:" + scope.season]: { UNCHANGED: 20 } }
        }) });
        assert.equal(outcome.succeeded, 1, stage + " " + JSON.stringify(await db.deadlineStageJob.findFirst({
          where: { campaignId, stage }, select: { lastError: true, result: true }
        })));
      }
      const parts = await db.telegramOutbox.findMany({ where: { campaignId, userId }, select: { text: true, state: true } });
      const output = parts.map(p => p.text).join(" ");
      assert.match(output, /#FPL17/);
      assert.match(output, /FPL за тур 16/);
      assert.doesNotMatch(output, /Состав Sports/);
      assert.ok(parts.every(p => p.state === "PENDING"));
      throw rollback;
    }, { timeout: 25_000 }), (error: unknown) => error === rollback);
  });
