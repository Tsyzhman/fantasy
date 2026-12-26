import assert from "node:assert/strict";
import test from "node:test";

import { withEnv } from "../../test-utils/env";
import { extractCompactTeamShortName, extractLeagueTeamsFromLeaguePayload, is_placeholder_team, UnofficialFotMobClient } from "./client";

class InspectableUnofficialFotMobClient extends UnofficialFotMobClient {
  getRequestIntervalMs() {
    return this.requestIntervalMs;
  }
}

test("normal standings payload still works", () => {
  const teams = extractLeagueTeamsFromLeaguePayload({
    table: [
      {
        data: {
          table: {
            all: [
              { id: 1, name: "Arsenal", shortName: "ARS" },
              { id: "2", name: "Chelsea" }
            ]
          }
        }
      }
    ],
    matches: [
      {
        home: { id: "99", name: "Fallback FC" }
      }
    ]
  });

  assert.deepEqual(teams, [
    { id: "1", name: "Arsenal", shortName: "ARS" },
    { id: "2", name: "Chelsea", shortName: undefined }
  ]);
});

test("real fixtures with home/away returns teams", () => {
  const teams = extractLeagueTeamsFromLeaguePayload({
    matches: [
      {
        home: { id: "101", name: "Argentina", shortName: "ARG" },
        away: { teamId: "102", teamName: "Brazil" },
        team: { id: "999", name: "Bracket Decoration" },
        opponent: { id: "998", name: "Generic Opponent" }
      }
    ]
  });

  assert.deepEqual(teams, [
    { id: "101", name: "Argentina", shortName: "ARG" },
    { id: "102", name: "Brazil", shortName: undefined }
  ]);
});

test("real fixtures with homeTeam/awayTeam returns teams", () => {
  const teams = extractLeagueTeamsFromLeaguePayload({
    groups: [
      {
        rounds: [
          {
            fixtures: [
              {
                match: {
                  homeTeam: { teamId: 201, teamName: "Canada" },
                  awayTeam: { id: 202, name: "Mexico" }
                }
              }
            ]
          }
        ]
      }
    ]
  });

  assert.deepEqual(teams, [
    { id: "201", name: "Canada", shortName: undefined },
    { id: "202", name: "Mexico", shortName: undefined }
  ]);
});

test("placeholder fixtures are ignored", () => {
  const teams = extractLeagueTeamsFromLeaguePayload({
    fixtures: [
      {
        home: { id: "401", name: "TBD" },
        away: { teamId: "402", teamName: "Winner Group A" }
      },
      {
        homeTeam: { teamId: "403", teamName: "1A" },
        awayTeam: { id: "404", name: "Победитель Группа B" }
      },
      {
        home: { id: "405", name: "W49" },
        away: { id: "406", name: "To be decided" }
      }
    ]
  });

  assert.deepEqual(teams, []);
});

test("mixed real and placeholder fixtures return only real teams", () => {
  const teams = extractLeagueTeamsFromLeaguePayload({
    rounds: [
      {
        match: {
          homeTeam: { teamId: 501, teamName: "Japan" },
          awayTeam: { teamId: 502, teamName: "Runner-up Group B" }
        }
      },
      {
        match: {
          homeTeam: { teamId: 503, teamName: "Germany" },
          awayTeam: { teamId: 504, teamName: "Unknown" }
        }
      }
    ]
  });

  assert.deepEqual(teams, [
    { id: "501", name: "Japan", shortName: undefined },
    { id: "503", name: "Germany", shortName: undefined }
  ]);
});

test("empty payload returns empty array", () => {
  assert.deepEqual(extractLeagueTeamsFromLeaguePayload({}), []);
});

