/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { refreshHistoricalSeason } from "./historical-season";

const day = 86_400_000;
const seasonKey = "2025/2026";
const absent = { seasonKey, providerSeasonId: null, games: 0 };
const current = (id: string) => ({
  url: `https://www.sports.ru/fantasy/hockey/player/info/107/${id}.html`,
  html: `<a class="go-to-page" href="/tags/${id}/"></a><h1>Player ${id}</h1>
    <select id="slt"><option value="23" selected>2026/2027</option></select>
    <table class="profile-table"><tr><td><a href="https://www.sports.ru/hockey/club/club/">Club</a></td></tr>
    <tr><td>Защитник</td></tr></table><div id="stat"></div><div id="calendar">
    <table class="stat-table"><thead><tr><td>Дата</td><td>Соперник</td><td></td><td>Счет</td></tr></thead></table></div>`,
});

type Check = { scope: string; completedAt: Date; cursor: Record<string, unknown> };
function setup(t: TestContext, size: number) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-01T04:00:00Z") });
  t.mock.method(globalThis, "setTimeout", (resolve: () => void, delay: number) => {
    assert.equal(delay, 300);
    t.mock.timers.tick(delay);
    resolve();
  });
  const pool = Array.from({ length: size }, (_, i) => {
    const id = String(1000 + i);
    return { id, playerId: `player-${id}`, providerPlayerId: id, providerTagId: id, position: "D" };
  });
  const checks = new Map<string, Check>();
  const db = {
    khlContest: { findUniqueOrThrow: async () => ({ providerContestId: "107", season: { seasonKey: "2026/2027" } }) },
    khlFantasyPlayer: { findMany: async () => pool },
    khlProviderCheckpoint: {
      findMany: async ({ where }: { where: { provider: string; jobType: string; scope: { in: string[] } } }) => {
        assert.equal(where.provider, "SPORTS_RU_ARCHIVE");
        assert.equal(where.jobType, `PREVIOUS:${seasonKey}`);
        return where.scope.in.flatMap(id => checks.get(id) ?? []);
      },
      upsert: async ({ create, update }: { create: Check; update: Omit<Check, "scope"> }) => {
        const { scope } = create;
        checks.set(scope, checks.has(scope) ? { scope, ...update } : create);
      },
    },
  } as unknown as PrismaClient;
  const calls: string[] = [];
  const read = async (_contest: string, id: string) => { calls.push(id); return current(id); };
  return { db, pool, checks, calls, read };
}

test("789 active profiles reach coverage on day 40 and finish another rotation without losing confirmed absences", async t => {
  const { db, pool, checks, calls, read } = setup(t, 789);
  const expected = pool.map(p => p.id);
  for (let d = 1; d <= 80; d++) {
    const result = await refreshHistoricalSeason(db, "contest", read);
    assert.equal(result.absent, 20);
    assert.equal(result.remaining, Math.max(0, 789 - d * 20));
    assert.equal(result.errors.length + result.deferredErrors.length, 0);
    assert.equal(new Set(calls.slice(-20)).size, 20);
    if (d >= 40) assert.equal(result.rechecksRemaining, 649);
    t.mock.timers.tick(day);
  }
  assert.deepEqual(calls.slice(0, 789), expected);
  assert.deepEqual(calls.slice(789, 1578), expected);
  assert.equal(checks.size, 789);
  assert.ok([...checks.values()].every(row => row.cursor.providerSeasonId === null && row.cursor.games === 0));
});

test("legacy positives and absences count, current mismatches and invalid checkpoints require a new check", async t => {
  const { db, pool, checks, calls, read } = setup(t, 5);
  const completedAt = new Date();
  const values = [
    absent, { seasonKey, providerSeasonId: "123", games: 48 }, { seasonKey },
    { ...absent, playerId: "other" }, { ...absent, seasonKey: "2024/2025" },
  ];
  values.forEach((cursor, i) => checks.set(pool[i].id, { scope: pool[i].id, cursor, completedAt }));
  const first = await refreshHistoricalSeason(db, "contest", read);
  assert.deepEqual(calls, ["1002", "1003", "1004"]);
  assert.equal(first.remaining, 0);
  assert.equal((await refreshHistoricalSeason(db, "contest", read)).absent, 0);
  t.mock.timers.tick(7 * day);
  const later = await refreshHistoricalSeason(db, "contest", read, { deadline: Date.now() });
  assert.equal(later.remaining, 0);
  assert.equal(later.rechecksRemaining, 5);
  assert.equal(calls.length, 3);
});

test("a real published archive uses the same deadline for both requests and records coverage only after import", async t => {
  const { db, pool, checks } = setup(t, 1);
  pool[0].providerTagId = "161159685";
  let writes = 0;
  const tx = {
    $queryRaw: async () => [],
    khlFantasyPlayer: { findMany: async () => [] },
    khlHistoricalSeason: {
      findUnique: async () => null, findMany: async () => [],
      upsert: async () => { assert.equal(checks.size, 0); writes++; },
    },
    khlContest: { updateMany: async () => {} },
  };
  Object.assign(db, { $transaction: (fn: (value: typeof tx) => unknown) => fn(tx) });
  const signals: (AbortSignal | undefined)[] = [];
  const result = await refreshHistoricalSeason(db, "contest", async (contest, id, signal, seasonId) => {
    signals.push(signal);
    const url = `https://www.sports.ru/fantasy/hockey/player/info/${contest}/${id}.html${seasonId ? `?s=${seasonId}` : ""}`;
    const html = readFileSync(`src/providers/sports-ru-hockey/fixtures/history-${seasonId ? "previous" : "skater"}.html`, "utf8");
    return { url, html };
  }, { deadline: Date.now() + 60_000 });
  assert.deepEqual(result.errors, []);
  assert.equal(result.imported, 1);
  assert.equal(result.remaining, 0);
  assert.equal(writes, 1);
  assert.equal(checks.get("1000")!.cursor.providerSeasonId, "1317639");
  assert.equal(signals.length, 2);
  assert.ok(signals[0] && signals[0] === signals[1]);
});

