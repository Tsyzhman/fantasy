/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { applyProbableLineupTeamPlan, type ProbableLineupTeamPlan } from './probable-lineup-sync';
import { enqueueCurrentXiTeamsSnapshotRefresh } from './fantasy-player-pool-refresh-queue';
import { restoreSorareRosterMembers, type SorareRosterRepair } from './sorareinside-roster';
import { CoreSeasonRosterRepository } from '../core_data/repositories';
import { loadLastPlayedClubMatch, refreshLastPlayedClubXi } from './sorareinside-last-played';
import { loadSorareStartChances, readSorareStartChances, withdrawSorareStartChances } from './sorareinside-start-chances';
import { loadStartingXiRefreshes } from './starting-xi-freshness';
import { loadFantasyPlayerPoolDataFreshness } from './fantasy-player-pool-snapshots';
import { loadFantasySquadPlayerPoolBaseBatch, loadFantasySquadPlayerPoolLoadPlan, loadPricedSportsRoster } from './squad_planner';
import { loadRosterCoverage } from './roster-coverage';

const db = new PrismaClient();
const skip = !(process.env.CI === 'true' && process.env.DATABASE_URL?.includes('127.0.0.1:55439/fantasy_scout_test_ci'));
after(() => db.$disconnect());

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#freshness */
test('PostgreSQL: identical XI refreshes Squad and league dates without marking flag edits as successful imports', { skip }, async () => {
  const f = await fixture();
  const { scope } = f;
  const original = new Date('2026-12-09T15:06:30.692Z');
  const checked = new Date('2026-12-19T10:06:06.508Z');
  const read = async () => (await loadStartingXiRefreshes(db, scope))[0].startingXiRefreshedAt;
  try {
    await db.teamPlayerSeason.updateMany({ where: scope, data: { active: true } });
    const apply = (at: Date) => applyProbableLineupTeamPlan(db, f.plan, at,
      (change, tx) => enqueueCurrentXiTeamsSnapshotRefresh(tx, change));
    assert.equal((await apply(original)).status, 'APPLIED');
    const token = (await db.fantasyPlayerPoolRefreshRequest.findFirstOrThrow({ where: scope })).requestToken;
    assert.deepEqual(await read(), original);
    f.plan.status = 'UNCHANGED';
    assert.equal((await apply(checked)).status, 'UNCHANGED');
    const team = await db.leagueSeasonTeam.findUniqueOrThrow({ where: { leagueId_season_teamId: scope } });
    assert.deepEqual(team.startingXiChangedAt, original);
    assert.deepEqual(await read(), checked);
    assert.equal((await db.fantasyPlayerPoolRefreshRequest.findFirstOrThrow({ where: scope })).requestToken, token);
    await db.leagueSeasonTeam.update({ where: { leagueId_season_teamId: scope }, data: { startingXiChangedAt: new Date(checked.getTime() + 10000) } });
    assert.deepEqual((await loadRosterCoverage(db, scope.leagueId, scope.season))[0].startingXiRefreshedAt, checked);
    const display = await loadFantasyPlayerPoolDataFreshness(db, scope);
    assert.equal(display.startingXiOldest?.at, checked.toISOString());
    assert.equal(display.startingXiNewest?.at, checked.toISOString());
    await db.teamPlayerSeason.updateMany({ where: { ...scope, playerId: f.ids[1] }, data: { active: false } });
    await assert.rejects(apply(new Date(checked.getTime() + 20000)), /no longer active/);
    assert.deepEqual(await read(), checked);
  } finally { await f.cleanup(); }
});

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#starting-chances */
test('PostgreSQL: odds-only revisions, explicit zero and withdrawal are visible without changing flags or queuing a rebuild', { skip }, async () => {
  const f = await fixture();
  try {
    await db.teamPlayerSeason.updateMany({ where: f.scope, data: { active: true } });
    const bench = String(f.ids[11]);
    const starter = String(f.ids[0]);
    const key = `${f.scope.leagueId}:${f.scope.season}:${f.scope.teamId}:`;
    const apply = () => applyProbableLineupTeamPlan(db, f.plan, new Date(), (change, tx) => enqueueCurrentXiTeamsSnapshotRefresh(tx, change));
    const read = () => loadSorareStartChances(db, [f.scope, f.scope]);
    f.plan.startPercentByPlayerId = { [starter]: 80, [bench]: 0, "1": 30 };
    assert.equal((await apply()).status, 'APPLIED');
    const team = () => db.leagueSeasonTeam.findUniqueOrThrow({where: {leagueId_season_teamId: f.scope}});
    const before = await team();
    assert.equal((await read()).get(key + bench)?.percent, 0);
    f.plan.startPercentByPlayerId = { [starter]: 65, [bench]: 35 };
    assert.equal((await apply()).status, 'UNCHANGED');
    assert.equal((await apply()).status, 'UNCHANGED');
    const current = await team();
    const chances = await read();
    assert.equal(chances.size, 2);
    assert.equal(chances.get(key + starter)?.percent, 65);
    assert.equal(chances.get(key + starter)?.clubStarter, true);
    assert.equal(chances.get(key + bench)?.clubStarter, false);
    assert.equal(chances.get(key + bench)?.opponent, f.plan.sourceLineup.opponentName);
    assert.deepEqual(current.startingXiChangedAt, before.startingXiChangedAt);
    assert.equal(await db.fantasyPlayerPoolRefreshRequest.count({where: f.scope}), 1);
    assert.equal(await db.teamPlayerSeason.count({where: {...f.scope, playerId: f.ids[11], isStarter: true}}), 0);
    const lineup = (current.metadata as Record<string, unknown>).probableLineup as Record<string, unknown>;
    assert.equal(readSorareStartChances(lineup, new Date(f.plan.sourceLineup.sourceKickoff!)).size, 0);
    assert.equal(readSorareStartChances({...lineup, source: 'FOTMOB_LAST_PLAYED'}).size, 0);
    await withdrawSorareStartChances(db, f.scope, before.metadata);
    assert.equal((await read()).size, 2);
    await db.teamPlayerSeason.updateMany({where: {...f.scope, playerId: f.ids[11]}, data: {isStarter: true}});
    assert.equal((await read()).get(key + bench)?.clubStarter, true);
    await db.teamPlayerSeason.updateMany({where: {...f.scope, playerId: f.ids[11]}, data: {active: false, isStarter: false}});
    assert.equal((await read()).has(key + bench), false);
    await withdrawSorareStartChances(db, f.scope, current.metadata);
    assert.equal((await read()).size, 0);
    assert.equal(await db.teamPlayerSeason.count({where: {...f.scope, isStarter: true}}), 11);
  } finally { await f.cleanup(); }
});

