/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Prisma, type PrismaClient } from "@prisma/client";
import { parsePublicPlayerPage } from "./public-player-page";
import { confirmedHistory, historyRows, profileHistory, recoverMissingPlayerHistory } from "./verified-player-history";

const now = new Date("2026-12-20T08:00:00Z");
const match = { id: 901, teamId: 37, opponentTeamId: 42, isHomeTeam: false, leagueId: 185,
  matchDate: { utcTime: "2026-11-03T19:00:00Z" }, goals: 1, assists: 0, minutesPlayed: 60, playedInMatch: true,
  onBench: false, ratingProps: { rating: 7.2 } };
const player = { id: 55, name: "Test", recentMatches: [match] };

test("public player pages must match the requested ID", () => {
  const page = '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({ props: { pageProps: { data: player } } }) + "</script>";
  assert.deepEqual(parsePublicPlayerPage(page, 55n), player);
  assert.throws(() => parsePublicPlayerPage(page, 54n));
  assert.throws(() => parsePublicPlayerPage("<html/>", 55n));
});

test("profile history uses distinct real games and preserves missing metrics", async () => {
  const bench = { ...match, id: 902, minutesPlayed: 0, playedInMatch: false, onBench: true, goals: 0, ratingProps: { rating: 0 } };
  const games = await confirmedHistory({ ...player, recentMatches: [match, match, bench] }, now,
    async () => { throw Error("No protocol lookup needed"); });
  const payload = { player: "55", checkedAt: now.toISOString(), games };
  const rows = historyRows(55n, payload, now);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].goals, 1);
  assert.equal(rows[0].minutes, 60);
  assert.equal(rows[0].started, null);
  assert.equal(rows[0].xg, null);
  assert.equal(rows[1].started, false);
  assert.equal(rows[1].rating, null);
  assert.equal(rows[1].minutes, 0);
  assert.equal(historyRows(56n, payload, now).length, 0);
  assert.equal(historyRows(55n, payload, new Date("2031-01-01")).length, 0);
});

test("reject conflicting duplicates, incomplete appearances, friendlies and unplayed fixtures", async () => {
  for (const change of [{ minutesPlayed: null }, { playedInMatch: false }, { opponentTeamId: 37 }, { cancelled: true },
    { finished: false }, { leagueId: 114 }, { matchDate: { utcTime: "2027-01-02" } }]) {
    assert.equal(profileHistory({ ...player, recentMatches: [{ ...match, ...change }] }, now).length, 0);
  }
  assert.throws(() => profileHistory({ ...player, recentMatches: [match, { ...match, minutesPlayed: 80 }] }, now));
  const shot = { playerId: 55, matchId: 901, teamId: 37, matchDate: match.matchDate.utcTime };
  assert.deepEqual(await confirmedHistory({ ...player, recentMatches: [], firstSeasonStats: { shotmap: [shot] } }, now,
    async () => ({ id: 901, status: "SCHEDULED" })), []);
});

test("retain only ten latest games", () => {
  const games = profileHistory({ ...player, recentMatches: Array.from({ length: 42 }, (_, i) =>
    ({ ...match, id: i + 1, matchDate: { utcTime: new Date(+now - (i+1) * 86400000).toISOString() } })) }, now);
  assert.equal(games.length, 10);
  assert.equal(games[9].id, 10);
});

const active = { leagueId: 47n, season: "2026/2027" };
const idle = { leagueId: 42n, season: active.season };
const gap = (id: number, leagueId = active.leagueId, verifiedHistory: unknown = null) =>
  ({ leagueId, playerId: BigInt(id), verifiedHistory });

