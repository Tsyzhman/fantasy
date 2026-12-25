/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#freshness */
import { LineupsNotPublishedError } from "./probable-lineup-parsers";
import { PROBABLE_LINEUP_SOURCE_DEFINITIONS as lineupSources } from "./probable-lineup-sync";
import assert from "node:assert/strict";
import { activeForecast, hasUpcomingLineup } from "./sorareinside-protection";
import test from "node:test";

import type { PrismaClient } from "@prisma/client";

import {
  assertCompleteProbableLineupPage,
  FANTASY_COACH_LIGUE_1_API_URL,
  LIGAINSIDER_BUNDESLIGA_URL,
  normalizeLineupIdentity,
  parseFantasyCoachAvailableGameweeks,
  parseFantasyCoachLigue1Lineups,
  parseFantasyFootballScoutLineups,
  parseGazzettaProbableLineups,
  parseLigaInsiderTeamDirectory,
  parseLigaInsiderTeamLineup,
  ProbableLineupParseError,
  type ProbableLineupPlayer
} from "./probable-lineup-parsers";
import {
  applyProbableLineupTeamPlan,
  bindUpcomingFixtures,
  buildProbableLineupSyncPlan,
  fetchProbableLineupPage,
  probableLineupPlayerScore,
  probableLineupTeamScore,
  resolveProbableLineupPlayer,
  validateRemainingSerieARound,
  type ProbableLineupSourceDefinition,
  type ProbableLineupTeamPlan,
  type ProbableLineupRosterPlayer
} from "./probable-lineup-sync";

test("Fantasy Football Scout parser isolates team blocks and extracts official player codes", () => {
  const html = `<script>malformed advertising markup<div></script>
    <div class="ffs-team-news"><ol class="news">
      ${ffsTeamHtml("ars", "Arsenal", "Coventry City (H)", "4-3-3")}
    </ol></div>`;
  const page = parseFantasyFootballScoutLineups(html);

  assertCompleteProbableLineupPage(page, { expectedTeams: 1 });
  assert.equal(page.lineups[0]?.teamName, "Arsenal");
  assert.equal(page.lineups[0]?.formation, "4-3-3");
  assert.equal(page.lineups[0]?.opponentName, "Coventry City");
  assert.equal(page.lineups[0]?.venue, "HOME");
  assert.deepEqual(page.lineups[0]?.players[0], {
    name: "Raya Martin",
    fullName: "David Raya Martin",
    providerCode: "154561",
    shirtNumber: null
  });
});

test("Gazzetta parser extracts both formations, lineups, shirt numbers and entities", () => {
  const page = parseGazzettaProbableLineups(gazzettaMatchHtml());

  assertCompleteProbableLineupPage(page, { expectedTeams: 2 });
  assert.deepEqual(page.lineups.map((lineup) => [lineup.teamName, lineup.formation, lineup.venue]), [
    ["Lecce", "4-3-3", "HOME"],
    ["Roma", "3-4-1-2", "AWAY"]
  ]);
  assert.deepEqual(page.lineups[0]?.players[0], {
    name: "N'Dri",
    fullName: null,
    providerCode: null,
    shirtNumber: 11
  });
  assert.equal(page.lineups[1]?.sourceFixtureId, "2638137");
});

test("LigaInsider directory deduplicates desktop/mobile menus and keeps per-team URLs", () => {
  const menu = `<div class="icon_holder"><a href="/rb-leipzig/1311/"><img alt="RB Leipzig"></a>
    <a href="/eintracht-frankfurt/3/"><img alt="Eintracht Frankfurt"></a></div>`;
  const teams = parseLigaInsiderTeamDirectory(`${menu}${menu}`);

  assert.deepEqual(teams, [
    { teamName: "RB Leipzig", sourceTeamCode: "1311", sourceUrl: "https://www.ligainsider.de/rb-leipzig/1311/" },
    { teamName: "Eintracht Frankfurt", sourceTeamCode: "3", sourceUrl: "https://www.ligainsider.de/eintracht-frankfurt/3/" }
  ]);
});

test("LigaInsider team parser selects the visible player, excludes alternatives and derives formation", () => {
  const lineup = parseLigaInsiderTeamLineup(ligaInsiderTeamHtml("Eintracht Frankfurt", 3, true), {
    teamName: "Eintracht Frankfurt",
    sourceTeamCode: "3",
    sourceUrl: "https://www.ligainsider.de/eintracht-frankfurt/3/"
  });

  assertCompleteProbableLineupPage({
    source: "LIGAINSIDER",
    sourceUrl: LIGAINSIDER_BUNDESLIGA_URL,
    lineups: [lineup]
  }, { expectedTeams: 1 });
  assert.equal(lineup.formation, "4-2-3-1");
  assert.equal(lineup.opponentName, "1. FC Union Berlin");
  assert.deepEqual(lineup.players[0], {
    name: "Kauã S.",
    fullName: "Kaua Santos",
    providerCode: "36306",
    shirtNumber: null
  });
  assert.equal(lineup.players.some((player) => player.providerCode === "99999"), false);
});