async function fixture(crossCompetition = false) {
  const base = BigInt(randomInt(10000000, 90000000)) * 100n;
  const scope = { leagueId: base, season: `test-${randomUUID()}`, teamId: base + 1n };
  const ids = Array.from({ length: 12 }, (_, i) => base + 10n + BigInt(i));
  await db.coreLeague.create({ data: { id: scope.leagueId, name: 'Test league' } });
  await db.coreTeam.create({ data: { id: scope.teamId, name: 'Test club' } });
  await db.leagueSeason.create({ data: { leagueId: scope.leagueId, season: scope.season, isCurrent: true } });
  await db.leagueSeasonTeam.create({ data: { ...scope, metadata: { retained: true } } });
  await db.corePlayer.createMany({ data: ids.map((id, i) => ({ id, name: i === 1 ? 'Jorg Schreuders' : `Player ${i}` })) });
  await db.teamPlayerSeason.createMany({ data: ids.map((playerId, i) => ({ ...scope, playerId, active: i !== 1, isStarter: i !== 1, position: i === 0 ? 'GK' : 'MID' })) });
  const priceScope = { ...scope, leagueId: crossCompetition ? base + 2n : scope.leagueId };
  if (crossCompetition) {
    await db.coreLeague.create({ data: { id: priceScope.leagueId, name: 'Other competition' } });
    await db.leagueSeason.create({ data: { leagueId: priceScope.leagueId, season: scope.season, isCurrent: true } });
    await db.leagueSeasonTeam.create({ data: priceScope });
  }
  const contest = await db.fantasyContest.create({ data: { leagueId: priceScope.leagueId, season: scope.season, name: 'Test sports', lastSyncedAt: new Date() } });
  const price = await db.fantasyPlayerPrice.create({ data: { ...priceScope, contestId: contest.id, playerId: ids[1],
    playerName: 'Jorg Schreuders', normalizedName: 'jorg schreuders', fotmobPlayerName: 'jorg schreuders',
    providerBirthDate: new Date('2004-09-09'), price: 5, lastSeenAt: new Date() } });
  await db.providerEntityMap.create({ data: { provider: 'SPORTS_RU', contestId: contest.id, providerSeason: scope.season,
    providerEntityType: 'FANTASY_PLAYER_PRICE', providerEntityId: price.id, internalEntityType: 'PLAYER', internalEntityId: String(ids[1]), status: 'MATCHED' } });
  const repair: SorareRosterRepair = { playerId: ids[1], source: { id: randomUUID(), name: 'Jorg Schreuders', slug: 'jorg-schreuders',
    birthDate: '2004-09-09', position: 'Midfielder', index: 1 } };
  const targetPlayerIds = ids.slice(0, 11);
  const plan: ProbableLineupTeamPlan = { ...scope, source: 'SORAREINSIDE', sourceUrl: 'https://sorareinside.com/',
    leagueName: 'Test league', fetchedAt: new Date(), databaseTeamName: 'Test club', teamMatchedBy: 'PROVIDER_CODE', teamConfidence: 1,
    sourceLineup: { source: 'SORAREINSIDE', sourceUrl: 'https://sorareinside.com/', sourceTeamCode: 'test-club', sourceFixtureId: randomUUID(), teamName: 'Test club', opponentName: 'Other club',
      venue: 'HOME', formation: '4-3-3', sourceUpdatedText: '', sourceKickoff: new Date(Date.now() + 86400000).toISOString(),
      players: targetPlayerIds.map(id => ({ name: `Player ${id}`, fullName: null, providerCode: null, shirtNumber: null })) },
    status: 'READY', playerResolutions: [], currentStarterIds: ids.filter((_, i) => i !== 1), targetPlayerIds, startersToSet: 1, startersToClear: 1, problems: [] };
  const cleanup = async () => {
    await db.providerEntityMap.deleteMany({ where: { OR: [{ contestId: contest.id }, { providerEntityId: repair.source.id }] } });
    await db.fantasyPlayerPoolRefreshRequest.deleteMany({ where: { leagueId: scope.leagueId, season: scope.season } });
    await db.coreLeague.deleteMany({ where: { id: { in: [scope.leagueId, priceScope.leagueId] } } });
    await db.coreTeam.delete({ where: { id: scope.teamId } });
    await db.corePlayer.deleteMany({ where: { id: { in: ids } } });
  };
  const persist = async (tx: Parameters<typeof restoreSorareRosterMembers>[0]) => {
    await tx.providerEntityMap.upsert({ where: { provider_providerSeason_providerEntityType_providerEntityId_internalEntityType: {
      provider: 'SORAREINSIDE', providerSeason: 'GLOBAL', providerEntityType: 'PLAYER', providerEntityId: repair.source.id, internalEntityType: 'PLAYER' } },
      create: { provider: 'SORAREINSIDE', providerSeason: 'GLOBAL', providerEntityType: 'PLAYER', providerEntityId: repair.source.id,
        internalEntityType: 'PLAYER', internalEntityId: String(ids[1]), status: 'MATCHED' }, update: {} });
  };
  return { scope, ids, plan, repair, price, persist, cleanup };
}

