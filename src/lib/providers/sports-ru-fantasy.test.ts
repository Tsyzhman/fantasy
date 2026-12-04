import assert from "node:assert/strict";
import test from "node:test";

import {
  fetchSportsRuFantasyGraphqlSnapshot,
  fetchSportsRuLatestPublishedSquad,
  normalizeSportsRuProfileId,
  sportsRuTournamentHruFromUrl
} from "./sports-ru-fantasy";

// @spec spec://modules/machete/FEAT-011-sports-live#data
test("Sports.ru GraphQL snapshot loads every position from the current season", async () => {
  const roles = new Map([
    ["GOALKEEPER", { id: "gk-1", name: "Goal Keeper", price: 5, status: { selectedBy: 12.5 }, team: { id: "1", name: "Ростов" } }],
    ["DEFENDER", { id: "def-1", name: "Left Back", price: 6, status: { selectedBy: null }, team: { id: "2", name: "Спартак" } }],
    ["MIDFIELDER", { id: "mid-1", name: "Play Maker", price: 8, status: { selectedBy: 51.75 }, team: { id: "3", name: "Зенит" } }],
    ["FORWARD", { id: "fwd-1", name: "Goal Scorer", price: 10, status: { selectedBy: 0 }, team: { id: "4", name: "Динамо" } }]
  ]);
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    assert.ok(init?.signal, "Sports.ru requests must have a timeout signal");
    const query = JSON.parse(String(init?.body ?? "{}"))?.query as string;
    if (query.includes("tournament(")) {
      assert.match(query, /matches \{/);
      return jsonResponse({ data: { fantasyQueries: { tournament: { currentSeason: {
        id: "season-1",
        tours: [{
          id: "tour-1",
          name: "1 тур",
          status: "OPENED",
          startedAt: "2026-08-14T17:00:00Z",
          finishedAt: null,
          matches: [{
            id: "match-1",
            scheduledAt: "2026-08-14T18:00:00Z",
            roundName: "2",
            matchStatus: "NOT_STARTED",
            home: { team: { id: "rostov", name: "Ростов" } },
            away: { team: { id: "spartak", name: "Спартак" } }
          }]
        }]
      } } } } });
    }
    assert.match(query, /team \{ id name statObject \{ id name \} \}/);
    assert.match(query, /status \{ selectedBy \}/);
    const role = [...roles.keys()].find((value) => query.includes(`role: ${value}`));
    const player = role ? roles.get(role) : null;
    return jsonResponse({ data: { fantasyQueries: { players: { list: player ? [player] : [] } } } });
  }) as typeof fetch;

  const snapshot = await fetchSportsRuFantasyGraphqlSnapshot("england", { fetchImpl, pageSize: 10 });

  assert.equal(snapshot.seasonId, "season-1");
  assert.deepEqual(snapshot.tours, [{
    id: "tour-1",
    name: "1 тур",
    status: "OPENED",
    startedAt: "2026-08-14T17:00:00Z",
    finishedAt: null,
    fixtures: [{
      id: "match-1",
      scheduledAt: "2026-08-14T18:00:00Z",
      status: "NOT_STARTED",
      sourceRoundLabel: "2",
      homeTeamId: "rostov",
      homeTeamName: "Ростов",
      awayTeamId: "spartak",
      awayTeamName: "Спартак"
    }]
  }]);
  assert.deepEqual(snapshot.prices.map((row) => row.position), ["GK", "DEF", "MID", "FWD"]);
  assert.deepEqual(snapshot.prices.map((row) => row.providerPlayerId), ["gk-1", "def-1", "mid-1", "fwd-1"]);
  assert.deepEqual(snapshot.prices.map((row) => row.teamName), ["Ростов", "Спартак", "Зенит", "Динамо"]);
  assert.deepEqual(snapshot.prices.map((row) => row.selectedByPercent), [12.5, null, 51.75, 0]);
});

