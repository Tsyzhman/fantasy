/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import type { PrismaClient } from '@prisma/client';
import { archiveDailyLimit, archiveSchedule, cachedSchedule, archiveSweep, archiveCalendarManifest, archivePending, archiveMatchCursor, archiveMatchRows, isArchiveLeagueGame, refreshOfficialArchive } from './archive-protocol-sync';
import type { MobileMatch } from '@/providers/khl-mobile/calendar';

test('archived calendar excludes all four All-Star games but keeps league clubs', () => {
  const match = (home: string, away: string) => ({ home: { officialId: home }, away: { officialId: away } }) as MobileMatch;
  for (const pair of [['923', '922'], ['924', '807'], ['924', '922'], ['807', '923']]) {
    assert.equal(isArchiveLeagueGame(match(...pair as [string, string])), false);
  }
  assert.equal(isArchiveLeagueGame(match('53', '1')), true);
  assert.equal(isArchiveLeagueGame(match('568', '719')), true);
});

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#protocols */
test("archive checkpoints survive expiry, restart, calendar reordering and reject corrupt rows", () => {
  const ids = Array.from({ length: 748 }, (_, i) => String(i + 1));
  let seen = new Set<string>();
  for (let day = 0; day < 7; day++) {
    for (const id of archivePending(ids, seen).slice(0, archiveDailyLimit)) seen.add(id);
    seen = new Set([...seen]);
    ids.reverse();
  }
  assert.equal(archivePending(ids, seen).length, 0);
  assert.deepEqual(archivePending([...ids, "749"], seen), ["749"]);
  assert.throws(() => archivePending([...ids, "2"], seen), /INVALID/);
  const rows = [{ officialPlayerId: "12", teamName: "Club", birthDate: undefined }] as Parameters<typeof archiveMatchCursor>[1];
  const saved = JSON.parse(JSON.stringify(archiveMatchCursor("1", rows)));
  assert.equal(archiveMatchRows("1", saved)[0].officialPlayerId, "12");
  assert.throws(() => archiveMatchRows("2", saved), /INVALID/);
  saved.rows[0].teamName = "Other";
  assert.throws(() => archiveMatchRows("1", saved), /INVALID/);
});

test("a reordered archive calendar survives restart but a replacement ID cannot mask a missing game", () => {
  const manifest = archiveCalendarManifest(["1", "3", "2"], 3);
  assert.deepEqual(archiveCalendarManifest(["2", "3", "1"], 3, manifest), manifest);
  assert.throws(() => archiveCalendarManifest(["2", "4", "1"], 3, manifest), /INCOMPLETE/);
  assert.throws(() => archiveCalendarManifest(["2", "1"], 3), /INCOMPLETE/);
  assert.throws(() => archiveCalendarManifest(["1", "2"], 0, { ...manifest, ids: ["1"] }), /MANIFEST_INVALID/);
  assert.deepEqual(archiveCalendarManifest(["4", "1", "2", "3"], 3, manifest).ids, ["1", "2", "3", "4"]);
});

test("roster changes and retry checkpoints never extend the protocol verification deadline", () => {
  const d = 86400000, checked = new Date("2026-02-01Z");
  const prior = { parser: "khl-protocol-v2", hash: "old", verifiedAt: checked.toISOString() };
  const republished = new Date(+checked + d * 6);
  assert.equal(archiveSweep(prior, republished, +republished).start, 0);
  assert.equal(archiveSweep(prior, republished, +checked + d * 7).start, +checked);
  assert.equal(archiveSweep({ previousSuccessAt: prior.verifiedAt, parser: prior.parser }, republished, +republished).start, 0);
  assert.equal(archiveSweep({ ...prior, parser: "old" }, checked, +republished).reusable, false);
  assert.equal(archiveSweep(null, undefined, +checked).reusable, false);
  assert.throws(() => archiveSweep({ verifiedAt: "invalid" }, undefined, +checked), /TIMESTAMP/);
});