// Neither the database nor any provider is contacted. Inspect the SQL budget
// and route only the bounded profile requests through synthetic responses.
function recovery(t: TestContext, rows: ReturnType<typeof gap>[]) {
  const mode = process.env.MACHETE_FOTMOB_PROVIDER_MODE;
  process.env.MACHETE_FOTMOB_PROVIDER_MODE = "unofficial";
  t.after(() => {
    if (mode === undefined) delete process.env.MACHETE_FOTMOB_PROVIDER_MODE;
    else process.env.MACHETE_FOTMOB_PROVIDER_MODE = mode;
  });
  const saved = new Map<bigint, Record<string, unknown>>();
  const emptyArchives = new Set<bigint>();
  const created: bigint[] = [];
  const changed = new Set<bigint>();
  const queries: Prisma.Sql[] = [];
  const ids: number[] = [];
  const db = {
    $queryRaw(parts: TemplateStringsArray, ...values: Prisma.Sql[]) {
      const query = Prisma.sql(parts, ...values);
      queries.push(query);
      return rows.filter(r => query.values.includes(r.leagueId)).slice(0, Number(query.values.at(-1)))
        .map(row => ({ ...row, verifiedHistory: saved.get(row.playerId) ?? row.verifiedHistory }));
    },
    playerArchiveFetchState: {
      updateMany({ where, data }: { where: { playerId: bigint; verifiedHistory: { equals: unknown } };
        data: { verifiedHistory: Record<string, unknown> } }) {
        const id = where.playerId;
        const prior = saved.get(id) ?? rows.find(r => r.playerId === id)?.verifiedHistory;
        assert.deepEqual(where.verifiedHistory.equals, prior ?? Prisma.AnyNull);
        assert.deepEqual(Object.keys(data), ["verifiedHistory"]);
        if (changed.has(id) || (!prior && !emptyArchives.has(id))) return { count: 0 };
        saved.set(id, data.verifiedHistory);
        return { count: 1 };
      },
      createMany({ data, skipDuplicates }: { data: { playerId: bigint; verifiedHistory: Record<string, unknown> }[];
        skipDuplicates: boolean }) {
        assert.equal(skipDuplicates, true);
        const entry = data[0];
        if (changed.has(entry.playerId)) return { count: 0 };
        created.push(entry.playerId);
        saved.set(entry.playerId, entry.verifiedHistory);
        return { count: 1 };
      }
    }
  } as unknown as PrismaClient;
  const responses = new Map<number, {
    status?: number; url?: string; redirected?: boolean; retry?: boolean; id?: number; matches?: unknown[]
  }>();
  const clock = { advance: 0 };
  t.mock.method(globalThis, "setTimeout", (fn: () => void, ms: number) => {
    assert.equal(ms, 450);
    if (clock.advance) t.mock.method(Date, "now", () => +new Date() + clock.advance);
    fn();
  });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const id = Number(url.split("/").at(-1));
    ids.push(id);
    const response = responses.get(id);
    const data = { ...player, id: response?.id ?? id, recentMatches: response?.matches ?? [] };
    const body = '<script id="__NEXT_DATA__">' + JSON.stringify({ props: { pageProps: { data } } }) + "</script>";
    return Object.defineProperties(new Response(body, {
      status: response?.status ?? 200,
      headers: { "content-type": "text/html", ...(response?.retry ? { "retry-after": "120" } : {}) }
    }), { url: { value: response?.url ?? url }, redirected: { value: response?.redirected ?? false } });
  });
  const run = (apply = true, primary = [active], spareScopes = [idle]) =>
    recoverMissingPlayerHistory(db, primary, apply, { spareScopes });
  return { run, responses, saved, ids, queries, clock, emptyArchives, changed, created };
}

test("first pass uses spare slots only after active leagues and never repeats idle probes", async t => {
  const old = { player: "7", games: [], checkedAt: "2001-01-01T00:00:00Z" };
  const other = { leagueId: 63n, season: "2024/2025" };
  const r = recovery(t, [gap(2), gap(3), gap(2, 42n), gap(4, 42n), gap(5, 42n), gap(6, 42n),
    gap(7, 42n, old), gap(8, 63n), gap(9, 42n, { player: "9", lastResult: "NOT_FOUND" })]);
  const options = [active, idle, idle, other];
  assert.equal((await r.run(true, [], options)).checked, 0);
  assert.equal(r.queries.length, 0);
  const first = await r.run(true, [active], options);
  assert.equal(first.spareChecked, 3);
  assert.deepEqual(r.ids, [2, 3, 4, 5, 6]);
  assert.equal(r.queries[0].values.at(-1), 1000);
  assert.equal(r.queries[1].values.at(-1), 998);
  assert.match(r.queries[1].sql, /s\.is_current/);
  assert.equal((await r.run(true, [active], options)).checked, 0);
  assert.equal(r.saved.size, 5);
});