test("Fantasy Coach parser selects primary players and records the source gameweek", () => {
  const sourceUrl = `${FANTASY_COACH_LIGUE_1_API_URL}?journee=2`;
  const page = parseFantasyCoachLigue1Lineups(fantasyCoachPayload(), 2, sourceUrl);

  assertCompleteProbableLineupPage(page, { expectedTeams: 18 });
  assert.equal(page.lineups.length, 18);
  assert.equal(page.lineups[0]?.source, "FANTASY_COACH_LIGUE_1");
  assert.equal(page.lineups[0]?.sourceFixtureId, "journee-2");
  assert.equal(page.lineups[0]?.sourceUpdatedText, "Journée 2");
  assert.equal(page.lineups[0]?.players[1]?.name, "El Ouazzani");
  assert.equal(page.lineups[0]?.players[2]?.name, "Del Castillo");
  assert.equal(page.lineups[0]?.players.some((player) => player.name.includes("(")), false);

  const aliasPayload = JSON.stringify({ equipes: [{
    equipe: "Paris SG",
    formation: "4-3-3",
    joueurs: ["Safonov", "Kvaratskehlia", ...Array.from({ length: 9 }, (_, index) => `PSG Player ${index + 3}`)]
  }] });
  const aliasPage = parseFantasyCoachLigue1Lineups(aliasPayload, 2, sourceUrl);
  assert.deepEqual(aliasPage.lineups[0]?.players[1], {
    name: "Kvaratskehlia",
    fullName: "Khvicha Kvaratskhelia",
    providerCode: null,
    shirtNumber: null
  });
});

test("Fantasy Coach metadata and lineup parser fail closed on malformed or partial payloads", () => {
  assert.deepEqual(parseFantasyCoachAvailableGameweeks('["2",1]'), [1, 2]);
  assert.throws(() => parseFantasyCoachAvailableGameweeks('["2","2"]'), /duplicate gameweeks/);
  assert.throws(() => parseFantasyCoachAvailableGameweeks('{"journee":2}'), /non-empty array/);

  const page = parseFantasyCoachLigue1Lineups(fantasyCoachPayload(17), 2, "https://example.test/?journee=2");
  assert.throws(
    () => assertCompleteProbableLineupPage(page, { expectedTeams: 18 }),
    (error: unknown) => error instanceof ProbableLineupParseError && /expected 18 teams, parsed 17/.test(error.message)
  );
});

test("completeness checks reject a partial source page instead of clearing valid starters", () => {
  const page = parseFantasyFootballScoutLineups(`<ol>${ffsTeamHtml("ars", "Arsenal", "Coventry City (H)", "4-3-3", 10)}</ol>`);
  assert.throws(
    () => assertCompleteProbableLineupPage(page, { expectedTeams: 1 }),
    (error: unknown) => error instanceof ProbableLineupParseError && /expected 11 players, parsed 10/.test(error.message)
  );
});

test("player matching handles FFS full names, accents, initials and unique surnames", () => {
  const roster = [
    rosterPlayer(1n, "David Raya"),
    rosterPlayer(2n, "Martin Ødegaard"),
    rosterPlayer(3n, "Gianluca Mancini", 23),
    rosterPlayer(4n, "Riccardo Bordon", 33),
    rosterPlayer(5n, "Min-Jae Kim"),
    rosterPlayer(6n, "Kauã")
  ];

  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Raya Martin", "David Raya Martin"), roster).playerId, 1n);
  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Odegaard", "Martin Odegaard"), roster).playerId, 2n);
  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Mancini", null, 23), roster).playerId, 3n);
  assert.equal(resolveProbableLineupPlayer(sourcePlayer("R. Bordon", null, 33), roster).playerId, 4n);
  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Kim", "Minjae Kim"), roster).playerId, 5n);
  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Kauã S.", "Kaua Santos"), roster).playerId, 6n);
  assert.ok(probableLineupPlayerScore(sourcePlayer("N'Dri"), rosterPlayer(7n, "Konan N’Dri")) >= 0.88);
});

test("provider player code is authoritative only when its player is active in the resolved roster", () => {
  const roster = [rosterPlayer(10n, "Ben White")];
  const direct = resolveProbableLineupPlayer(sourcePlayer("Unrelated label"), roster, 10n);
  const stale = resolveProbableLineupPlayer(sourcePlayer("Unrelated label"), roster, 99n);

  assert.deepEqual([direct.playerId, direct.matchedBy, direct.confidence], [10n, "PROVIDER_CODE", 1]);
  assert.deepEqual([stale.playerId, stale.reason], [null, "PROVIDER_PLAYER_NOT_IN_ROSTER"]);
});