test("archive schedule is scoped to the season and stage, expires and rejects corrupted dates", () => {
  const now = new Date(), games = [{ officialMatchId: "123", startsAt: now.toISOString() }];
  const cursor = archiveSchedule(games, "370", "1369");
  assert.deepEqual(cachedSchedule(cursor, now, "370", "1369", +now), games);
  assert.equal(cachedSchedule(cursor, now, "370", "1369", +now + 7 * 86400000), undefined);
  assert.equal(cachedSchedule(cursor, now, "370", "99", +now), undefined);
  assert.equal(cachedSchedule(cursor, now, "371", "1369", +now), undefined);
  cursor.games[0].startsAt = "2024-01-01";
  assert.equal(cachedSchedule(cursor, now, "370", "1369", +now), undefined);
});

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations
 * Run the real collector with a persistent in-memory checkpoint store, no DB or upstream. */
function archiveFixture(t: TestContext, ids: string[]) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T19:00:00Z') });
  const transport = process.env.KHL_PROTOCOL_TRANSPORT;
  delete process.env.KHL_PROTOCOL_TRANSPORT;
  t.after(() => { if (transport !== undefined) process.env.KHL_PROTOCOL_TRANSPORT = transport; });
  const source = readFileSync('src/providers/khl-mobile/fixtures/protocol-902038.json', 'utf8');
  const requests: string[] = [];
  const invalid = new Map<string, string>();
  const behavior = { http: 200, storageFailure: false, cachedInvalid: false, corrupt: false };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const id = /\/game\/1369\/(\d+)\/protocol\//.exec(url)![1];
    requests.push(id);
    const body = invalid.get(id) ?? source.replaceAll('1436', '1369').replaceAll('902038', id);
    return new Response(body, { status: behavior.http });
  });
  type Entry = { scope: string; jobType: string; completedAt: Date; cursor: unknown };
  const saved = new Map<string, Entry>();
  const index = (key: Pick<Entry, 'scope' | 'jobType'>) => key.scope + '|' + key.jobType;
  const checkpoints = {
    findUnique: async ({ where }: { where: { provider_scope_jobType: Entry } }) => saved.get(index(where.provider_scope_jobType)),
    findMany: async ({ where }: { where: { scope: string | { in: string[] }; jobType?: string; completedAt?: { gt: Date } } }) => {
      const { scope } = where;
      return [...saved.values()].filter(r => typeof scope === 'string' ? r.scope === scope
        : scope.in.includes(r.scope) && r.jobType === where.jobType && (!where.completedAt || r.completedAt > where.completedAt.gt));
    },
    count: async ({ where }: { where: { scope: { startsWith: string }; jobType: { startsWith: string }; completedAt: { gte: Date } } }) =>
      [...saved.values()].filter(r => r.scope.startsWith(where.scope.startsWith) && r.jobType.startsWith(where.jobType.startsWith) && r.completedAt >= where.completedAt.gte).length,
    upsert: async ({ create }: { create: Entry }) => {
      if (behavior.storageFailure && create.jobType.startsWith('PARSED:')) throw new Error('STORAGE_FAILED');
      saved.set(index(create), create);
    },
    deleteMany: async ({ where }: { where: Entry }) => {
      const current = saved.get(index(where));
      if (current && +current.completedAt === +where.completedAt) saved.delete(index(where));
    }
  };
  const empty = { findMany: async () => [] };
  const raw = gzipSync('{}');
  const db = {
    khlContest: { findUniqueOrThrow: async () => ({ season: { seasonKey: '2026/2027' } }) },
    khlFantasyPlayer: empty, khlExternalEntityMap: empty, khlHistoricalSeason: empty, khlProviderCheckpoint: checkpoints,
    khlRawPayload: { findFirst: async ({ where }: { where: { contentHash?: string } }) =>
      where.contentHash ? { id: 'existing' } : behavior.corrupt ? { compressed: Buffer.from('broken') } : behavior.cachedInvalid ? { compressed: raw } : null },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run({ khlProviderCheckpoint: checkpoints, $queryRaw: async () => [] })
  } as unknown as PrismaClient;
  const calendar = ids.map(officialMatchId => ({ officialMatchId, startsAt: '2026-02-01T10:00:00Z', officialSeasonId: '1369', stageId: '370' })) as MobileMatch[];
  const run = (deadline?: number) => refreshOfficialArchive(db, 'c', { calendar, deadline });
  const attempts = () => (saved.get('c|ATTEMPTS:2025/2026')?.cursor as { attempts: number })?.attempts;
  return { saved, behavior, invalid, requests, run, attempts };
}

