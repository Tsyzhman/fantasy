// @spec spec://modules/machete/FEAT-011-sports-live#acceptance
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { registerLinkedProfiles, collectNextProfile, saveLiveLineups } from "./collector";
import { readSportsLive } from "./report";

const url = process.env.DATABASE_URL && new URL(process.env.DATABASE_URL);
const isolated = url && ["localhost", "127.0.0.1"].includes(url.hostname) && (
  /^live_qa_\d+$/.test(url.searchParams.get("schema") ?? "") || url.pathname === "/sports_live_test_ci"
);

test("persist overlapping neighbours, share match scores, resolve ownership by season, settle and read offline", { skip: !isolated }, async t => {
  const db = new PrismaClient();
  const season = randomUUID();
  const leagueId = BigInt(Date.now());
  let now = Date.now() + 2000;
  let finished = false;
  let retired = false;
  const round = { id:"991", name:"Round 1", startedAt:new Date(now - 3600_000).toISOString() };
  const labels = ["90001", "90002", "90003"];
  const profiles = labels.slice(0,2).map(id => season + id);
  const calls: string[] = [];
  t.mock.method(Date, "now", () => now);
  t.mock.method(global, "fetch", async (_input: unknown, init: RequestInit) => {
    const q: string = JSON.parse(String(init.body)).query;
    calls.push(q);
    let response: object;
    if (q.includes("userID:")) {
      const owner = q.includes(profiles[0]) ? 0 : 1;
      response = { squads: retired ? [] : [{id:labels[owner], name:"Team",seasonScoreInfo:{place:owner+1,placeDiff:0,totalPlaces:3},
        season:{id:season,tournament:{name:"Cup"}, info:{constraints:{totalPlayersCount:1}},
          tours:[{...round,status:finished?"FINISHED":"IN_PROGRESS"},{id:"992",name:"Round 2",status:"OPENED",startedAt:new Date(now+86_400_000).toISOString()}]}}] };
    } else if (q.includes("rating{")) {
      response = { rating:{squads:{list:labels.map((id,i)=>({squad:{id},scoreInfo:{place:i+1}}))}} };
    } else if (q.includes("squadTourInfo")) {
      response = Object.fromEntries([...q.matchAll(/(c\d+):squadTourInfo\(input:\{squadID:"(\d+)"/g)].map(([,alias,id]) => {
        const captain = id === labels[0];
        return [alias,{squad:{id},tour:{id:round.id},scoreInfo:{score:finished?(captain?12:6):0,placeAfterTour:2,placeAfterTourDiff:1},
          players:[{seasonPlayer:{id:"p",name:"P",role:"FORWARD",team:{name:"T"},statObject:{id:"stat-p"}},
            isCaptain:captain,isViceCaptain:false,isStarting:true,isPointsCount:true,playedMatchesTour:1,
            score:finished?(captain?12:6):0,tourScore:{score:finished?6:0},substitutePriority:null}]}];
      }));
    } else if (q.includes("matchPlayers(")) {
      const side = (id:string) => ({players:[{player:{id},gameStat:{points:5,fieldMinutes:60}}]});
      response = {season:{m0:{home:side("stat-p"),away:side("unowned")}}};
    } else {
      assert.match(q,/tour\(id:/);
      response = {tour:{id:round.id,season:{id:season},matches:[{id:"fixture",scheduledAt:round.startedAt,matchStatus:"LIVE"}]}};
    }
    return Response.json({data:{fantasyQueries:response}});
  });
  async function link(id:string) {
    await db.user.create({data:{email:id+"@example.invalid",externalProfiles:{create:{provider:"SPORTS_RU",providerUserId:id,profileUrl:"test"}}}});
    await registerLinkedProfiles(db);
    assert.ok(await collectNextProfile(db,new Date(now)));
  }
  try {
    await db.coreLeague.create({data:{id:leagueId,name:"QA cup"}});
    const contest = await db.fantasyContest.create({data:{leagueId,season:"qa",name:"QA cup",rules:{sportsRuSeasonId:season}}});
    await db.fantasyPlayerPrice.create({data:{contestId:contest.id,leagueId,season:"qa",providerPlayerId:"p",playerName:"P",normalizedName:"p",
      sourceKind:"test",sourceRowIndex:0,price:5,selectedByPercent:37}});
    await link(profiles[0]);
    const first = await readSportsLive(db,profiles[0],null);
    assert.equal(first.views.live,true);
    assert.equal(first.views.pastTours.length,0);
    assert.equal(first.views.upcoming,true);
    assert.equal(first.analysis?.sample,2);
    assert.equal(first.analysis.points,10);
    assert.equal(first.analysis.players[0].leagueOwnership,.37);
    await db.fantasyPlayerPrice.updateMany({where:{contestId:contest.id},data:{selectedByPercent:0}});
    assert.equal((await readSportsLive(db,profiles[0],null)).analysis?.players[0].leagueOwnership,0);
    await db.fantasyPlayerPrice.updateMany({where:{contestId:contest.id},data:{selectedByPercent:null}});
    assert.equal((await readSportsLive(db,profiles[0],null)).analysis?.players[0].leagueOwnership,null);
    await link(profiles[1]);
    assert.equal(await db.sportsLiveLineup.count({where:{seasonId:season}}),3);
    assert.equal(calls.filter(q=>q.includes("matchPlayers(")).length,1);
    assert.equal(await collectNextProfile(db,new Date(now)),false);
    const peer = await readSportsLive(db,profiles[1],null);
    assert.equal(peer.analysis?.players[0].eo,1.5);
    assert.equal((await readSportsLive(db,profiles[0],labels[1])).analysis,null);
    finished = true; now += 121_000;
    await collectNextProfile(db,new Date(now));
    await collectNextProfile(db,new Date(now));
    assert.equal(await db.sportsLiveCohort.count({where:{seasonId:season,settled:true}}),2);
    // A settled cohort from the twenty-neighbour release upgrades in place and reuses final lineups.
    await db.sportsLiveCohort.updateMany({where:{seasonId:season},data:{windowTotal:null,target:20}});
    now += 360_000;
    const batchCount = calls.filter(q=>q.includes("squadTourInfo")).length;
    await collectNextProfile(db,new Date(now));
    await collectNextProfile(db,new Date(now));
    assert.equal(await db.sportsLiveCohort.count({where:{seasonId:season,windowTotal:3,target:2,settled:true}}),2);
    assert.equal(calls.filter(q=>q.includes("squadTourInfo")).length,batchCount);
    const before = calls.length;
    const final = await readSportsLive(db,profiles[0],null,round.id);
    assert.equal(final.analysis?.points,12);
    assert.equal(final.finished,true);
    assert.equal(final.views.pastTours[0].tourId,round.id);
    assert.equal(final.views.upcoming,true);
    assert.equal(final.views.live,false);
    assert.equal(final.nextTour?.id,"992");
    assert.equal(final.nextTour?.finalBasis,true);
    assert.equal(final.analysis?.outlookCompared,2);
    assert.equal(final.analysis?.players[0].outlook?.eo,1);
    assert.equal(final.rank,2);
    assert.equal(calls.length,before);
    retired = true; now += 360_000;
    await collectNextProfile(db,new Date(now));
    await collectNextProfile(db,new Date(now));
    assert.equal((await readSportsLive(db,profiles[0],null)).analysis?.points,12);
    assert.equal(calls.slice(before).filter(q=>q.includes("squadTourInfo")).length,0);
  } finally {
    await db.sportsLiveRoundScore.deleteMany({where:{seasonId:season}});
    await db.sportsLiveLineup.deleteMany({where:{seasonId:season}});
    await db.sportsLiveCohort.deleteMany({where:{seasonId:season}});
    await db.sportsLiveProfile.deleteMany({where:{id:{in:profiles}}});
    await db.user.deleteMany({where:{email:{in:profiles.map(id=>id+"@example.invalid")}}});
    await db.coreLeague.deleteMany({where:{id:leagueId}});
    await db.$disconnect();
  }
});

// @spec spec://modules/machete/FEAT-011-sports-live#data
test("live batch deduplicates IDs, advances checks and refuses stale or post-final corrections", { skip: !isolated }, async () => {
  const db = new PrismaClient();
  const key = { seasonId: randomUUID(), tourId: "1", squadId: "2" };
  const sibling = { ...key, tourId: "2" };
  const row = { ...key, data: { id: "2", points: 10 } as Parameters<typeof saveLiveLineups>[1][number]["data"],
    observedAt: new Date(5000), final: false };
  const read = () => db.sportsLiveLineup.findUniqueOrThrow({ where: { seasonId_tourId_squadId: key } });
  try {
    await saveLiveLineups(db, [row, row, { ...row, ...sibling }]);
    assert.equal(await db.sportsLiveLineup.count({ where: { seasonId: key.seasonId } }), 2);
    await saveLiveLineups(db, [{ ...row, observedAt: new Date(6000) }]);
    assert.equal(+(await read()).observedAt, 6000);
    await saveLiveLineups(db, [{ ...row, final: true }]);
    assert.equal((await read()).final, false);
    await saveLiveLineups(db, [{ ...row, final: true, observedAt: new Date(7000), data: { ...row.data, points: 12 } }]);
    await saveLiveLineups(db, [{ ...row, observedAt: new Date(8000) }]);
    assert.deepEqual((await read()).data, { id: "2", points: 12 });
    assert.equal(+(await read()).observedAt, 7000);
    assert.deepEqual((await db.sportsLiveLineup.findUniqueOrThrow({ where: { seasonId_tourId_squadId: sibling } })).data, row.data);
  } finally {
    await db.sportsLiveLineup.deleteMany({ where: { seasonId: key.seasonId } });
    await db.$disconnect();
  }
});