test('PostgreSQL: cross-competition proof restores an already flagged starter and refreshes the effective XI once', { skip }, async () => {
  const f = await fixture(true);
  try {
    await db.teamPlayerSeason.updateMany({ where: { ...f.scope, playerId: f.ids[1] }, data: { isStarter: true } });
    await db.teamPlayerSeason.updateMany({ where: { ...f.scope, playerId: f.ids[11] }, data: { isStarter: false } });
    const apply = () => applyProbableLineupTeamPlan(db, f.plan, new Date(), (change, tx) => enqueueCurrentXiTeamsSnapshotRefresh(tx, change),
      f.persist, tx => restoreSorareRosterMembers(tx, f.scope, [f.repair], [f.scope.leagueId, f.price.leagueId]));
    const outcome = await apply();
    assert.equal(outcome.status, 'APPLIED');
    assert.equal(outcome.startersSet, 0);
    assert.equal(outcome.startersCleared, 0);
    const starters = await db.teamPlayerSeason.findMany({ where: { ...f.scope, isStarter: true } });
    assert.equal(starters.length, 11);
    assert.equal(starters.every(row => row.active), true);
    const beforeRosterRefresh = await db.leagueSeasonTeam.findUniqueOrThrow({ where: { leagueId_season_teamId: f.scope } });
    const repository = new CoreSeasonRosterRepository(db);
    for (const logo of ['first.svg', 'current.svg']) await repository.upsertSeasonTeams([{
      ...f.scope, active: true, metadata: { logo_url: logo, short_name: 'CLB', probableLineup: { source: 'fotmob' } }
    }]);
    const afterRosterRefresh = await db.leagueSeasonTeam.findUniqueOrThrow({ where: { leagueId_season_teamId: f.scope } });
    assert.deepEqual(afterRosterRefresh.metadata, { ...(beforeRosterRefresh.metadata as object), logo_url: 'current.svg', short_name: 'CLB' });
    assert.equal(afterRosterRefresh.startingXiChangedAt?.toISOString(), beforeRosterRefresh.startingXiChangedAt?.toISOString());
    assert.equal((await apply()).status, 'UNCHANGED');
    assert.equal(await db.fantasyPlayerPoolRefreshRequest.count({ where: { leagueId: f.scope.leagueId, season: f.scope.season } }), 1);
    assert.equal(await db.providerEntityMap.count({ where: { providerEntityId: f.repair.source.id } }), 1);
  } finally { await f.cleanup(); }
});