test("Sports.ru snapshot fails closed when no current season exists", async () => {
  const fetchImpl = (async () => jsonResponse({ data: { fantasyQueries: { tournament: { currentSeason: null } } } })) as typeof fetch;

  const snapshot = await fetchSportsRuFantasyGraphqlSnapshot("england", { fetchImpl });

  assert.equal(snapshot.seasonId, null);
  assert.deepEqual(snapshot.prices, []);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#player-identity */
test("one missing stat profile keeps its fantasy name and every adjacent identity, including on later pages", async () => {
  const fetchImpl: typeof fetch = async (_url, init) => {
    const query: string = JSON.parse(String(init?.body)).query;
    if (query.includes("tournament(")) return jsonResponse({ data: { fantasyQueries: { tournament: { currentSeason: { id: "80" } } } } });
    const size = Number(/pageSize: (\d+)/.exec(query)?.[1]);
    const start = (Number(/pageNum: (\d+)/.exec(query)?.[1]) - 1) * size;
    const records = query.includes("role: MIDFIELDER")
      ? Array.from({ length: 7 }, (_, index) => ({ id: String(index), name: `Имя ${index}`, price: 5, statObject: { id: `stat_${index}` } })).slice(start, start + size)
      : [];
    const missing = records.findIndex(player => player.id === "5");
    if (missing >= 0 && query.includes("coalesceName")) return jsonResponse({ errors: [
      { message: 'graphql: got nil for non-null "statPlayer" ', path: ["fantasyQueries", "players", "list", missing, "statObject"] }
    ], data: null });
    return jsonResponse({ data: { fantasyQueries: { players: { list: records.map(row => row.id === "5" ? { ...row, statObject: null } : row) } } } });
  };
  const { prices } = await fetchSportsRuFantasyGraphqlSnapshot("england", { fetchImpl, pageSize: 4 });
  assert.deepEqual(prices.map(p => p.playerName), Array.from({ length: 7 }, (_, index) => `Имя ${index}`));
  assert.deepEqual(prices.map(p => p.providerStatPlayerId), ["stat_0", "stat_1", "stat_2", "stat_3", "stat_4", null, "stat_6"]);
});

test("Sports.ru snapshot retains the hidden stat-player identity and birth date", async () => {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const query = JSON.parse(String(init?.body ?? "{}"))?.query as string;
    if (query.includes("tournament(")) {
      return jsonResponse({ data: { fantasyQueries: { tournament: { currentSeason: { id: "80" } } } } });
    }
    assert.match(query, /statObject \{ id name firstName lastName coalesceName dateOfBirth \}/);
    if (!query.includes("role: MIDFIELDER")) {
      return jsonResponse({ data: { fantasyQueries: { players: { list: [] } } } });
    }
    return jsonResponse({ data: { fantasyQueries: { players: { list: [
      {
        id: "70332",
        name: "Nico Williams",
        price: 8,
        team: { id: "8315", name: "Athletic Club" },
        statObject: { id: "nicholas_williams_arthuer", name: "Nico Williams", dateOfBirth: "2002-07-12" }
      },
      {
        id: "70333",
        name: "Unknown Birthday",
        price: 4,
        team: { id: "8315", name: "Athletic Club" },
        statObject: { id: "unknown_birthday", name: "Unknown Birthday", dateOfBirth: "0001-01-01" }
      }
    ] } } } });
  }) as typeof fetch;

  const snapshot = await fetchSportsRuFantasyGraphqlSnapshot("spain", { fetchImpl, pageSize: 10 });
  assert.equal(snapshot.prices[0]?.providerStatPlayerId, "nicholas_williams_arthuer");
  assert.equal(snapshot.prices[0]?.providerBirthDate, "2002-07-12");
  assert.equal(snapshot.prices[0]?.providerCanonicalName, "nicholas williams arthuer");
  assert.equal(snapshot.prices[1]?.providerBirthDate, null);
});

test("Sports.ru snapshot keeps same-name players from different teams", async () => {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const query = JSON.parse(String(init?.body ?? "{}"))?.query as string;
    if (query.includes("tournament(")) return jsonResponse({ data: { fantasyQueries: { tournament: { currentSeason: { id: "season-1" } } } } });
    if (!query.includes("role: DEFENDER")) return jsonResponse({ data: { fantasyQueries: { players: { list: [] } } } });
    return jsonResponse({
      data: {
        fantasyQueries: {
          players: {
            list: [
              { id: "roberto-1", name: "Роберто Фернандес", price: 5, team: { id: "1", name: "Акрон" } },
              { id: "roberto-2", name: "Роберто Фернандес", price: 5.5, team: { id: "2", name: "Динамо" } }
            ]
          }
        }
      }
    });
  }) as typeof fetch;

  const snapshot = await fetchSportsRuFantasyGraphqlSnapshot("russia", { fetchImpl, pageSize: 10 });

  assert.equal(snapshot.prices.length, 2);
  assert.deepEqual(snapshot.prices.map((row) => [row.providerPlayerId, row.teamName]), [
    ["roberto-1", "Акрон"],
    ["roberto-2", "Динамо"]
  ]);
});