test("duplicate teams are deduplicated and numeric ids are preferred", () => {
  const teams = extractLeagueTeamsFromLeaguePayload({
    fixtures: [
      {
        home: { name: "USA" },
        away: { id: "302", name: "Uruguay" }
      },
      {
        homeTeam: { teamId: "301", teamName: "USA" },
        awayTeam: { id: "302", name: "Uruguay" }
      },
      {
        home: { id: "not-a-fotmob-id", name: "South Korea" },
        away: { teamId: "303", teamName: "South Korea" }
      }
    ]
  });

  assert.deepEqual(teams, [
    { id: "301", name: "USA", shortName: undefined },
    { id: "302", name: "Uruguay", shortName: undefined },
    { id: "303", name: "South Korea", shortName: undefined }
  ]);
});

test("World Cup fallback warns when more than 48 teams remain after filtering", () => {
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };

  try {
    const matches = Array.from({ length: 25 }, (_, index) => ({
      home: { id: String(1000 + index * 2), name: `Team ${index * 2 + 1}` },
      away: { id: String(1001 + index * 2), name: `Team ${index * 2 + 2}` }
    }));

    const teams = extractLeagueTeamsFromLeaguePayload({ matches }, { leagueId: "77", season: "2026" });

    assert.equal(teams.length, 50);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /World Cup fallback extracted 50 teams/);
  } finally {
    console.warn = originalWarn;
  }
});

test("placeholder team detection covers known playoff labels", () => {
  for (const name of ["TBD", "TBA", "Winner Group A", "Runner-up Group B", "1A", "B2", "W49", "L50", "To be decided", "Unknown", "Placeholder", "Победитель", "Группа A"]) {
    assert.equal(is_placeholder_team(name), true, name);
  }

  assert.equal(is_placeholder_team("Argentina"), false);
});

test("unofficial client uses a safe request interval by default", async () => {
  await withEnv({ MACHETE_FOTMOB_REQUEST_INTERVAL_MS: undefined }, async () => {
    assert.equal(new InspectableUnofficialFotMobClient().getRequestIntervalMs(), 1500);
  });
});

test("team payload prefers FotMob compact fixture code for the requested team", () => {
  const payload = {
    details: { id: 9760, name: "CSKA Moscow", shortName: "CSKA" },
    table: [
      {
        nextOpponent: {
          9760: [
            "49694",
            "Baltika",
            "5847120",
            { id: "9760", name: "CSKA Moscow", shortName: "CSM" },
            { id: "49694", name: "Baltika", shortName: "BAT" }
          ]
        }
      }
    ]
  };

  assert.equal(extractCompactTeamShortName(payload, "9760"), "CSM");
  assert.equal(extractCompactTeamShortName(payload, "49694"), "BAT");
});

test("team payload ignores long or unrelated next-opponent labels", () => {
  const payload = {
    table: [
      {
        nextOpponent: {
          1: [{ id: "1", shortName: "Manchester United" }, { id: "2", shortName: "ARS" }]
        }
      }
    ]
  };

  assert.equal(extractCompactTeamShortName(payload, "1"), undefined);
});

test("unofficial client allows request throttling to be disabled explicitly", async () => {
  await withEnv({ MACHETE_FOTMOB_REQUEST_INTERVAL_MS: "0" }, async () => {
    assert.equal(new InspectableUnofficialFotMobClient().getRequestIntervalMs(), 0);
  });
});

