// @spec spec://modules/machete/FEAT-011-sports-live#impact
import assert from "node:assert/strict";
import test from "node:test";
import { analyzeRound, projectNextRound, roundPoints, type Pick, type RoundSquad } from "./impact";
import { neighbourTarget, neighbours, readBatch, readTeams, normalizeSquad, rankPages, selectRounds } from "./provider";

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

test("one extra player point uses current gaps, equal ranks and both captain multipliers", () => {
  const own = squad("me", 100, [pick("A"), pick("B", {counted:false})], 0);
  const ahead = squad("a",101,[pick("X"),pick("Y")],0);
  const tied = squad("b",100,[pick("A",{captain:true,score:8}),pick("Z")],0);
  const behind = squad("c",99,[pick("B",{captain:true,score:8}),pick("Z")],0);
  const view = analyzeRound(own,[ahead,tied,behind],false);
  // A catches the manager one point ahead but the tied captain moves ahead. B loses one place.
  assert.equal(view.players.find(p=>p.id==="A")?.nextPointPlaces,0);
  assert.equal(view.players.find(p=>p.id==="B")?.nextPointPlaces,-1);
  assert.equal(analyzeRound(own,[ahead],false).players.find(p=>p.id==="A")?.nextPointPlaces,1);
  assert.equal(analyzeRound(own,[{...ahead,before:null}],false).players[0].nextPointPlaces,null);
});

test("next round uses season gaps, starting captains and separate unowned haul scenarios", () => {
  const me = {...squad("me",95,[pick("A",{captain:true}),pick("B",{starting:false,counted:true})]),seasonTotal:100};
  const rivals = [
    {...squad("one",100,[pick("D",{captain:true}),pick("B")]),seasonTotal:101},
    {...squad("two",90,[pick("D",{captain:true}),pick("A")]),seasonTotal:96},
    {...squad("three",80,[pick("D"),pick("B",{starting:false,counted:true})]),seasonTotal:90}
  ];
  const outlook = projectNextRound(me,[me,...rivals,rivals[1]],true);
  assert.equal(outlook.compared,3);
  assert.deepEqual(outlook.players.get("A")?.places,{1:1});
  assert.deepEqual(outlook.players.get("D")?.places,{1:0});
  assert.equal(outlook.players.get("D")?.eo,5/3);
  assert.equal(outlook.players.get("B")?.perPoint,-1/3);
  assert.equal(projectNextRound({...me,seasonTotal:null,before:null},rivals,true).players.get("D")?.places,null);
});

test("fractional ranks interpolate each direction while preserving real crossings", () => {
  const own = squad("me", 100, [pick("A", {base:1, score:1})]);
  const zero = (id: string) => pick(id, {base:0, score:0});
  const ahead = squad("ahead",105,[zero("X")]);
  const behind = squad("behind",98,[zero("B")]);
  const rows = analyzeRound(own, [ahead,behind], true).players;
  const a = rows.find(p => p.id === "A")!;
  assert.deepEqual([a.places,a.estimatedPlaces,a.nextPointPlaces,a.estimatedNextPointPlaces],[0,0.2,0,0.25]);
  const projected = projectNextRound(own, [ahead,behind], true).players;
  assert.equal(projected.get("A")?.estimatedPlaces,0.25);
  assert.equal(projected.get("B")?.estimatedPlaces,-0.25);
  assert.equal(projected.get("X")?.estimatedPlaces,0);
  assert.equal(projectNextRound(own, [], true).players.get("A")?.estimatedPlaces,null);
  assert.equal(analyzeRound(own, [], true).players[0].estimatedPlaces,null);

  const tied = {...ahead,id:"another"};
  assert.equal(projectNextRound(own,[ahead,tied],true).players.get("A")?.estimatedPlaces,0.5);
  const captain = squad("me",100,[pick("A",{base:1,score:2,captain:true})]);
  assert.equal(projectNextRound(captain,[ahead],true).players.get("A")?.estimatedPlaces,0.5);
  const identical = {...own,id:"same",before:104};
  assert.equal(projectNextRound(own,[identical],true).players.get("A")?.estimatedPlaces,0);

  const haul = squad("me",100,[pick("A",{base:4,score:4})]);
  const midway = analyzeRound(haul,[{...ahead,before:102}, {...tied,before:106}],true).players[0];
  assert.deepEqual([midway.places,midway.estimatedPlaces],[1,1.5]);
  const negative = squad("me",100,[pick("A",{base:-1,score:-1})]);
  const loss = analyzeRound(negative,[{...behind,before:97}],true).players[0];
  assert.deepEqual([loss.places,loss.estimatedPlaces],[0,-0.25]);
});