test('one invalid archive match never blocks its peers or permits partial publication', async t => {
  const f = archiveFixture(t, ['1', '2', '3']);
  f.invalid.set('1', '{}');
  f.invalid.set('2', '{');
  const first = await f.run();
  assert.equal(first.remaining, 2);
  assert.deepEqual(f.requests, ['1', '2', '3']);
  assert.equal(f.saved.has('c|2025/2026'), false);
  assert.equal(f.attempts(), 3);
  assert.equal((await f.run()).remaining, 2);
  assert.equal(f.requests.length, 3);
  t.mock.timers.tick(50 * 60_000);
  f.invalid.clear();
  const result = await f.run();
  assert.ok('matches' in result && result.matches === 3);
  assert.deepEqual(f.requests, ['1', '2', '3', '1', '2']);
  assert.equal(f.attempts(), 5);
  assert.equal([...f.saved.values()].filter(r => r.jobType.startsWith('INVALID:')).length, 0);
});

test('failed attempts exhaust the daily allowance across restarts without starving unseen matches', async t => {
  const f = archiveFixture(t, Array.from({ length: 109 }, (_, i) => String(i + 1)));
  f.behavior.cachedInvalid = true;
  const deadline = () => Date.now() + 60_000;
  assert.equal((await f.run(deadline())).remaining, 109);
  assert.equal(f.attempts(), 108);
  t.mock.timers.tick(51 * 60_000);
  assert.equal((await f.run(deadline())).remaining, 109);
  assert.equal(f.attempts(), 108);
  assert.equal(f.requests.length, 0);
  t.mock.timers.tick(69 * 60_000);
  f.behavior.cachedInvalid = false;
  assert.equal((await f.run()).remaining, 99);
  assert.equal(f.attempts(), 10);
  assert.equal(f.requests[0], '109');
});

test('first deployment counts existing parsed matches until Moscow midnight and never hides transport failures', async t => {
  const f = archiveFixture(t, ['1', '2']);
  for (let i = 0; i < 108; i++) {
    f.saved.set('legacy' + i, { scope: 'c:2025/2026:' + (i + 3), jobType: 'PARSED:khl-protocol-v2:1369', completedAt: new Date(), cursor: {} });
  }
  t.mock.timers.tick(2 * 3_600_000 - 1);
  assert.equal((await f.run()).remaining, 2);
  assert.equal(f.attempts(), 108);
  assert.equal(f.requests.length, 0);
  t.mock.timers.tick(1);
  f.behavior.http = 429;
  await assert.rejects(f.run(), /PROTOCOL_HTTP_429/);
  assert.equal(f.attempts(), 1);
  await assert.rejects(f.run(), /PROTOCOL_HTTP_429/);
  assert.deepEqual(f.requests, ['1']);
});

test('a failed archive write consumes its attempt and aborts the pass', async t => {
  const f = archiveFixture(t, ['1', '2']);
  f.behavior.storageFailure = true;
  await assert.rejects(f.run(), /STORAGE_FAILED/);
  assert.equal(f.attempts(), 1);
  assert.deepEqual(f.requests, ['1']);
});

test('a current official endpoint may pause the archive without consuming a request or renewing the local pause', async t => {
  const f = archiveFixture(t, ['1']);
  f.saved.set('www.khl.ru|ACCESS', { scope: 'www.khl.ru', jobType: 'ACCESS', completedAt: new Date(), cursor: {} });
  await assert.rejects(f.run(), /KHL_OFFICIAL_SOURCE_BACKOFF/);
  assert.equal(f.attempts(), undefined);
  assert.equal(f.requests.length, 0);
  assert.equal(f.saved.has('c|2025/2026'), false);
  t.mock.timers.tick(86400000);
  assert.equal((await f.run()).remaining, 0);
  assert.deepEqual(f.requests, ['1']);
});

test('corrupt compressed responses are rejected once and bypassed on the next eligible fetch', async t => {
  const f = archiveFixture(t, ['1']);
  f.behavior.corrupt = true;
  assert.equal((await f.run()).remaining, 1);
  assert.equal(f.requests.length, 0);
  t.mock.timers.tick(3600000);
  assert.equal((await f.run()).remaining, 0);
  assert.deepEqual(f.requests, ['1']);
});
