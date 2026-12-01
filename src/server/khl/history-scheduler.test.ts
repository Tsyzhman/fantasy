/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
import test from 'node:test';
import assert from 'node:assert/strict';
import { historyProfileRetryState } from './history-scheduler';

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