test("unofficial client fetches matchDetails via the playbyplay next-data endpoint", async () => {
  await withEnv({ MACHETE_FOTMOB_REQUEST_INTERVAL_MS: "0" }, async () => {
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);

      if (url === "https://www.fotmob.com" || url === "https://www.fotmob.com/") {
        return textResponse(`<html><script>"buildId":"abc"</script></html>`);
      }

      if (url.includes("/api/data/match?")) {
        return jsonResponse({
          id: 4813565,
          home: { id: 8678, name: "AFC Bournemouth", score: 2 },
          away: { id: 9825, name: "Arsenal", score: 3 },
          status: { finished: true, utcTime: "2026-01-03T17:30:00.000Z" }
        });
      }

      if (url === "https://www.fotmob.com/_next/data/abc/match/4813565/playbyplay.json") {
        return jsonResponse({
          pageProps: {
            general: { matchId: "4813565", leagueId: 47, homeTeam: { id: 8678 }, awayTeam: { id: 9825 } },
            header: { status: { finished: true }, teams: [{ score: 2 }, { score: 3 }] },
            content: { matchFacts: {}, playerStats: {}, shotmap: { shots: [] }, stats: {}, lineup: {} }
          }
        });
      }

      throw new Error(`Unexpected fetch ${url}`);
    }) as typeof fetch;

    try {
      const details = await new UnofficialFotMobClient().getFixtureDetails("4813565");
      assert.equal((details.raw as { general?: { matchId?: string } }).general?.matchId, "4813565");
      assert.equal(urls.some((u) => u.includes("/api/data/matchDetails")), false, "must not hit signed matchDetails");
      assert.equal(urls.some((u) => u.includes("/playbyplay.json")), true, "must use playbyplay endpoint");
      assert.equal(urls.filter((u) => u === "https://www.fotmob.com" || u === "https://www.fotmob.com/").length, 1, "buildId fetched once");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("fixture discovery reports a provider authorization failure after one request", async () => {
  await withEnv({ MACHETE_FOTMOB_API_ATTEMPTS: "3", MACHETE_FOTMOB_REQUEST_INTERVAL_MS: "0" }, async () => {
    const originalFetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts += 1;
      return new Response(null, { status: 401 });
    };
    try {
      await assert.rejects(new UnofficialFotMobClient().getFixtures("63", "2026/2027"), /401 Unauthorized for \/data\/leagues/);
      assert.equal(attempts, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
test("a silent access challenge opens only that resource's circuit for this run", async () => {
  await withEnv({ MACHETE_FOTMOB_API_ATTEMPTS: "3", MACHETE_FOTMOB_REQUEST_INTERVAL_MS: "0" }, async () => {
    const originalFetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = async (input) => {
      attempts++;
      if (String(input).includes("/data/leagues")) return Response.json({ code: "TURNSTILE_SILENT" }, { status: 403 });
      if (String(input).includes("playbyplay")) return Response.json({ pageProps: { general: { matchId: "123" }, content: { matchFacts: {} } } });
      return new Response('{"buildId":"test"}');
    };
    try {
      const client = new UnofficialFotMobClient();
      await assert.rejects(client.getLeague("47"), /403 Forbidden.*TURNSTILE_SILENT/);
      await assert.rejects(client.getFixtures("47"), /403 Forbidden.*TURNSTILE_SILENT/);
      assert.equal(attempts, 1);
      await client.getKnownMatchPage("123");
      assert.equal(attempts, 3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("unofficial client retries transient FotMob API failures", async () => {
  await withEnv(
    {
      MACHETE_FOTMOB_API_ATTEMPTS: "2",
      MACHETE_FOTMOB_REQUEST_INTERVAL_MS: "0",
      MACHETE_FOTMOB_RETRY_BASE_DELAY_MS: "0",
      MACHETE_FOTMOB_RETRY_JITTER_MS: "0"
    },
    async () => {
      const originalFetch = globalThis.fetch;
      const originalWarn = console.warn;
      let attempts = 0;
      console.warn = () => undefined;

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (/\/api\/data\/leagues\?/.test(url)) return jsonResponse({});
        assert.match(url, /\/api\/data\/fixtures\?/);
        attempts += 1;

        if (attempts === 1) {
          return new Response("temporarily unavailable", { status: 503, statusText: "Service Unavailable" });
        }

        return jsonResponse([
          {
            id: 4813565,
            home: { id: 8678, score: 2 },
            away: { id: 9825, score: 3 },
            status: { finished: true, utcTime: "2026-01-03T17:30:00.000Z" }
          }
        ]);
      }) as typeof fetch;

      try {
        const fixtures = await new UnofficialFotMobClient().getFixtures("47", "2025/2026");

        assert.equal(attempts, 2);
        assert.equal(fixtures.length, 1);
        assert.equal(fixtures[0]?.id, "4813565");
      } finally {
        globalThis.fetch = originalFetch;
        console.warn = originalWarn;
      }
    }
  );
});

test("unofficial fixture discovery preserves league round numbers and scoreStr results", async () => {
  await withEnv({ MACHETE_FOTMOB_REQUEST_INTERVAL_MS: "0" }, async () => {
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      assert.match(url, /\/api\/data\/leagues\?/);
      return jsonResponse({
        fixtures: {
          allMatches: [
            {
              id: 5795363,
              round: "1",
              home: { id: 9825 },
              away: { id: 8669 },
              status: { finished: true, scoreStr: "1 - 3", utcTime: "2026-08-21T19:00:00.000Z" }
            }
          ]
        }
      });
    }) as typeof fetch;

    try {
      const fixtures = await new UnofficialFotMobClient().getFixtures("47", "2026/2027");

      assert.equal(fixtures.length, 1);
      assert.equal(fixtures[0]?.round, "1");
      assert.equal(fixtures[0]?.status, "FINISHED");
      assert.equal(fixtures[0]?.homeScore, 1);
      assert.equal(fixtures[0]?.awayScore, 3);
      assert.equal(urls.some((url) => url.includes("/api/data/fixtures?")), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("unofficial client refetches buildId after a stale playbyplay 404", async () => {
  await withEnv({ MACHETE_FOTMOB_REQUEST_INTERVAL_MS: "0" }, async () => {
    const originalFetch = globalThis.fetch;
    let buildIdRequests = 0;
    let staleAttempt = false;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);

      if (url === "https://www.fotmob.com" || url === "https://www.fotmob.com/") {
        buildIdRequests += 1;
        return textResponse(`<html><script>"buildId":"${buildIdRequests === 1 ? "stale" : "fresh"}"</script></html>`);
      }

      if (url.includes("/api/data/match?")) {
        return jsonResponse({
          id: 4813565,
          home: { id: 1, score: 0 },
          away: { id: 2, score: 0 },
          status: { finished: true, utcTime: "2026-01-03T17:30:00.000Z" }
        });
      }

      if (url === "https://www.fotmob.com/_next/data/stale/match/4813565/playbyplay.json") {
        staleAttempt = true;
        return new Response("not found", { status: 404 });
      }

      if (url === "https://www.fotmob.com/_next/data/fresh/match/4813565/playbyplay.json") {
        return jsonResponse({
          pageProps: {
            general: { matchId: "4813565", leagueId: 47, homeTeam: { id: 1 }, awayTeam: { id: 2 } },
            header: { status: { finished: true }, teams: [{ score: 0 }, { score: 0 }] },
            content: { playerStats: {} }
          }
        });
      }

      throw new Error(`Unexpected fetch ${url}`);
    }) as typeof fetch;

    try {
      const details = await new UnofficialFotMobClient().getFixtureDetails("4813565");
      assert.equal((details.raw as { general?: { matchId?: string } }).general?.matchId, "4813565");
      assert.ok(staleAttempt, "must try stale buildId first");
      assert.equal(buildIdRequests, 2, "buildId must be refetched after the stale 404");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
test("match data 404 with a cached homepage verifies a newer match page and reuses its build", async () => {
  await withEnv({ MACHETE_FOTMOB_REQUEST_INTERVAL_MS: "0" }, async () => {
    const originalFetch = globalThis.fetch;
    const paths: string[] = [];
    const page = (matchId: string) => ({ general: { matchId }, content: { playerStats: {} } });
    globalThis.fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path === "/") return textResponse('{"buildId":"old"}');
      if (path === "/_next/data/old/match/123/playbyplay.json") return new Response("", { status: 404 });
      if (path === "/match/123/playbyplay") return textResponse(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        buildId: "fresh-id", page: "/match/[matchId]/playbyplay", query: { matchId: "123" }, props: { pageProps: page("123") }
      })}</script>`);
      assert.equal(path, "/_next/data/fresh-id/match/456/playbyplay.json");
      return jsonResponse({ pageProps: page("456") });
    };
    try {
      const client = new UnofficialFotMobClient();
      assert.deepEqual(await client.getKnownMatchPage("123"), page("123"));
      assert.deepEqual(await client.getKnownMatchPage("456"), page("456"));
      assert.deepEqual(paths, ["/", "/_next/data/old/match/123/playbyplay.json", "/", "/match/123/playbyplay", "/_next/data/fresh-id/match/456/playbyplay.json"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
test("cached homepage cannot bless a mismatched match, invalid build, missing details or a challenge", async () => {
  await withEnv({ MACHETE_FOTMOB_REQUEST_INTERVAL_MS: "0" }, async () => {
    const originalFetch = globalThis.fetch;
    try {
      for (const change of [
        { buildId: "old" }, { buildId: "../other" }, { page: "/other" }, { query: { matchId: "999" } },
        { props: { pageProps: { general: { matchId: "999" }, content: { lineup: {} } } } },
        { props: { pageProps: { general: { matchId: "123" } } } }
      ]) {
        globalThis.fetch = async input => {
          const path = new URL(String(input)).pathname;
          if (path === "/") return textResponse('{"buildId":"old"}');
          if (path.includes("/_next/")) return new Response("", { status: 404 });
          return textResponse(`<script type="application/json" id="__NEXT_DATA__">${JSON.stringify({
            buildId: "new", page: "/match/[matchId]/playbyplay", query: { matchId: "123" },
            props: { pageProps: { general: { matchId: "123" }, content: { lineup: {} } } }, ...change
          })}</script>`);
        };
        await assert.rejects(new UnofficialFotMobClient().getKnownMatchPage("123"), /Unverified|mismatch|missing detailed/);
      }
      for (const status of [401, 403, 429]) {
        const paths: string[] = [];
        globalThis.fetch = async input => {
          const path = new URL(String(input)).pathname;
          paths.push(path);
          return path === "/" ? textResponse('{"buildId":"old"}') : new Response("", { status });
        };
        const client = new UnofficialFotMobClient();
        await assert.rejects(client.getKnownMatchPage("123"), new RegExp(String(status)));
        await assert.rejects(client.getKnownMatchPage("456"), new RegExp(String(status)));
        assert.deepEqual(paths, ["/", "/_next/data/old/match/123/playbyplay.json"]);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
test("the history deadline cancels in-flight confirmations and prevents retries and further requests", async () => {
  await withEnv({ MACHETE_FOTMOB_REQUEST_INTERVAL_MS: "0" }, async () => {
    const controller = new AbortController();
    const client = new UnofficialFotMobClient(controller.signal);
    let aborted = false;
    const original = globalThis.fetch;
    const calls: string[] = [];
    try {
      globalThis.fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        calls.push(path);
        if (path === "/") return textResponse('{"buildId":"ok"}');
        controller.abort(new Error("HISTORY_BUDGET"));
        aborted = init?.signal?.aborted === true;
        throw new Error("transport cancelled");
      };
      await assert.rejects(client.getKnownMatchPage("123"), /HISTORY_BUDGET/);
      await assert.rejects(client.getKnownMatchPage("456"), /HISTORY_BUDGET/);
      assert.equal(aborted, true);
      assert.deepEqual(calls, ["/", "/_next/data/ok/match/123/playbyplay.json"]);
    } finally {
      globalThis.fetch = original;
    }
  });
});

function textResponse(body: string) {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/html" }
  });
}
