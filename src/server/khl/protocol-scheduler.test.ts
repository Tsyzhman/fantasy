/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#runtime */
import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyProtocolBatches, drainProtocolQueue, protocolQueueOrder, isProtocolValidationError, protocolRefreshDue, protocolRefreshPriority } from './protocol-scheduler';

test('protocol corrections are incremental and same-hour retries do not redownload settled facts', () => {
  const now = new Date('2026-09-20T12:22:00Z');
  const ago = (hours: number) => new Date(now.getTime() - hours * 3600000);
  assert.equal(protocolRefreshDue(ago(3), undefined, now), true);
  assert.equal(protocolRefreshDue(ago(3), ago(0.1), now), false);
  assert.equal(protocolRefreshDue(ago(3), ago(1), now), true);
  assert.equal(protocolRefreshDue(ago(100), ago(2), now), false);
  assert.equal(protocolRefreshDue(ago(100), ago(24), now), true);
  assert.equal(protocolRefreshDue(ago(300), ago(25), now), false);
  assert.equal(protocolRefreshDue(ago(300), ago(169), now), true);
});

test('incomplete protocol retries next hour even for old matches; access and lease failures remain global', () => {
  const now = new Date('2026-09-20T12:22:00Z'), old = new Date('2026-09-01T12:00:00Z');
  assert.equal(protocolRefreshDue(old, new Date(now.getTime() - 10 * 60000), now, true), false);
  assert.equal(protocolRefreshDue(old, new Date(now.getTime() - 60 * 60000), now, true), true);
  for (const message of ['PROTOCOL_COVERAGE_INVALID', 'PROTOCOL_MATCH_INVALID', 'PROTOCOL_CLUB_MISMATCH', 'DNP_STATS_CONFLICT']) assert.equal(isProtocolValidationError(message), true);
  for (const message of ['PROTOCOL_HTTP_403', 'PROTOCOL_HTTP_429', 'LEASE_LOST', 'Database unavailable']) assert.equal(isProtocolValidationError(message), false);
});

test('new and previously incomplete protocols are retried ahead of stale corrections', () => {
  const now = new Date('2026-12-01T12:22:00Z');
  const old = new Date('2026-09-01T12:00:00Z');
  const recent = new Date('2026-11-30T12:00:00Z');
  const completed = new Date('2026-11-29T12:00:00Z');
  assert.ok(protocolRefreshPriority(old, undefined, now) < protocolRefreshPriority(old, completed, now, true));
  assert.ok(protocolRefreshPriority(old, completed, now, true) < protocolRefreshPriority(recent, completed, now));
  assert.ok(protocolRefreshPriority(recent, completed, now) < protocolRefreshPriority(old, completed, now));
});

test("weekly correction budget clears 415 old games even with eight new games per day", async () => {
  for (const daily of [5, 8]) {
    const prior = new Date("2026-10-01");
    const season = Array.from({ length: 415 }, (_, i) => ({ externalId: String(i), match: { startsAt: prior } }));
    const checked = new Map(season.map(m => ["c:" + m.externalId, prior]));
    let remaining = 0;
    for (let day = 0; day < 7; day++) {
      const now = new Date(Date.UTC(2026, 11, 1 + day));
      const newGames = Array.from({ length: daily }, (_, i) => ({ externalId: String(500 + daily * day + i), match: { startsAt: now } }));
      season.push(...newGames);
      const due = protocolQueueOrder(season, "c", now, checked, new Map());
      assert.deepEqual(due.slice(0, daily), newGames);
      const urgent = due.filter(m => now.getTime() - m.match.startsAt.getTime() < 7 * 86400000).length;
      const limit = dailyProtocolBatches(urgent, season.length - urgent);
      const current = new Set<string>();
      const result = await drainProtocolQueue({ due, errors: new Map() }, Infinity, async () => {
        for (const { externalId } of due.slice(0, 2)) {
          assert.equal(current.has(externalId), false);
          checked.set("c:" + externalId, now);
          current.add(externalId);
        }
        return { status: "DONE" };
      }, limit);
      assert.ok(current.size <= 2 * limit);
      remaining = result.remaining;
    }
    assert.equal(remaining, 0);
    assert.equal([...checked.values()].filter(date => date === prior).length, remaining);
  }
});

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
test("daily weekly checks tolerate the collection window without shortening manual or retry intervals", () => {
  const now = new Date("2027-01-03T02:05:00Z");
  const settled = new Date("2026-10-10T12:00:00Z");
  const atEdge = new Date("2026-12-27T02:18:00Z");
  assert.equal(protocolRefreshDue(settled, atEdge, now, false, "daily"), true);
  assert.equal(protocolRefreshDue(settled, new Date(+atEdge + 1), now, false, "daily"), false);
  assert.equal(protocolRefreshDue(settled, atEdge, now), false);
  assert.equal(protocolRefreshDue(settled, new Date(+now - 49 * 60000), now, true, "daily"), false);
  assert.equal(protocolRefreshDue(new Date(+now - 4 * 86400000), new Date(+now - 22.9 * 3600000), now, false, "daily"), false);
});

