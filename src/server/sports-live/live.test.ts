// @spec spec://modules/machete/FEAT-011-sports-live#impact
import assert from "node:assert/strict";
import test from "node:test";
import { analyzeRound, roundPoints, type Pick, type RoundSquad } from "./impact";
import { neighbours, readBatch, readTeams, normalizeSquad, rankPages, selectRounds } from "./provider";

function pick(id: string, extra: Partial<Pick> = {}): Pick {
  return { id, name: id, role: "FORWARD", club: "", starting: true, counted: true, captain: false, vice: false,
    played: 1, base: 4, score: 4, priority: null, ...extra };
}
function squad(id: string, before: number | null, picks: Pick[], points = roundPoints(picks, null)): RoundSquad {
  return { id, before, points, picks };
}

test("captain and bench weights, ties and ranks attributable to a haul", () => {
  const own = squad("me", 100, [pick("A"), pick("B", { starting:false, counted:false })]);
  const captain = squad("ahead", 101, [pick("B"), pick("C", { captain:true, score:8 })]);
  const bench = squad("behind", 100, [pick("B", { starting:false, counted:false }), pick("D", { base:0, score:0 })]);
  const report = analyzeRound(own, [own, captain, captain, bench, squad("partial", 1, [])], true);
  assert.equal(report.sample, 2);
  assert.equal(report.movement, 0);
  const a = report.players.find(p => p.id === "A")!;
  assert.equal(a.impact, 4);
  const b = report.players.find(p => p.id === "B")!;
  assert.deepEqual([b.ownership, b.eo, b.impact], [1, 0.5, -2]);
  assert.equal(report.players.find(p => p.id === "C")!.impact, -4);
  const chased = analyzeRound(own, [squad("rival", 102, [pick("B", { base:0, score:0 }), pick("C", { base:0, score:0 })])], true);
  assert.equal(chased.movement, 1);
  assert.equal(chased.players.find(p => p.id === "A")!.places, 1);
});

test("negative doubled score, promoted vice, pending and uncounted subs", () => {
  const own = squad("me", null, [pick("C", { base:-2, score:-4, vice:true }), pick("S", { starting:false, counted:true })]);
  const other = squad("peer", 100, [pick("C", { base:-2, score:-2 }), pick("D")]);
  const view = analyzeRound(own,[other],true);
  assert.equal(view.movement,null);
  assert.equal(view.players[0].impact,-2);
  assert.equal(view.players[1].impact,4);
  const pending = pick("P", { played:0, counted:false, score:null, base:null, captain:true });
  const live = analyzeRound(squad("me",0,[pending]), [squad("peer",0,[pick("X")])],false);
  assert.equal(live.players[0].impact,null);
  assert.equal(live.players[0].perPoint,2);
  assert.equal(roundPoints([pick("X",{score:null})],null),null);
  assert.equal(roundPoints([pending],0),0);
  assert.equal(analyzeRound(own,[],true).players[0].eo,null);
});

test("conflicting revisions withhold impact; ties share a place", () => {
  const own = squad("me", 100, [pick("A")]);
  const peer = squad("other", 101, [pick("A", { base:3, score:3 })]);
  const view = analyzeRound(own,[peer],true);
  assert.equal(view.players[0].impact,null);
  assert.equal(view.players[0].places,null);
  assert.equal(view.movement,1);
});

// @spec spec://modules/machete/FEAT-011-sports-live#source
test("round publication and page bounds for leaders, midfield and tail", () => {
  const t = {id:"2",name:"GW2",status:"IN_PROGRESS",startedAt:"2026-12-01T10:00:00Z"};
  const now = Date.parse(t.startedAt);
  assert.equal(selectRounds([t],now+29*60_000),null);
  assert.equal(selectRounds([{...t,status:"OPENED"}],now+40*60_000),null);
  assert.equal(selectRounds([t],now+30*60_000)?.tour.id,"2");
  assert.deepEqual(rankPages(1,100),[1,2,3]);
  assert.deepEqual(rankPages(51,100),[5,6,7]);
  assert.deepEqual(rankPages(99,100),[8,9,10]);
  assert.deepEqual(rankPages(2,3),[1]);
  assert.deepEqual(rankPages(0,0),[]);
});

