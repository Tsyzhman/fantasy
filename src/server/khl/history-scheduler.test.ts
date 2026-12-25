/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
import test from 'node:test';
import assert from 'node:assert/strict';
import { historyProfileRetryState, orderHistoryProfiles } from './history-scheduler';

test('failed and temporarily inconsistent profiles retry hourly without a same-cycle loop', () => {
  const now = new Date('2026-12-01T12:22:00Z');
  const recent = new Date(now.getTime() - 10 * 60000);
  const previous = new Date(now.getTime() - 60 * 60000);
  for (const cursor of [{ error: 'SPORTS_RU_HTTP_500' }, { quarantined: ['HISTORY_DNP_CONFLICT:2026-11-30:sibir'] }]) {
    assert.equal(historyProfileRetryState(cursor, recent, now), 'WAIT');
    assert.equal(historyProfileRetryState(cursor, previous, now), 'DUE');
  }
  assert.equal(historyProfileRetryState({ quarantined: ['2026-11-30:sibir'] }, recent, now), 'NONE');
});

test("profile checkpoints survive repeated urgent load without starving overdue clubs", () => {
  const day = 86_400_000, start = Date.UTC(2026, 11, 25);
  // 757 active profiles. Every day there are more urgent profiles than
  // the deliberately short sixteen-batch budget. Rebuild from checkpoints
  // after each batch, as on restart.
  const dates = Array.from({ length: 757 }, () => start - 3 * day);
  for (let d = 0; d < 7; d++) {
    const now = start + d * day;
    const served = new Set<number>();
    for (let n = 0; n < 16; n++) {
      const due = dates.flatMap((checkedAt, player) => checkedAt < now
        ? [{ player, urgent: player < 400, checkedAt }] : []);
      const batch = orderHistoryProfiles(due, now);
      assert.equal(batch.length, 20);
      assert.ok(batch[0] < 400);
      for (const id of batch) {
        assert.ok(!served.has(id));
        served.add(id);
        dates[id] = now;
      }
    }
    assert.equal(served.size, 320);
  }
  assert.equal(dates.filter(date => date < start).length, 0);
  assert.ok(Math.max(...dates.map(date => start + 6 * day - date)) <= 6 * day);
});

test("profile batch respects urgency, age boundary, deterministic ties and a short tail", () => {
  const now = Date.UTC(2026, 11, 25);
  const rows = Array.from({ length: 6 }, (_, player) => ({
    player, urgent: player < 5, checkedAt: player === 5 ? now - 48 * 3_600_000 : now - 100
  }));
  assert.deepEqual(orderHistoryProfiles(rows, now), [0, 1, 2, 3, 5, 4]);
  assert.deepEqual(orderHistoryProfiles(rows, now - 1), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(orderHistoryProfiles([], now), []);
  assert.deepEqual(orderHistoryProfiles(rows.slice(0, 2), now), [0, 1]);
});