test("forecast slot variants match a recalculated squad and keep opponents fixed", () => {
  const own = squad("me",100,[pick("A"),pick("B",{starting:false})],0);
  const ahead = squad("ahead",104,[pick("X"),pick("B")],0);
  const behind = squad("behind",97,[pick("Y"),pick("A",{captain:true})],0);
  const rivals = [ahead,behind];
  const baseline = projectNextRound(own,rivals,true);
  for(const [id, starter, captain] of [["A",false,false],["B",true,false],["B",true,true]] as const) {
    const changed = {...own,picks:own.picks.map(p=>p.id===id?{...p,starting:starter,captain}:p)};
    const adjusted = projectNextRound(changed,rivals,true).players.get(id)!;
    const variant = baseline.players.get(id)!.byWeight![starter ? (captain ? 2 : 1) : 0];
    assert.deepEqual(variant,{places:adjusted.places,estimatedPlaces:adjusted.estimatedPlaces});
    assert.equal(baseline.players.get(id)?.eo,adjusted.eo);
  }
  assert.equal(baseline.players.get("X")?.byWeight,null);
  assert.equal(projectNextRound(own,[],true).players.get("A")!.byWeight![2].estimatedPlaces,null);
});

test("two percent across both sides, including rank 30 and either end of a large field", async t => {
  assert.deepEqual([0,1,2,3,100,150,10000,19906].map(neighbourTarget),[0,0,1,2,2,3,200,398]);
  const total=10000;
  let active=0, peak=0;
  t.mock.method(global,"fetch",async (_url:unknown,init:RequestInit) => {
    const query=JSON.parse(String(init.body)).query as string;
    const page=Number(query.match(/pageNum:(\d+)/)?.[1]);
    active++; peak=Math.max(peak,active);
    await new Promise(resolve=>setTimeout(resolve,1)); active--;
    const list=Array.from({length:10},(_,i)=>{const place=(page-1)*10+i+1;return {squad:{id:String(place)},scoreInfo:{place}};});
    return Response.json({data:{fantasyQueries:{rating:{squads:{list}}}}});
  });
  for (const [rank,upper,lower] of [[30,29,171],[5000,100,100],[9998,198,2],[1,0,200]]) {
    const peers=await neighbours({id:String(rank),name:"Test",seasonScoreInfo:{place:rank,totalPlaces:total,placeDiff:0},
      season:{id:"window-qa",tournament:{name:"Cup"},info:{constraints:{totalPlayersCount:15}},tours:[]}});
    assert.equal(new Set(peers).size,200);
    assert.equal(peers.filter(p=>Number(p)<rank).length,upper);
    assert.equal(peers.filter(p=>Number(p)>rank).length,lower);
  }
  assert.ok(peak <= 3);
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
  assert.deepEqual(rankPages(1,100),[1]);
  assert.deepEqual(rankPages(51,100),[5,6]);
  assert.deepEqual(rankPages(99,100),[10]);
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

test("finished lineups omit match IDs and live retries omit them only for the affected squad", async t => {
  const calls:string[] = [];
  t.mock.method(global,"fetch",async (_url:unknown,init:RequestInit) => {
    const q=JSON.parse(String(init.body)).query as string; calls.push(q);
    if (calls.length===1) return Response.json({errors:[{message:'graphql: got nil for non-null "statPlayer"',path:["fantasyQueries","c1","players",0,"seasonPlayer","statObject"]}]});
    return Response.json({data:{fantasyQueries:{c0:null,c1:null}}});
  });
  await readBatch("missing-stat-qa",15,{id:"r1",status:"IN_PROGRESS"},null,["1001","1002"]);
  assert.equal(calls.length,2);
  assert.match(calls[0].split("c1:")[1],/statObject/);
  assert.match(calls[1].split("c1:")[0],/statObject/);
  assert.doesNotMatch(calls[1].split("c1:")[1],/statObject/);
  await readBatch("missing-stat-qa",15,{id:"r1",status:"FINISHED"},null,["1001","1002"]);
  assert.equal(calls.length,3);
  assert.doesNotMatch(calls[2],/statObject/);
  assert.match(calls[2],/pointsAfterTour/);
});