test("ambiguous duplicate surnames remain unresolved until shirt number disambiguates them", () => {
  const roster = [rosterPlayer(1n, "Gianluca Mancini", 23), rosterPlayer(2n, "Tom Mancini", 44)];
  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Mancini"), roster).reason, "AMBIGUOUS");
  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Mancini", null, 23), roster).playerId, 1n);
});

test("Gazzetta matching handles joined surnames and a FotMob nickname only with the matching shirt number", () => {
  const roster = [
    rosterPlayer(1n, "Enrico Del Prato", 15),
    rosterPlayer(2n, "Valde", 21)
  ];

  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Delprato", null, 15), roster).playerId, 1n);
  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Valdepenas", null, 21), roster).playerId, 2n);
  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Valdepenas"), roster).reason, "NO_MATCH");
  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Valdepenas", null, 99), roster).reason, "NO_MATCH");
  assert.equal(resolveProbableLineupPlayer(sourcePlayer("Unrelated", null, 21), roster).reason, "NO_MATCH");
});

test("Bundesliga team matching handles LigaInsider prefixes and German/English aliases", () => {
  assert.ok(probableLineupTeamScore("FC Bayern München", "Bayern Munich") >= 0.96);
  assert.ok(probableLineupTeamScore("Borussia Mönchengladbach", "Borussia M'gladbach") >= 0.96);
  assert.ok(probableLineupTeamScore("1. FC Köln", "Cologne") >= 0.96);
  assert.ok(probableLineupTeamScore("1. FSV Mainz 05", "Mainz 05") >= 0.96);
  assert.ok(probableLineupTeamScore("Hamburger SV", "Hamburg") >= 0.96);
  assert.ok(probableLineupTeamScore("SV Werder Bremen", "Werder Bremen") >= 0.96);
});

test("Ligue 1 team matching distinguishes Paris Saint-Germain from Paris FC", () => {
  assert.ok(probableLineupTeamScore("Paris SG", "Paris Saint-Germain") >= 0.98);
  assert.equal(probableLineupTeamScore("Paris SG", "Paris FC"), 0);
  assert.equal(probableLineupTeamScore("Paris FC", "Paris FC"), 1);
});

test("source fetch retries a transient failure and validates all twenty teams", async () => {
  const html = `<div class="ffs-team-news"><ol class="news">${Array.from({ length: 20 }, (_, index) =>
    ffsTeamHtml(`t${index}`, `Team ${index}`, `Opponent ${index} (H)`, "4-3-3")
  ).join("")}</ol></div>`;
  let attempts = 0;
  const definition: ProbableLineupSourceDefinition = {
    key: "epl",
    label: "test",
    source: "FANTASY_FOOTBALL_SCOUT",
    sourceUrl: "https://example.test/lineups",
    leagueId: 47n,
    expectedTeams: 20,
    fetchMode: "SINGLE_PAGE",
    parse: parseFantasyFootballScoutLineups
  };

  const page = await fetchProbableLineupPage(definition, {
    maxAttempts: 2,
    sleep: async () => undefined,
    fetchImpl: async () => {
      attempts += 1;
      return attempts === 1
        ? new Response("temporary", { status: 503, headers: { "content-type": "text/html" } })
        : new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }
  });

  assert.equal(attempts, 2);
  assert.equal(page.lineups.length, 20);
});

test("LigaInsider fetch discovers and loads all eighteen team pages sequentially", async () => {
  const teamPages = Array.from({ length: 18 }, (_, index) => ({
    teamName: `Bund Team ${index}`,
    sourceTeamCode: String(1_000 + index),
    sourceUrl: `https://www.ligainsider.de/bund-team-${index}/${1_000 + index}/`
  }));
  const directoryHtml = `<div class="icon_holder">${teamPages.map((team) =>
    `<a href="${new URL(team.sourceUrl).pathname}"><img alt="${team.teamName}"></a>`
  ).join("")}</div>`;
  const requestedUrls: string[] = [];
  let activeRequests = 0;
  let maximumActiveRequests = 0;
  const definition: ProbableLineupSourceDefinition = {
    key: "bundesliga",
    label: "Bundesliga test",
    source: "LIGAINSIDER",
    sourceUrl: LIGAINSIDER_BUNDESLIGA_URL,
    leagueId: 54n,
    expectedTeams: 18,
    fetchMode: "LIGAINSIDER_TEAM_PAGES",
    parse: null
  };

  const page = await fetchProbableLineupPage(definition, {
    requestIntervalMs: 0,
    sleep: async () => undefined,
    fetchImpl: async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      activeRequests += 1;
      maximumActiveRequests = Math.max(maximumActiveRequests, activeRequests);
      await Promise.resolve();
      activeRequests -= 1;
      if (url === LIGAINSIDER_BUNDESLIGA_URL) {
        return new Response(directoryHtml, { status: 200, headers: { "content-type": "text/html" } });
      }
      const teamIndex = teamPages.findIndex((team) => team.sourceUrl === url);
      return new Response(ligaInsiderTeamHtml(`Bund Team ${teamIndex}`, 1_000 + teamIndex), {
        status: teamIndex >= 0 ? 200 : 404,
        headers: { "content-type": "text/html" }
      });
    }
  });

  assert.equal(page.lineups.length, 18);
  assert.equal(requestedUrls.length, 19);
  assert.equal(maximumActiveRequests, 1);
  assert.deepEqual(page.lineups.map((lineup) => lineup.sourceTeamCode), teamPages.map((team) => team.sourceTeamCode));
});