test("a failed recheck retains its last evidence, signals every pending error and recovers on an eligible retry", async t => {
  const { db, checks, calls, read } = setup(t, 1);
  await refreshHistoricalSeason(db, "contest", read);
  t.mock.timers.tick(7 * day);
  const failed = await refreshHistoricalSeason(db, "contest", async () => { throw new Error("HISTORY_SCHEMA_INVALID"); });
  const error = [{ player: "1000", message: "HISTORY_SCHEMA_INVALID" }];
  assert.deepEqual(failed.errors, error);
  assert.equal(failed.remaining, 1);
  assert.equal(failed.rechecksRemaining, 0);
  assert.equal(checks.get("1000")!.cursor.providerSeasonId, null);
  assert.equal(checks.get("1000")!.cursor.games, 0);
  t.mock.timers.setTime(checks.get("1000")!.completedAt.getTime() + 3_599_999);
  const cooling = await refreshHistoricalSeason(db, "contest", read);
  assert.deepEqual(cooling.deferredErrors, error);
  assert.equal(cooling.remaining, 1);
  t.mock.timers.tick(1);
  const interrupted = await refreshHistoricalSeason(db, "contest", read, { deadline: Date.now() });
  assert.deepEqual(interrupted.deferredErrors, error);
  assert.equal(interrupted.remaining, 1);
  assert.equal(calls.length, 1);
  const recovered = await refreshHistoricalSeason(db, "contest", read);
  assert.equal(recovered.remaining, 0);
  assert.equal(recovered.errors.length + recovered.deferredErrors.length, 0);
  assert.equal(calls.length, 2);
});

for (const status of [401, 403, 429]) {
  test(`HTTP ${status} stops the batch and pauses further reads until retry`, async t => {
    const { db, calls, read } = setup(t, 4);
    const failed = await refreshHistoricalSeason(db, "contest", async (_contest, id) => {
      calls.push(id);
      throw new Error(`SPORTS_RU_HTTP_${status}`);
    });
    assert.equal(failed.remaining, 4);
    assert.equal(failed.errors.length, 1);
    const paused = await refreshHistoricalSeason(db, "contest", read);
    assert.deepEqual(paused.deferredErrors, failed.errors);
    assert.deepEqual(calls, ["1000"]);
    t.mock.timers.tick(3_600_000);
    assert.equal((await refreshHistoricalSeason(db, "contest", read)).remaining, 0);
    assert.equal(calls.length, 5);
  });
}

test("a shared deadline stops before the archive request and leaves earlier checkpoints intact", async t => {
  const { db, checks, calls, read } = setup(t, 3);
  const result = await refreshHistoricalSeason(db, "contest", async (contest, id, signal) => {
    assert.ok(signal);
    const result = await read(contest, id);
    if (id === "1001") {
      result.html = result.html.replace("</select>", '<option value="15">2025/2026</option></select>');
      t.mock.timers.tick(1000);
    }
    return result;
  }, { deadline: Date.now() + 1000 });
  assert.equal(result.remaining, 2);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(calls, ["1000", "1001"]);
  assert.deepEqual([...checks.keys()], ["1000"]);
  await refreshHistoricalSeason(db, "contest", read);
  assert.deepEqual(calls.slice(2), ["1001", "1002"]);
});

test("deadline cancellation during a read leaves the previous evidence and its recheck date intact", async t => {
  const { db, checks, read } = setup(t, 1);
  await refreshHistoricalSeason(db, "contest", read);
  const before = checks.get("1000");
  t.mock.timers.tick(7 * day);
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  const result = await refreshHistoricalSeason(db, "contest", async (_contest, _id, signal) => {
    assert.equal(signal, controller.signal);
    controller.abort(new DOMException("Deadline reached", "TimeoutError"));
    throw controller.signal.reason;
  }, { deadline: Date.now() + 1000 });
  assert.equal(result.errors.length + result.deferredErrors.length, 0);
  assert.equal(result.remaining, 0);
  assert.equal(result.rechecksRemaining, 1);
  assert.equal(checks.get("1000"), before);
  assert.equal((await refreshHistoricalSeason(db, "contest", read)).absent, 1);
});

test("forced identity repair refreshes only the requested IDs and clears the resolved error", async t => {
  const { db, calls, read } = setup(t, 3);
  const scope = { providerPlayerIds: ["1001"], retrySelected: true };
  await refreshHistoricalSeason(db, "contest", async () => { throw new Error("HISTORY_IDENTITY_INVALID"); }, scope);
  const result = await refreshHistoricalSeason(db, "contest", read, scope);
  assert.equal(result.errors.length + result.deferredErrors.length, 0);
  assert.equal(result.remaining, 0);
  await refreshHistoricalSeason(db, "contest", read, scope);
  assert.deepEqual(calls, ["1001", "1001"]);
  await assert.rejects(refreshHistoricalSeason(db, "contest", read, { providerPlayerIds: ["1001", "1001"] }), /HISTORY_RETRY_SCOPE_INVALID/);
  await assert.rejects(refreshHistoricalSeason(db, "contest", read, { providerPlayerIds: ["9999"] }), /HISTORY_RETRY_SCOPE_INVALID/);
});