test("Sports.ru snapshot corrects Arman Nahany before a provider typo can overwrite Hakeem Agboluaje", async () => {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const query = JSON.parse(String(init?.body ?? "{}"))?.query as string;
    if (query.includes("tournament(")) {
      return jsonResponse({ data: { fantasyQueries: { tournament: { currentSeason: { id: "76" } } } } });
    }
    if (query.includes("role: DEFENDER")) {
      return jsonResponse({ data: { fantasyQueries: { players: { list: [{
        id: "68255",
        name: "Хаким Агболуайе",
        price: 4,
        team: { id: "10235", name: "Фейеноорд" }
      }] } } } });
    }
    if (query.includes("role: MIDFIELDER")) {
      return jsonResponse({ data: { fantasyQueries: { players: { list: [{
        id: "68274",
        name: "Хаким Агболуайе",
        price: 4.5,
        team: { id: "10235", name: "Фейеноорд" }
      }] } } } });
    }
    return jsonResponse({ data: { fantasyQueries: { players: { list: [] } } } });
  }) as typeof fetch;

  const snapshot = await fetchSportsRuFantasyGraphqlSnapshot("netherlands", { fetchImpl, pageSize: 10 });

  assert.deepEqual(snapshot.prices.map((row) => [row.providerPlayerId, row.playerName, row.position, row.price]), [
    ["68255", "Хаким Агболуайе", "DEF", 4],
    ["68274", "Арман Нахани", "MID", 4.5]
  ]);
  assert.notEqual(snapshot.prices[0]?.normalizedName, snapshot.prices[1]?.normalizedName);
  assert.equal(snapshot.prices[1]?.sourceKind, "graphql-current-season-corrected");
});

test("Sports.ru snapshot uses the public mononym instead of an unwanted legal surname", async () => {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const query = JSON.parse(String(init?.body ?? "{}"))?.query as string;
    if (query.includes("tournament(")) return jsonResponse({ data: { fantasyQueries: { tournament: { currentSeason: { id: "75" } } } } });
    if (!query.includes("role: MIDFIELDER")) return jsonResponse({ data: { fantasyQueries: { players: { list: [] } } } });
    return jsonResponse({ data: { fantasyQueries: { players: { list: [{
      id: "67472",
      name: "Вендел Вале",
      price: 8.5,
      team: { id: "1", name: "Зенит" },
      statObject: { name: "Вендел Вале", firstName: "", lastName: "Вендел", coalesceName: "Marcus Wendel Valle da Silva" }
    }] } } } });
  }) as typeof fetch;

  const snapshot = await fetchSportsRuFantasyGraphqlSnapshot("russia", { fetchImpl, pageSize: 10 });
  assert.equal(snapshot.prices[0]?.playerName, "Вендел");
  assert.equal(snapshot.prices[0]?.providerCanonicalName, "Marcus Wendel Valle da Silva");
});

test("Sports.ru tournament HRU is derived from a fantasy URL", () => {
  assert.equal(sportsRuTournamentHruFromUrl("https://www.sports.ru/fantasy/football/england/"), "england");
  assert.equal(sportsRuTournamentHruFromUrl("https://www.sports.ru/fantasy/football/"), null);
});

test("Sports.ru profile accepts only a numeric ID or canonical profile URL", () => {
  assert.equal(normalizeSportsRuProfileId("1090024123"), "1090024123");
  assert.equal(normalizeSportsRuProfileId("https://www.sports.ru/profile/1090024123/"), "1090024123");
  assert.equal(normalizeSportsRuProfileId("https://example.com/profile/1090024123/"), null);
  assert.equal(normalizeSportsRuProfileId("1090024123/fantasy"), null);
});

