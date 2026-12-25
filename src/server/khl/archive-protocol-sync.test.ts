/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveCalendarManifest, archivePending, archiveMatchCursor, archiveMatchRows, isArchiveLeagueGame } from './archive-protocol-sync';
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
  for (let day = 0; day < 75; day++) {
    for (const id of archivePending(ids, seen).slice(0, 10)) seen.add(id);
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