test('PostgreSQL: a recorded appearance can restore a player and a newer appearance for a different club vetoes it', { skip }, async () => {
  const f = await fixture();
  const { scope } = f;
  const otherClub = scope.teamId + 5n;
  const oldMatchId = scope.teamId + 50n;
  const newMatchId = oldMatchId + 1n;
  try {
    await db.fantasyPlayerPrice.update({ where: { id: f.price.id }, data: { lastSeenAt: new Date(Date.now() - 49 * 3600000) } });
    await db.corePlayer.update({ where: { id: f.repair.playerId }, data: { birthDate: new Date(f.repair.source.birthDate!) } });
    await db.coreTeam.create({ data: { id: otherClub, name: 'Different club' } });
    await db.coreMatch.createMany({ data: [
      { id: oldMatchId, homeTeamId: scope.teamId, matchDate: new Date(Date.now() - 2 * 86400000), finished: true },
      { id: newMatchId, homeTeamId: otherClub, matchDate: new Date(Date.now() - 86400000), finished: true }
    ] });
    await db.matchPlayerStat.createMany({ data: [
      { playerId: f.repair.playerId, teamId: scope.teamId, matchId: oldMatchId, minutes: 45 },
      { playerId: f.repair.playerId, teamId: otherClub, matchId: newMatchId, minutes: 15 }
    ] });
    const apply = () => applyProbableLineupTeamPlan(db, f.plan, new Date(), (change, tx) => enqueueCurrentXiTeamsSnapshotRefresh(tx, change),
      f.persist, tx => restoreSorareRosterMembers(tx, scope, [f.repair]));
    await assert.rejects(apply(), /corroboration changed/);
    await db.coreMatch.update({ where: { id: newMatchId }, data: { cancelled: true } });
    assert.equal((await apply()).status, 'APPLIED');
    assert.equal(await db.teamPlayerSeason.count({ where: { ...scope, active: true, isStarter: true } }), 11);
  } finally {
    await db.coreMatch.deleteMany({ where: { id: { in: [oldMatchId, newMatchId] } } });
    await db.coreTeam.deleteMany({ where: { id: otherClub } });
    await f.cleanup();
  }
});