test("round squad rejects a different team, tour or repeated player", () => {
  const p = {seasonPlayer:{id:"A",name:"A",role:"DEFENDER",team:{name:"T"}}, isStarting:true,isPointsCount:true,isCaptain:false,
    isViceCaptain:false,playedMatchesTour:1,score:2,tourScore:{score:2},substitutePriority:null};
  const info = {squad:{id:"me"},tour:{id:"1"},scoreInfo:null,players:[p,p]};
  assert.equal(normalizeSquad("me","1",2,info,0),null);
  assert.equal(normalizeSquad("me","2",2,info,0),null);
  assert.equal(normalizeSquad("wrong","1",2,info,0),null);
});

test("same profile requests share a load even when the profile has no squads", async () => {
  const original = global.fetch;
  let requests = 0;
  global.fetch = async () => {
    requests++;
    return Response.json({data:{fantasyQueries:{squads:[]}}});
  };
  try {
    const reports = await Promise.all([readTeams("10001"),readTeams("10001")]);
    assert.equal(requests,1);
    assert.ok(reports.every(r => !r.length));
  } finally {global.fetch = original;}
});

test("in-progress cup reads only published rounds and reuses shared squads across profiles", async () => {
  const original = global.fetch;
  const calls: string[] = [];
  const season = { id:"cup-test", tournament:{name:"Cup"}, info:{constraints:{totalPlayersCount:1}},
    tours:[{id:"now",name:"Final",status:"IN_PROGRESS",startedAt:"2026-12-01T10:00:00Z"},
      {id:"next",name:"Future",status:"OPENED",startedAt:"2026-12-10T10:00:00Z"}] };
  global.fetch = async (_url, init) => {
    const q: string = JSON.parse(String(init?.body)).query;
    calls.push(q);
    let data: object;
    if (q.includes("userID:")) {
      const id = q.includes('"10101"') ? "a" : "b";
      data = {squads:[{id, name:id, season, seasonScoreInfo:{place:1,placeDiff:0,totalPlaces:3}}]};
    } else if (q.includes("entityType:SEASON")) {
      data = {rating:{squads:{list:["a","b","b","c"].map((id,i)=>({squad:{id},scoreInfo:{place:i+1}}))}}};
    } else {
      const rows = [...q.matchAll(/(c\d+):squadTourInfo\(input:\{squadID:"([abc])",tourID:"now"/g)];
      assert.ok(rows.length);
      data = Object.fromEntries(rows.map(([,alias,id])=>[alias, {squad:{id},tour:{id:"now"},scoreInfo:{score:0},
        players:[{seasonPlayer:{id:"p",name:"P",role:"FORWARD",team:{name:"T"}},isStarting:true,isPointsCount:true,isCaptain:id==="a",
          isViceCaptain:false,playedMatchesTour:1,score:id==="a"?10:5,tourScore:{score:5},substitutePriority:null}]}]));
    }
    return Response.json({data:{fantasyQueries:data}});
  };
  try {
    const now = Date.parse("2026-12-01T11:00:00Z");
    async function read(profile: string) {
      const [team] = await readTeams(profile);
      const rounds = selectRounds(team.season.tours, now)!;
      const fetchBatch = (ids: string[]) => readBatch(team.season.id, 1, rounds.tour, null, ids);
      const [own] = await fetchBatch([team.id]);
      const others = await fetchBatch(await neighbours(team));
      return { finished: false, analysis: analyzeRound(own!, others.filter((s): s is RoundSquad => !!s), false) };
    }
    const first = await read("10101");
    assert.equal(first.finished,false);
    assert.equal(first.analysis?.sample,2);
    assert.equal(first.analysis?.points,10);
    assert.equal(first.analysis.players[0].impact,5);
    const second = await read("10102");
    assert.equal(second.analysis?.players[0].eo,1.5);
    assert.equal(second.analysis.players[0].impact,-2.5);
    assert.equal(second.analysis.movement,-1);
    assert.equal(calls.filter(q => q.includes("squadTourInfo")).length,2);
    assert.ok(calls.every(q=>!q.includes('tourID:"next"')));
  } finally {global.fetch = original;}
});