test("four weekly rotations allow real completion times and variable starts without skipping a day", async () => {
  const epoch = Date.parse("2026-12-20T02:01:00Z"), day = 86400000;
  const season = Array.from({ length: 420 }, (_, i) => ({
    externalId: String(i), match: { startsAt: new Date(epoch - 30 * day) }
  }));
  const checked = new Map(season.map((m, i) => ["c:" + m.externalId, new Date(epoch - (7 - i % 7) * day + i * 850)]));
  const visits = new Set<string>();
  for (let i = 0; i < 28; i++) {
    const now = new Date(epoch + i * day + (i % 3) * 3 * 60000);
    const due = protocolQueueOrder(season, "c", now, checked, new Map(), "daily");
    assert.equal(due.length, 60);
    let ms = 0;
    await drainProtocolQueue({ due, errors: new Map() }, Infinity, async () => {
      for (const { externalId } of due.slice(0, 2)) {
        assert.equal(Number(externalId) % 7, i % 7);
        assert.equal(visits.has(externalId), false);
        visits.add(externalId);
        checked.set("c:" + externalId, new Date(+now + (ms += 850)));
      }
      return { status: "DONE" };
    }, dailyProtocolBatches(0, season.length));
    if (i % 7 === 6) {
      assert.equal(visits.size, season.length);
      visits.clear();
    }
  }
});

test("an invalid match stays visible while waiting for the lease or next daily budget", async () => {
  const queue = { due: [1, 2, 3], errors: new Map([["c:2", "PROTOCOL_INVALID"]]) };
  for (const deadline of [Infinity, 0]) {
    const result = await drainProtocolQueue(queue, deadline, async () => null);
    assert.equal(result.remaining, 3);
    assert.equal(result.deferredMatches, 1);
  }
});

test("busy, failed and expired leases do not consume pending matches", async () => {
  const queue = { due: [1, 2, 3], errors: new Map<string, string>() };
  assert.equal((await drainProtocolQueue(queue, 0, async () => assert.fail())).remaining, 3);
  assert.equal((await drainProtocolQueue(queue, Infinity, async () => null)).deferred, "LEASE_BUSY");
  await assert.rejects(drainProtocolQueue(queue, Infinity, async () => ({ status: "FAILED", error: "HTTP_403" })), /HTTP_403/);
  assert.deepEqual(queue.due, [1, 2, 3]);
  queue.errors.set("1", "PROTOCOL_INVALID");
  await assert.rejects(drainProtocolQueue(queue, Infinity, async () => ({ status: "DONE" })), /DEFERRED:1/);
});

test("activity cannot lift the daily ceiling or use the reserved time after the deadline", async () => {
  assert.equal(dailyProtocolBatches(0, 7), 40);
  assert.equal(dailyProtocolBatches(56, 415), 58);
  const limit = dailyProtocolBatches(900, 100);
  assert.equal(limit, 100);
  const due = Array.from({ length: 270 }, (_, i) => i);
  const result = await drainProtocolQueue({ due, errors: new Map() }, Infinity, async () => ({ status: "DONE" }), limit);
  assert.equal(result.remaining, 70);
  assert.equal(due[0], 200);
});