test("Fantasy Coach fetch selects the latest advertised gameweek and validates 18 by 11", async () => {
  const requestedUrls: string[] = [];
  const definition: ProbableLineupSourceDefinition = {
    key: "ligue-1",
    label: "Ligue 1 test",
    source: "FANTASY_COACH_LIGUE_1",
    sourceUrl: "https://l1.compos.fantasy-coach.fr/",
    leagueId: 53n,
    expectedTeams: 18,
    fetchMode: "FANTASY_COACH_LATEST_GAMEWEEK",
    parse: null
  };

  const page = await fetchProbableLineupPage(definition, {
    fetchImpl: async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      assert.match(String(new Headers(init?.headers).get("accept")), /application\/json/);
      if (url.endsWith("?meta=1")) {
        return new Response('["1","2"]', { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
      }
      return new Response(fantasyCoachPayload(), {
        status: url.endsWith("?journee=2") ? 200 : 404,
        headers: { "content-type": "application/json; charset=utf-8" }
      });
    }
  });

  assert.deepEqual(requestedUrls, [
    `${FANTASY_COACH_LIGUE_1_API_URL}?meta=1`,
    `${FANTASY_COACH_LIGUE_1_API_URL}?journee=2`
  ]);
  assert.equal(page.lineups.length, 18);
  assert.equal(page.lineups.every((lineup) => lineup.players.length === 11), true);
  assert.equal(page.lineups[0]?.sourceUrl, requestedUrls[1]);
});

test("sync planning resolves all eleven players inside each active team roster", async () => {
  const lineups = Array.from({ length: 20 }, (_, teamIndex) => ({
    source: "GAZZETTA" as const,
    sourceUrl: "https://www.gazzetta.it/Calcio/prob_form/",
    sourceTeamCode: `club-${teamIndex}`,
    sourceFixtureId: String(Math.floor(teamIndex / 2) + 1),
    teamName: `Club ${teamIndex}`,
    opponentName: `Club ${teamIndex ^ 1}`,
    venue: teamIndex % 2 === 0 ? "HOME" as const : "AWAY" as const,
    formation: "4-3-3",
    sourceUpdatedText: "Ultimo aggiornamento: test",
    players: Array.from({ length: 11 }, (_, playerIndex) => sourcePlayer(
      `Player ${teamIndex} ${playerIndex}`,
      null,
      playerIndex + 1
    ))
  }));
  const prisma = {
    coreMatch: { findMany: async () => Array.from({length: 10}, (_, i) => ({
      id: BigInt(i + 1), homeTeamId: BigInt(100 + i * 2), awayTeamId: BigInt(101 + i * 2),
      round: "2", started: false, finished: false, cancelled: false, status: null, matchDate: new Date(Date.now() + 86400000)
    })) },
    leagueSeason: {
      findFirst: async () => ({
        leagueId: 55n,
        season: "2026/2027",
        league: { name: "Serie A" },
        teams: Array.from({ length: 20 }, (_, teamIndex) => ({
          teamId: BigInt(teamIndex + 100),
          team: { name: `Club ${teamIndex}` },
          players: Array.from({ length: 11 }, (_, playerIndex) => ({
            playerId: BigInt(teamIndex * 100 + playerIndex + 1),
            active: true,
            position: playerIndex === 0 ? "GK" : "MID",
            shirtNumber: playerIndex + 1,
            isStarter: false,
            player: { name: `Player ${teamIndex} ${playerIndex}` }
          }))
        }))
      })
    }
  } as unknown as PrismaClient;

  const plan = await buildProbableLineupSyncPlan(prisma, {
    definition: {
      key: "serie-a",
      label: "Serie A test",
      source: "GAZZETTA",
      sourceUrl: "https://www.gazzetta.it/Calcio/prob_form/",
      leagueId: 55n,
      expectedTeams: 20,
      fetchMode: "SINGLE_PAGE",
      parse: parseGazzettaProbableLineups
    },
    page: { source: "GAZZETTA", sourceUrl: "https://www.gazzetta.it/Calcio/prob_form/", lineups }
  });

  assert.equal(plan.teams.length, 20);
  assert.equal(plan.teams.every((team) => team.status === "READY" && team.targetPlayerIds.length === 11), true);
  assert.equal(plan.teams.every((team) => team.problems.length === 0), true);
  assert.ok(plan.teams.every(t => t.verifiedMatch?.matchDate.toISOString() === t.sourceLineup.sourceKickoff));
});

test("probable XI application is transactional and stores compact provenance without raw HTML", async () => {
  const updates: Array<{ kind: string; value: unknown }> = [];
  const targetIds = Array.from({ length: 11 }, (_, index) => BigInt(index + 1));
  const prisma = {
    $transaction: async (callback: (tx: unknown) => unknown) => callback({
      $executeRaw: async () => 1,
      leagueSeasonTeam: {
        findUnique: async () => ({ active: true, metadata: { retained: true } }),
        update: async (value: unknown) => {
          updates.push({ kind: "season-team-update", value });
          return value;
        },
        updateMany: async (value: unknown) => {
          updates.push({ kind: "season-team-update-many", value });
          return { count: 0 };
        }
      },
      teamPlayerSeason: {
        findMany: async (input: { where?: { teamId?: unknown } }) => input.where?.teamId === 100n
          ? Array.from({ length: 12 }, (_, index) => ({
              playerId: BigInt(index + 1),
              active: true,
              isStarter: index > 0,
              position: index === 0 ? "GK" : "DEF"
            }))
          : [],
        updateMany: async (value: unknown) => {
          updates.push({ kind: "roster-update", value });
          return { count: 1 };
        }
      }
    })
  } as unknown as PrismaClient;
  const plan = teamPlan(targetIds);
  const changedTeamIds: bigint[] = [];

  const result = await applyProbableLineupTeamPlan(
    prisma,
    plan,
    new Date("2026-08-27T07:00:00.000Z"),
    async (change, tx) => {
      assert.equal(typeof tx.$executeRaw, "function");
      changedTeamIds.push(...change.teamIds);
    }
  );

  assert.equal(result.status, "APPLIED");
  assert.deepEqual(changedTeamIds, [100n]);
  assert.equal(updates.filter((entry) => entry.kind === "roster-update").length, 3);
  const seasonTeamUpdate = updates.find((entry) => entry.kind === "season-team-update")?.value as {
    data?: { metadata?: { retained?: boolean; probableLineup?: { source?: string; players?: unknown[]; rawHtml?: unknown } } };
  };
  assert.equal(seasonTeamUpdate.data?.metadata?.retained, true);
  assert.equal(seasonTeamUpdate.data?.metadata?.probableLineup?.source, "GAZZETTA");
  assert.equal(seasonTeamUpdate.data?.metadata?.probableLineup?.players?.length, 11);
  assert.equal(seasonTeamUpdate.data?.metadata?.probableLineup?.rawHtml, undefined);
});

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
test("SorareInside unchanged XI records new fixture provenance without cache refresh or flag writes",async()=> {
  const ids=Array.from({length:11},(_,i)=>BigInt(i+1));
  const plan=teamPlan(ids);plan.source="SORAREINSIDE";plan.sourceLineup.source="SORAREINSIDE";
  plan.sourceLineup.sourceKickoff=new Date(Date.now()+86400000).toISOString();plan.sourceLineup.sourceLineupId="lineup-test";
  let metadata:unknown;let mapped=0;
  const tx={
    $executeRaw:async()=>1,
    leagueSeasonTeam:{findUnique:async()=>({active:true,metadata:{retained:true}}),update:async(value:unknown)=>{metadata=value;return value;}},
    teamPlayerSeason:{findMany:async()=>ids.map((playerId,i)=>({playerId,active:true,isStarter:true,position:i===0?"GK":"DEF"})),updateMany:async()=>{assert.fail("unchanged XI must not write flags");}}
  };
  const db={$transaction:async(fn:(arg:typeof tx)=>unknown)=>fn(tx)} as unknown as PrismaClient;
  const result=await applyProbableLineupTeamPlan(db,plan,new Date(),async()=>assert.fail("unchanged XI must not enqueue"),async actual=>{assert.equal(actual,tx);mapped++;});
  assert.equal(result.status,"UNCHANGED");assert.equal(mapped,1);
  const savedMetadata=(metadata as {data:{metadata:{probableLineup:{sourceLineupId:string;sourceKickoff:string}}}}).data.metadata.probableLineup;
  assert.equal(savedMetadata.sourceLineupId,"lineup-test");assert.equal(savedMetadata.sourceKickoff,plan.sourceLineup.sourceKickoff);
});
/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
test("other automatic source cannot replace protected upcoming XI",async()=> {
  const plan=teamPlan(Array.from({length:11},(_,i)=>BigInt(i+1)));
  const tx={
    $executeRaw:async()=>1,
    leagueSeasonTeam:{findUnique:async()=>({active:true,metadata:{probableLineup:{source:"SORAREINSIDE",sourceKickoff:"2099-01-01T00:00:00Z"}}})},
    teamPlayerSeason:{findMany:async()=>assert.fail("protected XI must not reach writes")}
  };
  const db={$transaction:async(fn:(arg:typeof tx)=>unknown)=>fn(tx)} as unknown as PrismaClient;
  assert.equal((await applyProbableLineupTeamPlan(db,plan)).status,"UNCHANGED");
});
/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
test("a fixture that starts after planning cannot be applied",async()=> {
  const plan=teamPlan(Array.from({length:11},(_,i)=>BigInt(i+1)));plan.source="SORAREINSIDE";plan.sourceLineup.sourceKickoff="2000-01-01T00:00:00Z";
  const tx={$executeRaw:async()=>1,leagueSeasonTeam:{findUnique:async()=>({active:true,metadata:null})}};
  const db={$transaction:async(fn:(arg:typeof tx)=>unknown)=>fn(tx)} as unknown as PrismaClient;
  await assert.rejects(applyProbableLineupTeamPlan(db,plan),/already started/);
});

test("name normalization covers punctuation and non-decomposing Latin letters", () => {
  assert.equal(normalizeLineupIdentity("  N’Dri Ødegaard Łukasz  "), "ndri odegaard lukasz");
});

function ffsTeamHtml(code: string, team: string, opponent: string, formation: string, playerCount = 11) {
  const players = Array.from({ length: playerCount }, (_, index) => {
    const name = index === 0 ? "Raya Martin" : `Player ${index + 1}`;
    const title = index === 0 ? "Raya Martin (David)" : `Player ${index + 1}`;
    const codeValue = index === 0 ? 154561 : 200000 + index;
    return `<li title="${title}"><img src="https://resources.premierleague.com/premierleague25/photos/players/110x140/${codeValue}.png?v=2026"><span class="player-name truncate max-w-full">${name}</span></li>`;
  }).join("");
  return `<li class="team-news-item" data-team-code="${code}">
    <header><h2>${team}</h2></header>
    <div class="next-match"><strong>Next Match:</strong> ${opponent}</div>
    <div class="scout-picks formation formation-${formation}"><ul>${players}</ul></div>
    <ul class="story-parts"><li class="headers grey"><em>Last Updated Wed 26th Aug</em></li></ul>
  </li>`;
}

function gazzettaMatchHtml() {
  const homePlayers = Array.from({ length: 11 }, (_, index) =>
    `<li class="lineup-team__player"><span class="lineup-team__name">${index === 0 ? "N&#x27;Dri" : `Home ${index + 1}`}</span><span class="lineup-team__number">${index + 11}</span></li>`
  ).join("");
  const awayPlayers = Array.from({ length: 11 }, (_, index) =>
    `<li class="lineup-team__player"><span class="lineup-team__number">${index + 31}</span><span class="lineup-team__name">Away ${index + 1}</span></li>`
  ).join("");
  return `<div class="probabiliFormazioni"><div id="match-2638137" class="bck-box-match-details">
    <p class="lastUpdate">Ultimo aggiornamento: 26 agosto 2026, ore 12:33</p>
    <div class="details-team is--home"><a class="details-team__name" href="https://www.gazzetta.it/calcio/squadre/lecce/">Lecce</a></div>
    <div class="details-team is--away"><a class="details-team__name" href="https://www.gazzetta.it/calcio/squadre/roma/">Roma</a></div>
    <div class="match-details__info-match"><p><strong>Modulo:</strong> 4-3-3</p></div>
    <div class="match-details__info-match"><p>31/8</p></div>
    <div class="match-details__info-match"><p><strong>Modulo:</strong> 3-4-1-2</p></div>
    <div class="lineup-team is--home"><ul>${homePlayers}</ul></div>
    <div class="lineup-team is--away"><ul>${awayPlayers}</ul></div>
  </div></div>`;
}

function ligaInsiderTeamHtml(teamName: string, teamCode: number, includeAlternative = false) {
  const playerColumn = (playerIndex: number) => {
    if (includeAlternative && playerIndex === 0) {
      return `<div class="player_position_column">
        <div class="sub_child" style="display: block;">
          <div class="player_position_photo"><a href="/kaua-santos_36306/"><img alt=""></a></div>
          <div class="player_name"><a href="/kaua-santos_36306/">Kauã S.</a></div>
        </div>
        <div class="sub_child" style="display: none;">
          <div class="player_position_photo"><a href="/hidden-alternative_99999/"><img alt=""></a></div>
          <div class="player_name"><a href="/hidden-alternative_99999/">Alternative</a></div>
        </div>
      </div>`;
    }
    const name = `Player ${teamCode} ${playerIndex}`;
    const href = `/player-${teamCode}-${playerIndex}_${teamCode * 100 + playerIndex}/`;
    return `<div class="player_position_column">
      <div class="player_position_photo"><a href="${href}"><img alt=""></a></div>
      <div class="player_name"><a href="${href}">${name}</a></div>
    </div>`;
  };
  let nextPlayer = 0;
  const rows = [1, 4, 2, 3, 1].map((size) => `<div class="player_position_row text-center">${
    Array.from({ length: size }, () => playerColumn(nextPlayer++)).join("")
  }</div>`).join("");
  return `<h1>VORAUSSICHTLICHE AUFSTELLUNG</h1>
    <h2 class="text-uppercase">${teamName}</h2>
    <h3 class="text-uppercase text-start">Gegen 1. FC Union Berlin fehlen</h3>
    <div class="stadium_container_bg">${rows}</div>`;
}

function fantasyCoachPayload(teamCount = 18) {
  return JSON.stringify({
    equipes: Array.from({ length: teamCount }, (_, teamIndex) => ({
      equipe: teamIndex === 0 ? "Angers" : `France Team ${teamIndex + 1}`,
      formation: "4-3-3",
      joueurs: teamIndex === 0
        ? ["Lopes", "El Ouazzani (Peter)", "Del Castillo (P)", ...Array.from({ length: 8 }, (_, playerIndex) => `Angers Player ${playerIndex + 4}`)]
        : Array.from({ length: 11 }, (_, playerIndex) => `France Player ${teamIndex + 1} ${playerIndex + 1}`),
      score: null
    })),
    score: null
  });
}

function sourcePlayer(name: string, fullName: string | null = null, shirtNumber: number | null = null): ProbableLineupPlayer {
  return { name, fullName, providerCode: null, shirtNumber };
}

function rosterPlayer(playerId: bigint, name: string, shirtNumber: number | null = null): ProbableLineupRosterPlayer {
  return { playerId, name, shirtNumber, position: null, isStarter: false };
}

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
test("the latest published French round may already be over, and only the nearest upcoming fixture is eligible", async () => {
  const now = new Date("2026-12-20T12:00:00Z");
  const next = { id: 501n, matchDate: new Date("2027-01-02T20:00:00Z"), round: "15",
    homeTeamId: 100n, awayTeamId: 200n, started: false, finished: false, cancelled: false, status: null };
  const planFor = (round: number) => {
    const plan = teamPlan(Array.from({ length: 11 }, (_, i) => BigInt(i + 1)));
    plan.source = plan.sourceLineup.source = "FANTASY_COACH_LIGUE_1";
    plan.sourceLineup.sourceFixtureId = `journee-${round}`;
    return plan;
  };
  for (const round of [14, 16]) {
    const plan = planFor(round);
    bindUpcomingFixtures([plan], [next, { ...next, id: 502n, round: "16", matchDate: new Date(+next.matchDate + 3600000) }], now);
    assert.equal(plan.status, "NO_UPCOMING_FIXTURE");
    assert.equal(plan.verifiedMatch, undefined);
  }
  for (const other of [{started:true}, {cancelled:true}, {finished:true}, {status:"POSTPONED"},
    {matchDate: now}, {matchDate:new Date(+now + 15*86400000)}]) {
    const plan = planFor(15);
    bindUpcomingFixtures([plan], [{ ...next, ...other }], now);
    assert.equal(plan.status, "NO_UPCOMING_FIXTURE");
  }
  const plan = planFor(15);
  bindUpcomingFixtures([plan], [next], now);
  assert.equal(plan.verifiedMatch?.id, 501n);
  const meta = { probableLineup: { source: plan.source, sourceKickoff: plan.sourceLineup.sourceKickoff, verifiedMatchId: "501" } };
  assert.ok(hasUpcomingLineup(meta, now));
  assert.equal(hasUpcomingLineup(meta, next.matchDate), false);
  assert.equal(hasUpcomingLineup({probableLineup:{...meta.probableLineup,source:"FOTMOB_LAST_PLAYED"}}, now), false);
  const scope = { teamId: 100n, season: "2026/2027", leagueId: 53n };
  for (const fixture of [next, null, {...next,id: 502n}, {...next,matchDate: new Date(+next.matchDate+5000)}]) {
    const db = {coreMatch: {findFirst:async()=>fixture}} as unknown as PrismaClient;
    assert.equal(await activeForecast(db, meta, scope, now), fixture === next);
  }
});

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
test("wrong opponent and ambiguous same-time fixtures are skipped", () => {
  const now = new Date();
  const m = { id: 1n, homeTeamId: 200n, awayTeamId: 100n, matchDate: new Date(+now+3600000),
    started: false, finished: false, cancelled: false, status: null, round: "1" };
  for (const bad of [false,true]) {
    const a=teamPlan([]), b=teamPlan([]);
    b.teamId=200n;
    b.databaseTeamName=b.sourceLineup.teamName=bad?"Milano":"Lecce";
    b.sourceLineup.venue="HOME";b.sourceLineup.opponentName="Roma";
    bindUpcomingFixtures([a,b], bad ? [m] : [m,{...m,id:2n}], now);
    assert.equal(a.status,"NO_UPCOMING_FIXTURE");
  }
});

function teamPlan(targetPlayerIds: bigint[]): ProbableLineupTeamPlan {
  const players = targetPlayerIds.map((playerId) => sourcePlayer(`Player ${playerId}`, null, Number(playerId)));
  return {
    source: "GAZZETTA",
    sourceUrl: "https://www.gazzetta.it/Calcio/prob_form/",
    leagueId: 55n,
    leagueName: "Serie A",
    season: "2026/2027",
    fetchedAt: new Date("2026-08-27T06:55:00.000Z"),
    sourceLineup: {
      source: "GAZZETTA",
      sourceUrl: "https://www.gazzetta.it/Calcio/prob_form/",
      sourceTeamCode: "roma",
      sourceFixtureId: "2638137",
      teamName: "Roma",
      opponentName: "Lecce",
      venue: "AWAY",
      formation: "3-4-1-2",
      sourceUpdatedText: "Ultimo aggiornamento: 27 agosto 2026, ore 09:00",
      players
    },
    teamId: 100n,
    databaseTeamName: "Roma",
    teamMatchedBy: "NAME",
    teamConfidence: 1,
    status: "READY",
    playerResolutions: [],
    currentStarterIds: Array.from({ length: 11 }, (_, index) => BigInt(index + 2)),
    targetPlayerIds,
    startersToSet: 1,
    startersToClear: 1,
    problems: []
  };
}

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
test("Gazzetta remaining pairs must exhaust one real round in the right orientation", () => {
  const page = parseGazzettaProbableLineups(gazzettaMatchHtml());
  const plans = page.lineups.map((sourceLineup, index) => ({ teamId: BigInt(index + 1), sourceLineup }));
  const now = new Date("2026-12-20T09:00:00Z");
  const pending = { round: "16", homeTeamId: 1n, awayTeamId: 2n, started: false, finished: false,
    cancelled: false, status: "SCHEDULED", matchDate: new Date(+now + 3600000) };
  const played = { ...pending, homeTeamId: 3n, awayTeamId: 4n, started: true, finished: true, status: "FINISHED", matchDate: new Date(+now - 86400000) };
  validateRemainingSerieARound(plans, [pending, played], 4, now);
  assert.equal(plans[1].sourceLineup.sourceKickoff, pending.matchDate.toISOString());
  for (const bad of [[pending], [pending, { ...played, round: "15" }], [pending, { ...pending, homeTeamId: 3n, awayTeamId: 4n }],
    [{ ...pending, homeTeamId: 2n, awayTeamId: 1n }, played], [{ ...pending, matchDate: now }, played]]) {
    assert.throws(() => validateRemainingSerieARound(plans, bad, 4, now), ProbableLineupParseError);
  }
  assert.throws(() => validateRemainingSerieARound(plans.slice(1), [pending, played], 4, now));
});

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
test("LigaInsider roster headings and compound Korean given names resolve without lowering thresholds", () => {
  const lineup = parseLigaInsiderTeamLineup(ligaInsiderTeamHtml("KADER Frankfurt", 3), {
    teamName: "Eintracht Frankfurt", sourceTeamCode: "3", sourceUrl: "https://www.ligainsider.de/eintracht-frankfurt/3/"
  });
  assert.equal(lineup.teamName, "Eintracht Frankfurt");
  assert.ok(probableLineupPlayerScore(sourcePlayer("Wooyeong Jeong"), rosterPlayer(7n, "Jeong Woo-Yeong")) >= 0.88);
  assert.ok(probableLineupPlayerScore(sourcePlayer("Jaesung Lee"), rosterPlayer(8n, "Lee Jae-Sung")) >= 0.88);
});

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
test("Le Havre homonyms remain ambiguous outside the reviewed midfield slot", () => {
  const joueurs = Array.from({ length: 11 }, (_, i) => [2, 5].includes(i) ? "Ndiaye" : "player " + i);
  const page = parseFantasyCoachLigue1Lineups(JSON.stringify({ equipes: [{ equipe: "Le Havre", formation: "4-2-3-1", joueurs }] }), 3, FANTASY_COACH_LIGUE_1_API_URL);
  assert.equal(page.lineups[0].players[2].fullName, null);
  assert.equal(page.lineups[0].players[5].fullName, "Rassoul Ndiaye");
});

test("explicit Gazzetta notice means not published and never retries, unrelated markup still fails", async () => {
  const definition = lineupSources.find(source => source.source === "GAZZETTA")!;
  let calls = 0;
  const fetchPage = (body: string) => fetchProbableLineupPage(definition, {
    fetchImpl: async () => {
      calls++;
      return new Response(body, { headers: { "content-type": "text/html" } });
    },
    sleep: async () => {}, maxAttempts: 2
  });
  const notice = '<div class="probabiliFormazioni"><p class="box-not-found-match">Non sono ancora disponibili.</p></div>';
  await assert.rejects(fetchPage(notice), LineupsNotPublishedError);
  assert.equal(calls, 1);
  await assert.rejects(fetchPage("<div>unknown</div>"), ProbableLineupParseError);
  assert.equal(calls, 3);
});