test("one 48-profile budget and one 1000-membership budget cover both passes", async t => {
  const rows = [...Array.from({ length: 46 }, (_, i) => gap(i + 1)),
    ...Array.from({ length: 60 }, (_, i) => gap(i + 51, 42n))];
  const r = recovery(t, rows);
  const preview = await r.run(false);
  assert.equal(preview.checked, 48);
  assert.equal(preview.spareChecked, 2);
  assert.equal(r.saved.size, 0);
  assert.deepEqual(r.ids.slice(-3), [46, 51, 52]);
  rows.push(gap(47), gap(48));
  assert.equal((await r.run(false)).spareChecked, 0);
  assert.equal(r.queries.length, 3);
  rows.splice(0, rows.length, ...Array.from({ length: 1000 }, () => gap(1)), gap(1001, 42n));
  assert.equal((await r.run(false)).checked, 1);
  assert.equal(r.queries.length, 4);
});

test("empty confirmations and direct 404s defer retries without re-dating or deleting observations", async t => {
  const observation = new Date(Date.now() - 9 * 86400_000);
  const games = profileHistory({ ...player, recentMatches: [
    { ...match, matchDate: { utcTime: new Date(+observation - 86400_000).toISOString() } }
  ] }, observation);
  const original = { player: "55", checkedAt: observation.toISOString(), games };
  const r = recovery(t, [gap(55, 47n, original), gap(56, 47n, { ...original, player: "56" }), gap(57)]);
  r.responses.set(56, { status: 404 });
  r.responses.set(57, { status: 404 });
  const result = await r.run();
  assert.equal(result.errors, 2);
  assert.equal(result.recovered, 0);
  assert.equal(result.stopped, false);
  for (const id of [55n, 56n]) {
    const entry = r.saved.get(id)!;
    assert.equal(entry.lastResult, id === 55n ? "EMPTY" : "NOT_FOUND");
    assert.deepEqual(entry.games, original.games);
    assert.equal(historyRows(id, entry, new Date())[0].updatedAt.toISOString(), original.checkedAt);
  }
  assert.equal(r.saved.get(57n)?.checkedAt, undefined);
  assert.equal(r.saved.get(57n)?.games, undefined);
  assert.equal((await r.run()).checked, 0);
});

test("first evidence is identical on create and update, and stale writers preserve concurrent evidence", async t => {
  const r = recovery(t, [gap(1), gap(2), gap(3), gap(4, 47n, { player: "4", games: [] })]);
  r.emptyArchives.add(2n);
  r.changed.add(3n);
  r.changed.add(4n);
  const matches = [{ ...match, matchDate: { utcTime: new Date(Date.now() - 86400_000).toISOString() } }];
  for (const id of [1, 2, 3]) r.responses.set(id, { matches });
  r.responses.set(4, { status: 404 });
  const summary = await r.run();
  assert.equal(summary.recovered, 2);
  assert.equal(summary.errors, 1);
  assert.deepEqual(r.created, [1n]);
  assert.deepEqual(r.saved.get(1n), { ...r.saved.get(2n), player: "1" });
  assert.deepEqual([...r.saved.keys()], [1n, 2n]);
});

test("three exact misses stop across leagues, and access or identity failures always stop immediately", async t => {
  const r = recovery(t, [gap(1), gap(2, 42n), gap(3, 42n), gap(4, 42n)]);
  for (const id of [1, 2, 3, 4]) r.responses.set(id, { status: 404 });
  const failed = await r.run(false);
  assert.equal(failed.errors, 3);
  assert.equal(failed.stopped, true);
  assert.deepEqual(r.ids, [1, 2, 3]);
  for (const response of [
    { status: 401 }, { status: 403 }, { status: 429 }, { status: 500 }, { id: 2 },
    { status: 404, url: "https://example.test/players/1" }, { status: 404, url: "https://www.fotmob.com/players/2" },
    { status: 404, redirected: true }, { status: 404, retry: true }
  ]) {
    r.responses.set(1, response);
    const denied = await r.run();
    assert.equal(denied.stopped, true);
    assert.equal(denied.checked, 1);
    assert.equal(denied.spareChecked, 0);
    assert.equal(r.saved.size, 0);
  }
});

test("the two-minute budget is checked again after spacing requests", async t => {
  const r = recovery(t, [gap(1), gap(2, 42n)]);
  r.clock.advance = 120_000;
  const result = await r.run();
  assert.deepEqual(r.ids, [1]);
  assert.equal(result.stopped, true);
});