test("latest published Sports.ru squad falls back from an open tour to the latest public tour", async () => {
  const queries: string[] = [];
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const query = JSON.parse(String(init?.body ?? "{}"))?.query as string;
    queries.push(query);
    if (query.includes("squads(input:")) {
      return jsonResponse({ data: { fantasyQueries: { squads: [{
        id: "squad-1",
        name: "My team",
        createdAt: "2026-07-17T10:00:00Z",
        season: {
          id: "75",
          tournament: { name: "Russia", webName: "russia" },
          currentTour: { id: "tour-2", name: "2 тур", status: "OPENED" },
          tours: [
            { id: "tour-1", name: "1 тур", status: "FINISHED", finishedAt: "2026-07-20T20:00:00Z" },
            { id: "tour-2", name: "2 тур", status: "OPENED", startedAt: "2026-07-21T10:00:00Z" }
          ]
        },
        currentTourInfo: null
      }] } } });
    }
    if (query.includes('tourID: "tour-2"')) return jsonResponse({ data: { fantasyQueries: { squadTourInfo: null } } });
    return jsonResponse({ data: { fantasyQueries: { squadTourInfo: {
      tour: { id: "tour-1", name: "1 тур", status: "FINISHED", finishedAt: "2026-07-20T20:00:00Z" },
      totalPrice: 96,
      currentBalance: 4,
      players: [{
        seasonPlayer: { id: "player-1", name: "Иван Иванов", price: 6, role: "GOALKEEPER", team: { name: "Ростов" }, statObject: null },
        isCaptain: false,
        isViceCaptain: false,
        isStarting: true,
        substitutePriority: null
      }]
    } } } });
  }) as typeof fetch;

  const squad = await fetchSportsRuLatestPublishedSquad("1090024123", "75", { fetchImpl });

  assert.equal(squad?.tourId, "tour-1");
  assert.equal(squad?.players[0].providerPlayerId, "player-1");
  assert.equal(queries.length, 2);
  assert.equal(queries.some((query) => query.includes('tourID: "tour-2"')), false);
});

test("expected Sports.ru tour ID skips an exposed future current squad and loads the matching archive", async () => {
  const queries: string[] = [];
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const query = JSON.parse(String(init?.body ?? "{}"))?.query as string;
    queries.push(query);
    if (query.includes("squads(input:")) {
      return jsonResponse({ data: { fantasyQueries: { squads: [{
        id: "squad-1",
        name: "My team",
        createdAt: "2026-07-30T10:00:00Z",
        season: {
          id: "75",
          tournament: { name: "Russia", webName: "russia" },
          currentTour: { id: "tour-2", name: "2 тур", status: "OPENED" },
          tours: [
            { id: "tour-1", name: "1 тур", status: "FINISHED", finishedAt: "2026-07-25T20:00:00Z" },
            { id: "tour-2", name: "2 тур", status: "OPENED", startedAt: "2026-07-31T10:00:00Z" }
          ]
        },
        currentTourInfo: {
          tour: { id: "tour-2", name: "2 тур", status: "OPENED" },
          totalPrice: 100,
          currentBalance: 0,
          players: [{
            seasonPlayer: { id: "future-player", name: "Future Player", price: 7, role: "FORWARD", team: { name: "Future" }, statObject: null },
            isCaptain: true,
            isViceCaptain: false,
            isStarting: true,
            substitutePriority: null
          }]
        }
      }] } } });
    }
    assert.match(query, /tourID: "tour-1"/);
    return jsonResponse({ data: { fantasyQueries: { squadTourInfo: {
      tour: { id: "tour-1", name: "1 тур", status: "FINISHED", finishedAt: "2026-07-25T20:00:00Z" },
      totalPrice: 96,
      currentBalance: 4,
      players: [{
        seasonPlayer: { id: "published-player", name: "Published Player", price: 6, role: "GOALKEEPER", team: { name: "Published" }, statObject: null },
        isCaptain: false,
        isViceCaptain: false,
        isStarting: true,
        substitutePriority: null
      }]
    } } } });
  }) as typeof fetch;

  const squad = await fetchSportsRuLatestPublishedSquad("1090024123", "75", {
    fetchImpl,
    expectedTourId: "tour-1"
  });

  assert.equal(squad?.tourId, "tour-1");
  assert.equal(squad?.players[0].providerPlayerId, "published-player");
  assert.equal(queries.length, 2);
  assert.equal(queries.some((query) => query.includes('tourID: "tour-2"')), false);
});

function jsonResponse(value: unknown) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}
