/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Prisma } from "@prisma/client";

import { calendarNeedsReview, compareProviderCalendars } from "@/core_data/provider-calendar-comparison";
import { SPORTS_RU_MATCH_SOURCE } from "@/core_data/models";
import { prisma } from "@/lib/db";
import { replaceFantasyProviderSchedule } from "@/server/fantasy-provider-schedule";
import { evaluatePlannerReadiness, plannerInputStatus, plannerReadinessBlocksForecastActions } from "./planner_readiness";
import { recoverSportsRuMatchStats } from "./sports-ru-match-recovery";
import { withSportsRuPlannerInputs } from "./verified-planner-inputs";

test("verified Sports.ru protocols repair missing matches and unblock only a current forecast pool",
  { skip: !process.env.DATABASE_URL },
  async (t) => {
    const leagueId = BigInt("0x" + randomUUID().slice(0, 8));
    const [home, away, playedMatch, futureMatch] = [1n, 2n, 3n, 4n].map(n => leagueId + n);
    const season = "2026/2027";
    const now = new Date();
    const playedAt = new Date(+now - 86_400_000);
    const futureAt = new Date(+now + 86_400_000);
    const players = Array.from({ length: 22 }, (_, index) => ({
      id: leagueId + 10n + BigInt(index),
      teamId: index < 11 ? home : away,
      providerId: "player-" + index,
      position: index % 11 === 0 ? "GK" : "MID"
    }));
    await prisma.coreLeague.create({ data: { id: leagueId, name: "Recovery league", source: "test" } });
    t.after(async () => {
      await prisma.fantasyPlayerPoolRefreshRequest.deleteMany({ where: { leagueId, season } });
      await prisma.coreMatch.deleteMany({ where: { leagueId, season } });
      await prisma.coreLeague.delete({ where: { id: leagueId } });
      await prisma.corePlayer.deleteMany({ where: { id: { in: players.map(p => p.id) } } });
      await prisma.coreTeam.deleteMany({ where: { id: { in: [home, away] } } });
    });
    await prisma.coreTeam.createMany({ data: [home, away].map(id => ({ id, name: String(id), source: "test" })) });
    await prisma.corePlayer.createMany({ data: players.map(({ id }) => ({ id, name: String(id), source: "test" })) });
    const contest = await prisma.fantasyContest.create({ data: {
      leagueId, season, provider: "SPORTS_RU", name: "Recovery league", scheduleRevision: "schedule-1",
      scheduleSyncedAt: now, lastSyncedAt: now
    } });
    await prisma.fantasyPlayerPrice.createMany({ data: players.map(player => ({
      contestId: contest.id, leagueId, season, provider: "SPORTS_RU", teamId: player.teamId, playerId: player.id,
      providerStatPlayerId: player.providerId, providerPlayerId: player.providerId, playerName: player.providerId,
      normalizedName: player.providerId, price: 5, position: player.position, lastSeenAt: now
    })) });
    await prisma.coreMatch.createMany({ data: [
      { id: playedMatch, matchDate: new Date(+playedAt - 95 * 60_000) }, { id: futureMatch, matchDate: futureAt }
    ].map(match => ({ ...match, leagueId, season, homeTeamId: home, awayTeamId: away })) });
    for (const [ordinal, date, matchesId, status] of [
      [17, playedAt, playedMatch, "CLOSED"], [18, futureAt, futureMatch, "NOT_STARTED"]
    ] as const) {
      const round = await prisma.fantasyProviderRound.create({ data: {
        contestId: contest.id, provider: "SPORTS_RU", providerRoundId: String(ordinal), ordinal,
        name: String(ordinal), status: status === "CLOSED" ? "IN_PROGRESS" : "OPENED",
        finishedAt: status === "CLOSED" ? futureAt : null, fetchedAt: now
      } });
      await prisma.fantasyProviderFixture.create({ data: {
        contestId: contest.id, provider: "SPORTS_RU", providerFixtureId: String(ordinal * 100), roundId: round.id,
        providerHomeTeamId: "home", providerAwayTeamId: "away", homeTeamId: home, awayTeamId: away,
        matchId: matchesId, kickoffAt: date, status, mappingStatus: "MATCHED", fetchedAt: now
      } });
    }

    const side = (name: string, teamId: bigint, score: number) => ({
      team: { id: name }, score, xG: null, stat: null,
      lineup: players.filter(p => p.teamId === teamId).map((player, index) => ({
        player: { id: player.providerId }, lineupStarting: true, position: player.position, jerseyNumber: String(index + 1),
        stat: { minutesPlayed: 90, substitutedIn: 0, substitutedOut: 0, goalsScored: 0, assists: 0, saves: null,
          yellowCards: 0, redCards: 0, goalsConceded: 0, xG: null, xA: null, shotsOnGoal: null, shotsOffGoal: null,
          shotsBlocked: null, chancesCreated: null, interceptions: null, ballRecovery: null, wasFouled: null, penaltyWon: null }
      }))
    });
    const protocol = {
      id: "1700", matchStatus: "CLOSED", scheduledAt: playedAt.toISOString(), hasLineups: true, hasPersonStat: true,
      home: side("home", home, 0), away: side("away", away, 0)
    };
    const reserve = protocol.away.lineup[0];
    protocol.away.lineup.push({ ...reserve, lineupStarting: false, player: { id: "unmapped-reserve" },
      stat: { ...reserve.stat, minutesPlayed: 9, substitutedIn: 1 } });
    let providerReads = 0;
    const respond = (scheduledAt: string): typeof fetch => async () => {
      providerReads++;
      return Response.json({ data: { fantasyQueries: { tour: {
        id: "17", season: { id: "provider-season" }, status: "IN_PROGRESS", matches: [{ ...protocol, scheduledAt }]
      } } } });
    };
    const scope = { leagueId, season, contestId: contest.id };
    const wrongKickoff = await recoverSportsRuMatchStats(prisma, scope, "provider-season", respond(futureAt.toISOString()));
    assert.deepEqual(wrongKickoff, { attempted: 1, recovered: 0, unverified: 1, failed: 0, unmappedSubstitutes: 0 });
    assert.equal(await prisma.matchPlayerStat.count({ where: { matchId: playedMatch } }), 0);

    const unconfirmed = await recoverSportsRuMatchStats(prisma, scope, "provider-season", respond(playedAt.toISOString()));
    assert.equal(unconfirmed.recovered, 0);
    const fpl = await prisma.fantasyContest.create({ data: { leagueId, season, provider: "FPL", name: "Official test schedule" } });
    await prisma.fantasyProviderFixture.create({ data: {
      contestId: fpl.id, provider: "FPL", providerFixtureId: "137", status: "FINISHED",
      providerHomeTeamId: "10", providerAwayTeamId: "20", homeTeamId: home, awayTeamId: away,
      matchId: playedMatch, kickoffAt: playedAt, mappingStatus: "MATCHED", fetchedAt: now
    } });

    let transactionAttempts = 0;
    const flaky = new Proxy(prisma, {
      get(client, key) {
        if (key !== "$transaction") return Reflect.get(client, key, client);
        return (...args: unknown[]) => {
          transactionAttempts++;
          if (transactionAttempts === 1) return Promise.reject(
            new Prisma.PrismaClientKnownRequestError("Transaction expired", {code: "P2028", clientVersion: "test"})
          );
          return Reflect.apply(client.$transaction, client, args);
        };
      }
    });
    const recovered = await recoverSportsRuMatchStats(flaky, scope, "provider-season", respond(playedAt.toISOString()));
    assert.deepEqual(recovered, { attempted: 1, recovered: 1, unverified: 0, failed: 0, unmappedSubstitutes: 1 });
    assert.equal(transactionAttempts, 2);
    const match = await prisma.coreMatch.findUniqueOrThrow({ where: { id: playedMatch }, include: { rawPayload: true } });
    assert.deepEqual([match.finished, match.homeScore, match.awayScore, match.rawPayload?.source], [true, 0, 0, SPORTS_RU_MATCH_SOURCE]);
    assert.deepEqual([match.matchDate, match.utcTime], [playedAt, playedAt]);
    assert.match(JSON.stringify(match.rawPayload?.payload), /unmapped-reserve/);
    assert.equal(await prisma.matchPlayerStat.count({ where: { matchId: playedMatch, minutes: 90, started: true, xg: null } }), 22);
    assert.equal(await prisma.matchTeamStat.count({ where: { matchId: playedMatch } }), 2);
    assert.deepEqual(await recoverSportsRuMatchStats(prisma, scope, "provider-season", respond(playedAt.toISOString())),
      { attempted: 0, recovered: 0, unverified: 0, failed: 0, unmappedSubstitutes: 0 });
    assert.equal(providerReads, 3);
    assert.equal(await prisma.fantasyPlayerPoolRefreshRequest.count({ where: { leagueId, season } }), 2);

    const base = evaluatePlannerReadiness({ leagueId, season, now, maximumAgeHours: 26, activePlayers: 22, upcomingFixtures: 1,
      audit: null, ingestion: { id: "fotmob", status: "completed_with_errors", startedAt: now, finishedAt: now,
        upcomingFixturesDiscovered: 0, upcomingFixturesPersisted: 0, currentUpcomingFixturesFromDiscovery: 0 } });
    const legacy = await withSportsRuPlannerInputs(prisma, base, scope, null);
    assert.equal(legacy.sportsRuInputs?.calendarVerified, true);
    assert.equal(legacy.sportsRuInputs?.missingMatchStats, 0);
    assert.equal(plannerReadinessBlocksForecastActions(legacy), true);
    assert.match(plannerInputStatus(legacy).ru, /пересчёта/);
    const ready = await withSportsRuPlannerInputs(prisma, base, scope, legacy.sportsRuInputs);
    assert.equal(ready.ready, false);
    assert.equal(plannerReadinessBlocksForecastActions(ready), false);
    assert.equal(plannerReadinessBlocksForecastActions({ ...ready, reasons: ["NO_ACTIVE_PLAYERS"] }), true);

    await prisma.fantasyPlayerPrice.updateMany({
      where: { contestId: contest.id, teamId: home }, data: { lastSeenAt: playedAt }
    });
    await prisma.coreMatch.update({ where: { id: futureMatch }, data: { cancelled: true, status: "POSTPONED", matchDate: playedAt } });
    assert.equal((await withSportsRuPlannerInputs(prisma, base, scope)).sportsRuInputs?.calendarVerified, false);
    await prisma.fantasyProviderFixture.updateMany({ where: { contestId: contest.id, matchId: futureMatch },
      data: { matchedBy: "EXISTING_PROVIDER_FIXTURE_MAP", mappingConfidence: 1 } });
    assert.equal((await withSportsRuPlannerInputs(prisma, base, scope)).sportsRuInputs?.calendarVerified, true);
    await prisma.coreMatch.update({ where: { id: futureMatch }, data: { status: "CANCELLED" } });
    assert.equal((await withSportsRuPlannerInputs(prisma, base, scope)).sportsRuInputs?.calendarVerified, false);
    await prisma.coreMatch.update({ where: { id: futureMatch }, data: { status: "SCHEDULED", cancelled: false, matchDate: futureAt } });
    const dailyRoster = await withSportsRuPlannerInputs(prisma, base, scope);
    assert.equal(dailyRoster.sportsRuInputs?.rosterFresh, true, "24h-old price observations survive until the next import");
    const moscowRoster = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL TIME ZONE 'Europe/Moscow'`;
      return withSportsRuPlannerInputs(tx, base, scope);
    });
    assert.deepEqual(moscowRoster.sportsRuInputs, dailyRoster.sportsRuInputs);
    await prisma.fantasyPlayerPrice.updateMany({
      where: { contestId: contest.id, teamId: home }, data: { lastSeenAt: new Date(+now - 27 * 3_600_000) }
    });
    const outdatedRoster = await withSportsRuPlannerInputs(prisma, base, scope);
    assert.equal(outdatedRoster.sportsRuInputs?.calendarVerified, true);
    assert.equal(outdatedRoster.sportsRuInputs?.rosterFresh, false);
    assert.equal(plannerReadinessBlocksForecastActions(outdatedRoster), true);
  });

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
test("the verified calendar retires only an empty duplicate and queues changed revisions",
  { skip: !process.env.DATABASE_URL },
  async (t) => {
    const leagueId = BigInt("0x" + randomUUID().slice(0, 8));
    const [home, away, kept, duplicate, observed] = [1n, 2n, 3n, 4n, 5n].map(n => leagueId + n);
    const season = "2026/2027";
    const now = new Date();
    const kickoff = new Date(+now + 5 * 86_400_000);
    kickoff.setUTCHours(0, 0, 0, 0);
    const scheduled = new Date(+kickoff + 18 * 3_600_000);
    await prisma.coreLeague.create({ data: { id: leagueId, name: "Duplicate calendar league", source: "test" } });
    t.after(async () => {
      await prisma.fantasyPlayerPoolRefreshRequest.deleteMany({ where: { leagueId, season } });
      await prisma.rawMatchPayload.deleteMany({ where: { matchId: observed } });
      await prisma.coreMatch.deleteMany({ where: { leagueId, season } });
      await prisma.coreLeague.delete({ where: { id: leagueId } });
      await prisma.coreTeam.deleteMany({ where: { id: { in: [home, away] } } });
    });
    await prisma.coreTeam.createMany({ data: [home, away].map(id => ({ id, name: String(id), source: "test" })) });
    await prisma.coreMatch.createMany({ data: [kept, duplicate, observed].map(id => ({
      id, leagueId, season, round: "17", homeTeamId: home, awayTeamId: away, status: "SCHEDULED",
      utcTime: id === kept ? scheduled : kickoff, matchDate: id === kept ? scheduled : kickoff
    })) });
    await prisma.rawMatchPayload.create({ data: {
      matchId: observed, source: "test", payloadHash: "fixture-data", payload: { match: "observed" }
    } });
    const contest = await prisma.fantasyContest.create({ data: { leagueId, season, provider: "SPORTS_RU", name: "Schedule" } });
    const round = { providerRoundId: "17", ordinal: 17, name: "17 тур", status: "NOT_STARTED", deadlineAt: kickoff, startsAt: kickoff, finishedAt: null };
    const fixture = {
      providerFixtureId: "fixture-17", providerRoundId: round.providerRoundId, providerHomeTeamId: "home", providerAwayTeamId: "away",
      providerHomeTeamName: null, providerAwayTeamName: null, kickoffAt: kickoff, status: "NOT_STARTED", sourceRoundLabel: "17"
    };
    const savedRound = await prisma.fantasyProviderRound.create({ data: { ...round, contestId: contest.id, provider: "SPORTS_RU", fetchedAt: now } });
    const savedFixture = await prisma.fantasyProviderFixture.create({ data: {
      contestId: contest.id, provider: "SPORTS_RU", roundId: savedRound.id, providerFixtureId: fixture.providerFixtureId,
      providerHomeTeamId: fixture.providerHomeTeamId, providerAwayTeamId: fixture.providerAwayTeamId, kickoffAt: kickoff,
      status: fixture.status, matchId: kept, homeTeamId: home, awayTeamId: away, mappingStatus: "MATCHED", fetchedAt: now
    } });

    const sync = () => prisma.$transaction(tx => replaceFantasyProviderSchedule(tx, {
      contestId: contest.id, leagueId, season, provider: "SPORTS_RU", fetchedAt: now, rounds: [round], fixtures: [fixture],
      teamIds: new Map([["home", home], ["away", away]])
    }));
    const requests = () => prisma.fantasyPlayerPoolRefreshRequest.findMany({
      where: { leagueId, season }, orderBy: { teamId: "asc" }, select: { teamId: true, requestToken: true }
    });
    const first = await sync();
    assert.equal(first.retiredExactDuplicates, 1);
    const firstRequests = await requests();
    assert.deepEqual(firstRequests.map(row => row.teamId), [home, away]);
    assert.equal((await sync()).retiredExactDuplicates, 0);
    assert.deepEqual(await requests(), firstRequests);

    round.status = "IN_PROGRESS";
    assert.notEqual((await sync()).revision, first.revision);
    const updatedRequests = await requests();
    assert.deepEqual(updatedRequests.map(row => row.teamId), [home, away]);
    assert.ok(updatedRequests.every((row, index) => row.requestToken !== firstRequests[index].requestToken));
    const rows = await prisma.coreMatch.findMany({ where: { leagueId, season }, orderBy: { id: "asc" } });
    assert.deepEqual(rows.map(row => [row.id, row.cancelled, row.status]), [
      [kept, false, "SCHEDULED"], [duplicate, true, "DUPLICATE_FIXTURE"], [observed, false, "SCHEDULED"]
    ]);
    assert.equal((await prisma.fantasyProviderFixture.findUniqueOrThrow({ where: { id: savedFixture.id } })).matchId, kept);

    const comparison = async (asOf = now) => (await compareProviderCalendars(prisma, asOf))
      .find(row => row.league === String(leagueId) && row.provider === "SPORTS_RU")!;
    // A midnight observation confirms the day only.
    assert.equal(calendarNeedsReview(await comparison()), false);
    fixture.kickoffAt = new Date(+scheduled + 3_600_000);
    await sync();
    assert.equal((await comparison()).movedTime, 1);
    fixture.kickoffAt = new Date(+scheduled + 2 * 86_400_000);
    const fresh = { ...fixture, providerFixtureId: "new", providerHomeTeamId: "away", providerAwayTeamId: "home" };
    const unknown = { ...fixture, providerFixtureId: "unknown", providerHomeTeamId: "unknown" };
    const report = await prisma.$transaction(tx => replaceFantasyProviderSchedule(tx, {
      contestId: contest.id, leagueId, season, provider: "SPORTS_RU", fetchedAt: now, rounds: [round],
      fixtures: [fixture, fresh, unknown], teamIds: new Map([["home", home], ["away", away]])
    }));
    assert.equal(report.matchedFixtures, 1);
    assert.deepEqual(await comparison(), {
      provider: "SPORTS_RU", league: String(leagueId), season, observations: 3,
      missing: 1, ambiguous: 1, movedDay: 1, movedTime: 0, stale: 0
    });
    const old = await comparison(new Date(+now + 4 * 86_400_000));
    assert.deepEqual([old.stale, old.missing, old.movedDay], [3, 0, 0]);
    assert.deepEqual(await prisma.coreMatch.findMany({ where: { leagueId, season }, orderBy: { id: "asc" } }), rows);
    assert.equal((await prisma.rawMatchPayload.findUniqueOrThrow({ where: { matchId: observed } })).payloadHash, "fixture-data");
  });
