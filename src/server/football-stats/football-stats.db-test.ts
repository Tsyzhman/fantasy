/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import test, { after } from "node:test";
import { GET as leagues } from "@/app/api/leagues/route";
import { GET as calendar } from "@/app/api/leagues/[leagueId]/matches/route";
import { GET as round } from "@/app/api/leagues/[leagueId]/stats/route";
import { GET as match } from "@/app/api/matches/[matchId]/stats/route";
import { GET as history } from "@/app/api/players/[snapshotId]/stats/route";
import { persist_match_payload } from "@/core_data/ingestion";
import { prisma } from "@/lib/db";
import { createAgentKey, revokeAgentKey } from "@/server/agent-api/keys";
import { storeHistoricDetail } from "./history";

after(() => prisma.$disconnect());

test("REST reads the full retained protocol by FotMob IDs with separate scope, no cache and stable pages",
  { skip: !process.env.DATABASE_URL }, async t => {
  const league = randomInt(11000000, 20000000);
  const mid = league + 1, home = league + 2, away = league + 3, player = league + 4, keeper = league + 5;
  const season = "2026/2027", leagueId = String(league);
  const owner = await prisma.user.create({ data: { email: `stats-${randomUUID()}@example.invalid` } });
  t.after(async () => {
    await prisma.user.delete({ where: { id: owner.id } });
    await prisma.coreMatch.deleteMany({ where: { leagueId: BigInt(league) } });
    await prisma.coreLeague.deleteMany({ where: { id: BigInt(league) } });
    await prisma.coreTeam.deleteMany({ where: { id: { in: [BigInt(home), BigInt(away)] } } });
    await prisma.corePlayer.deleteMany({ where: { id: { in: [BigInt(player), BigInt(keeper)] } } });
  });
  const key = (scope: string) => createAgentKey(owner.id, {
    name: "Reader", scopes: [scope], expiresAt: new Date(Date.now() + 120000).toISOString()
  });
  const stats = await key("stats:read"), other = await key("squads:read");
  const get = (url = "", secret = stats.secret) => new Request("https://example.test/api/" + url, {
    headers: { authorization: `Bearer ${secret}` }
  });
  const params = <T>(values: T) => ({ params: Promise.resolve(values) });
  const byId = params({ matchId: String(mid) }), scope = params({ leagueId });
  assert.equal((await match(get("", other.secret), byId)).status, 403);
  assert.equal((await match(get("", "bad"), byId)).status, 401);
  assert.equal((await match(get(), params({ matchId: "-1" }))).status, 400);
  assert.equal((await match(get(), params({ matchId: "9007199254740992" }))).status, 400);
  assert.equal((await match(get("?matchId=22"), byId)).status, 400);
  assert.equal((await match(get(), byId)).status, 404);
  assert.equal((await calendar(get("?round=1&round=1"), scope)).status, 400);
  assert.equal((await round(get("?limit=21"), scope)).status, 400);

  const page = {
    general: { matchId: mid, leagueId: league, leagueRoundName: "3", homeTeam: { id: home }, awayTeam: { id: away } },
    header: { teams: [{ id: home, name: "North", score: 1 }, { id: away, name: "South", score: 0 }],
      status: { started: true, finished: true, utcTime: "2026-09-10T12:00:00Z" } },
    content: { playerStats: {
      [player]: { id: player, name: "Player", teamId: home, optaId: "6789", stats: [{ stats: {
        "Accurate passes": { key: "accurate_passes", stat: { value: 52, total: 56 } },
        "Minutes played": { key: "minutes_played", stat: { value: 76 } },
        "Expected goals (xG)": { key: "expected_goals", stat: { value: 0.21 } },
        "Expected goals on target": { key: "expected_goals_on_target_variant", stat: { value: 0.16 } },
        "Expected assists": { key: "expected_assists", stat: { value: 0.1 } },
        "New key": { key: "new_metric", stat: { value: 0, total: 5 } }
      } }] },
      [keeper]: { id: keeper, name: "Keeper", teamId: away, isGoalkeeper: true, stats: [{ stats: {
        Saves: { key: "saves", stat: { value: 0 } },
        "xGOT faced": { key: "expected_goals_on_target_faced", stat: { value: 0.04 } }
      } }] }
    } }
  };
  for (let i = 0; i < 2; i++) await persist_match_payload(prisma, page, { season, leagueId: BigInt(league) });
  assert.equal(await prisma.rawMatchPayload.count({ where: { matchId: BigInt(mid) } }), 0);
  assert.equal(await prisma.matchPlayerDetail.count({ where: { matchId: BigInt(mid) } }), 1);
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL TIME ZONE 'Europe/Moscow'`;
    const saved = await tx.coreMatch.findUniqueOrThrow({ where: { id: BigInt(mid) } });
    const incoming = { matchId: saved.id, players: {}, finished: true, round: "other" };
    assert.equal(await storeHistoricDetail(tx, { ...saved, updatedAt: new Date(+saved.updatedAt - 1) }, incoming), null);
    const retained = await storeHistoricDetail(tx, saved, incoming);
    assert.equal(retained?.round, "3");
  });
  await prisma.leagueSeason.update({ where: { leagueId_season: { leagueId: BigInt(league), season } }, data: { isCurrent: true } });
  await prisma.coreMatch.update({ where: { id: BigInt(mid) }, data: { homeScore: null, awayScore: null } });
  for (const [teamId, goals] of [[BigInt(home), 1], [BigInt(away), 0]] as const) {
    const ids = { matchId: BigInt(mid), teamId };
    await prisma.matchTeamStat.upsert({ where: { matchId_teamId: ids }, create: { ...ids, goals }, update: { goals } });
  }
  const create = (offset: number, status: string) => prisma.coreMatch.create({
    data: { id: BigInt(mid + offset), leagueId: BigInt(league), season, round: "4", status,
      ...(status === "LIVE" ? { started: true, playerStats: { create: { playerId: BigInt(player), minutes: 0 } } } : {}) }
  });
  await create(10, "SCHEDULED");
  await create(11, "DUPLICATE_FIXTURE");
  await create(12, "LIVE");
  const catalog = await (await leagues(get(), params({}))).json();
  assert.ok(catalog.leagues.some((l: { leagueId: number }) => l.leagueId === league));
  const schedule = await (await calendar(get(), scope)).json();
  assert.equal(schedule.matches.length, 3);
  assert.equal(schedule.matches[0].roundNumber, 3);
  assert.equal(schedule.matches[0].finished, true);
  assert.equal(schedule.matches[0].homeTeam.score, 1);
  assert.equal(schedule.matches[0].awayTeam.score, 0);
  // The archived shot map can credit the own goal to the shooter.
  await prisma.matchEvent.create({ data: {
    matchId: BigInt(mid), teamId: BigInt(away), playerId: BigInt(player), isGoal: true, isOwnGoal: true
  } });
  const corrected = await (await calendar(get(), scope)).json();
  assert.equal(corrected.matches[0].homeTeam.score, 0);
  assert.equal(corrected.matches[0].awayTeam.score, 1);
  assert.equal(schedule.matches[0].hasDetailedStats, true);
  assert.equal((await calendar(get("?season=2025%2F2026"), scope)).status, 404);
  const response = await match(get(), byId);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = await response.json();
  assert.equal(body.coverage, "detailed");
  assert.equal(body.match.awayTeam.score, 1);
  assert.equal(body.match.homeTeam.score, 0);
  assert.equal(body.players.length, 2);
  const [p, gk] = body.players;
  assert.equal(p.playerId, player);
  assert.equal(p.optaId, "6789");
  assert.deepEqual([p.stats.xg, p.stats.xgot, p.stats.xa], [0.21, 0.16, 0.1]);
  assert.equal(p.stats.accurate_passes_ratio, 52 / 56);
  assert.equal(p.stats.passes_total, 56);
  assert.equal(p.stats.team_xa, 0.1);
  assert.equal(p.stats.touches, null);
  assert.equal(p.rawStats.new_metric.value, 0);
  assert.equal(gk.stats.saves, 0);
  assert.equal(gk.stats.xgot_faced, 0.04);
  const future = await (await match(get(), params({ matchId: String(mid + 10) }))).json();
  assert.equal(future.coverage, "none");
  assert.deepEqual(future.players, []);
  const singleRound = await (await round(get("?round=3&season=2026%2F2027"), scope)).json();
  assert.deepEqual(singleRound.matches, [body]);
  const first = await (await round(get("?limit=1"), scope)).json();
  assert.equal(first.nextCursor, String(mid));
  const next = await (await round(get("?cursor=" + first.nextCursor), scope)).json();
  assert.equal(next.nextCursor, null);
  assert.equal(next.matches[0].match.matchId, mid + 12);
  assert.equal(next.matches[0].coverage, "basic");
  assert.equal(next.matches[0].players[0].stats.minutes_played, 0);
  const result = await (await history(get("?leagueId=" + leagueId), params({ snapshotId: String(keeper) }))).json();
  assert.deepEqual(result.matches[0].players, [gk]);
  await revokeAgentKey(owner.id, stats.key.id);
  assert.equal((await match(get(), byId)).status, 401);
});