test('PostgreSQL: stale evidence and a failure after writing flags/metadata/queue roll back the entire XI transaction', { skip }, async () => {
  const f = await fixture();
  try {
    await db.fantasyPlayerPrice.update({ where: { id: f.price.id }, data: { lastSeenAt: new Date(Date.now() - 49 * 3600000) } });
    await assert.rejects(applyProbableLineupTeamPlan(db, f.plan, new Date(), undefined, f.persist,
      tx => restoreSorareRosterMembers(tx, f.scope, [f.repair])), /corroboration changed/);
    await db.fantasyPlayerPrice.update({ where: { id: f.price.id }, data: { lastSeenAt: new Date() } });
    const conflict = await db.fantasyPlayerPrice.create({ data: { ...f.scope, contestId: f.price.contestId, playerId: f.ids[1],
      playerName: 'Jorg Schreuders alternative entry', normalizedName: 'jorg schreuders alternative entry', fotmobPlayerName: 'jorg schreuders',
      providerBirthDate: new Date('2004-09-10'), price: 5, lastSeenAt: new Date() } });
    await db.providerEntityMap.create({ data: { provider: 'SPORTS_RU', contestId: f.price.contestId, providerSeason: f.scope.season,
      providerEntityType: 'FANTASY_PLAYER_PRICE', providerEntityId: conflict.id, internalEntityType: 'PLAYER', internalEntityId: String(f.ids[1]), status: 'MATCHED' } });
    await assert.rejects(applyProbableLineupTeamPlan(db, f.plan, new Date(), undefined, f.persist,
      tx => restoreSorareRosterMembers(tx, f.scope, [f.repair])), /corroboration changed/);
    await db.providerEntityMap.deleteMany({ where: { providerEntityId: conflict.id } });
    await db.fantasyPlayerPrice.delete({ where: { id: conflict.id } });
    await assert.rejects(applyProbableLineupTeamPlan(db, f.plan, new Date(), async (change, tx) => {
      await enqueueCurrentXiTeamsSnapshotRefresh(tx, change); throw new Error('rollback after queue');
    }, f.persist, tx => restoreSorareRosterMembers(tx, f.scope, [f.repair])), /rollback after queue/);
    const member = await db.teamPlayerSeason.findUnique({ where: { leagueId_season_teamId_playerId: { ...f.scope, playerId: f.ids[1] } } });
    assert.equal(member?.active, false);
    assert.equal(member?.isStarter, false);
    assert.equal(await db.teamPlayerSeason.count({ where: { ...f.scope, isStarter: true } }), 11);
    assert.deepEqual((await db.leagueSeasonTeam.findUnique({ where: { leagueId_season_teamId: f.scope } }))?.metadata, { retained: true });
    assert.equal(await db.fantasyPlayerPoolRefreshRequest.count({ where: { leagueId: f.scope.leagueId, season: f.scope.season } }), 0);
    assert.equal(await db.providerEntityMap.count({ where: { providerEntityId: f.repair.source.id } }), 0);
  } finally { await f.cleanup(); }
});

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
test('PostgreSQL: a missing cup XI can use only the last league match from the target season', { skip }, async () => {
  const f = await fixture(true);
  const { scope } = f;
  const now = new Date();
  const primary = { id: scope.teamId + 50n, leagueId: scope.leagueId + 2n, season: scope.season,
    homeTeamId: scope.teamId, matchDate: new Date(+now - 3600000), finished: true };
  const league = { ...primary, id: primary.id - 1n, leagueId: scope.leagueId, matchDate: new Date(+now - 86400000) };
  const earlier = { ...league, id: league.id - 1n, matchDate: new Date(+now - 2*86400000) };
  const xi = f.ids.slice(0,11).map((playerId,i) => ({ playerId, teamId: scope.teamId, started: true, position: i ? 'MID' : 'GK' }));
  const run = async (apply: boolean) => refreshLastPlayedClubXi(db, {
    ...scope, teamName: 'Test club', leagueName: 'Test league', checkedAt: now, apply, metadata: null,
    match: await loadLastPlayedClubMatch(db, scope.teamId, now),
    roster: await db.teamPlayerSeason.findMany({ where: scope, include: { player: { select: { id: true } } } })
  });
  try {
    await db.teamPlayerSeason.updateMany({ where: scope, data: { active: true } });
    await db.coreMatch.createMany({ data: [primary, league, earlier] });
    await db.matchPlayerStat.createMany({ data: [...xi.map(row => ({ ...row, matchId: earlier.id })),
      ...xi.slice(0,10).map(row => ({ ...row, matchId: league.id }))] });
    assert.equal((await run(true)).status,'INCOMPLETE_XI');
    await db.matchPlayerStat.create({data:{...xi[10],matchId:league.id}});
    const preview = await run(false);
    assert.equal(preview.basis,'COMPETITION');
    assert.equal(preview.matchId,String(league.id));
    assert.equal(preview.rejectedMatchId,String(primary.id));
    assert.equal(await db.fantasyPlayerPoolRefreshRequest.count({where:scope}),0);
    assert.equal((await run(true)).status,'APPLIED');
    const saved = await db.leagueSeasonTeam.findUniqueOrThrow({where:{leagueId_season_teamId:scope}});
    assert.equal(saved.startingXiSourceMatchId,league.id);
    const token = (await db.fantasyPlayerPoolRefreshRequest.findFirstOrThrow({where:scope})).requestToken;
    await db.matchPlayerStat.createMany({data:xi.map((row,i)=>({...row, playerId:i===10 ? f.ids[11]:row.playerId,matchId:primary.id}))});
    await db.teamPlayerSeason.updateMany({where:{...scope,playerId:f.ids[11]},data:{active:false}});
    const retry=await run(true);
    assert.equal(retry.status,'UNCHANGED');
    assert.equal(retry.rejectedReason,'ROSTER_MISMATCH');
    assert.equal((await db.fantasyPlayerPoolRefreshRequest.findFirstOrThrow({where:scope})).requestToken,token);
    await db.teamPlayerSeason.updateMany({where:{...scope,playerId:f.ids[11]},data:{active:true}});
    assert.equal((await run(true)).basis,'CLUB');
  } finally {
    await db.coreMatch.deleteMany({where:{id:{in:[primary.id,league.id,earlier.id]}}});
    await f.cleanup();
  }
});

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#freshness */
test('PostgreSQL: last played XI selects the newest finished match, respects forecasts, and publishes once', { skip }, async () => {
  const f = await fixture();
  const { scope } = f;
  const now = new Date();
  const latest = { id: scope.teamId + 50n, homeTeamId: scope.teamId, matchDate: new Date(now.getTime() - 86400000), finished: true };
  const older = { ...latest, id: latest.id - 1n, matchDate: new Date(now.getTime() - 2 * 86400000) };
  const cancelled = { ...latest, id: latest.id + 1n, matchDate: new Date(now.getTime() - 3600000), cancelled: true };
  const starters = f.ids.slice(0, 11).map((playerId, i) => ({
    playerId, teamId: scope.teamId, started: true, position: i === 0 ? 'Goalkeeper' : 'Midfielder'
  }));
  const teamWhere = { leagueId_season_teamId: scope };
  const apply = async (write: boolean) => refreshLastPlayedClubXi(db, {
    ...scope, teamName: 'Test club', leagueName: 'Test league', checkedAt: now, apply: write,
    metadata: null, // Simulate a plan made before a concurrent forecast publication.
    match: await loadLastPlayedClubMatch(db, scope.teamId, now),
    roster: await db.teamPlayerSeason.findMany({ where: scope, include: { player: { select: { id: true } } } })
  });
  try {
    await db.coreMatch.createMany({ data: [older, latest, cancelled] });
    await db.matchPlayerStat.createMany({ data: [
      ...starters.map(row => ({ ...row, matchId: older.id })),
      ...starters.slice(0, 10).map(row => ({ ...row, matchId: latest.id }))
    ] });
    const incomplete = await apply(true);
    assert.equal(incomplete.matchId, String(latest.id));
    assert.equal(incomplete.status, 'INCOMPLETE_XI');
    await db.matchPlayerStat.create({ data: { ...starters[10], matchId: latest.id } });
    assert.equal((await apply(true)).status, 'ROSTER_MISMATCH');
    await db.teamPlayerSeason.updateMany({ where: { ...scope, playerId: f.ids[1] }, data: { active: true } });

    await db.leagueSeasonTeam.update({ where: teamWhere, data: { metadata: { probableLineup: {
      source: 'SORAREINSIDE', sourceKickoff: new Date(now.getTime() + 86400000).toISOString()
    } } } });
    assert.equal((await apply(true)).status, 'UPCOMING_PREDICTION');
    assert.equal(await db.fantasyPlayerPoolRefreshRequest.count({ where: scope }), 0);

    await db.leagueSeasonTeam.update({ where: teamWhere, data: { metadata: { retained: true } } });
    assert.equal((await apply(false)).status, 'READY');
    assert.equal((await loadStartingXiRefreshes(db, scope))[0].startingXiRefreshedAt, null);
    assert.equal(await db.fantasyPlayerPoolRefreshRequest.count({ where: scope }), 0);
    assert.equal((await apply(true)).status, 'APPLIED');
    const flags = await db.teamPlayerSeason.findMany({ where: { ...scope, active: true, isStarter: true }, select: { playerId: true } });
    assert.deepEqual(new Set(flags.map(row => row.playerId)), new Set(starters.map(row => row.playerId)));
    const saved = await db.leagueSeasonTeam.findUniqueOrThrow({ where: teamWhere });
    const metadata = saved.metadata as { retained: boolean; probableLineup: { source: string; sourceFixtureId: string } };
    assert.equal(saved.startingXiSourceMatchId, latest.id);
    assert.equal(metadata.retained, true);
    assert.equal(metadata.probableLineup.source, 'FOTMOB_LAST_PLAYED');
    assert.equal(metadata.probableLineup.sourceFixtureId, String(latest.id));
    const queued = await db.fantasyPlayerPoolRefreshRequest.findFirstOrThrow({ where: scope });
    assert.equal((await apply(true)).status, 'UNCHANGED');
    const repeated = await db.leagueSeasonTeam.findUniqueOrThrow({ where: teamWhere });
    const verifiedAt = (repeated.metadata as { startingXiVerifiedAt: string }).startingXiVerifiedAt;
    assert.deepEqual(repeated.metadata, { ...metadata, startingXiVerifiedAt: verifiedAt });
    assert.deepEqual(repeated.startingXiChangedAt, saved.startingXiChangedAt);
    assert.equal((await loadStartingXiRefreshes(db, scope))[0].startingXiRefreshedAt?.toISOString(), verifiedAt);
    const repository = new CoreSeasonRosterRepository(db);
    await repository.upsertSeasonTeams([{ ...scope, active: true, metadata: { startingXiVerifiedAt: '2099-01-01T00:00:00Z' } }]);
    assert.equal((await loadStartingXiRefreshes(db, scope))[0].startingXiRefreshedAt?.toISOString(), verifiedAt);
    assert.equal((await db.fantasyPlayerPoolRefreshRequest.findFirstOrThrow({ where: scope })).requestToken, queued.requestToken);
  } finally {
    await db.coreMatch.deleteMany({ where: { id: { in: [older.id, latest.id, cancelled.id] } } });
    await f.cleanup();
  }
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
test('a confirmed price card is visible without forecasts and explicit exclusion survives a stale foreign key', { skip }, async () => {
  const f = await fixture();
  try {
    const contestId = f.price.contestId, id = String(f.ids[1]);
    const league = { ...f.scope, displayName: "Test" };
    const plan = (revision: string) => loadFantasySquadPlayerPoolLoadPlan(db, league, contestId, [id], [], revision);
    assert.deepEqual(await loadPricedSportsRoster(db, league, contestId), [id]);
    assert.deepEqual((await plan("one")).priorityPlayerIds, [id]);
    const cards = await loadFantasySquadPlayerPoolBaseBatch(db, league, contestId, [id, id]);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].playerId, id);
    assert.equal(cards[0].price, f.price.price);
    assert.equal(cards[0].predictedFp, null);
    await db.teamPlayerSeason.updateMany({ where: { ...f.scope, playerId: f.ids[1] }, data: { active: true } });
    await db.providerEntityMap.updateMany({
      where: { provider: "SPORTS_RU", contestId, providerEntityId: f.price.id },
      data: { status: "EXCLUDED", internalEntityId: null }
    });
    assert.deepEqual(await loadPricedSportsRoster(db, league, contestId), []);
    assert.deepEqual((await plan("two")).playerIds, []);
  } finally { await f.cleanup(); }
});
