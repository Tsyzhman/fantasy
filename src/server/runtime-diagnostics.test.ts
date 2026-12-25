/** @spec spec://common/INFRA-006-continuous-deployment#observability */
import assert from "node:assert/strict";
import test from "node:test";
import { diagnosticSqlWindow, recordSqlQuery, finishSqlWindow } from "./runtime-diagnostics";
test("SQL diagnostics bound cardinality and retain no query text or parameters", () => {
  for (let index = 0; index < 5000; index++) recordSqlQuery(`SELECT ${index}, 'private-fixture-value'`, index % 100);
  const window = diagnosticSqlWindow();
  assert.ok(window.fingerprints <= 128); assert.equal(window.top.length, 20);
  assert.ok(window.top.some(row => row.fingerprint === "other"));
  assert.ok(!JSON.stringify(window).includes("private-fixture-value"));
});

test("one additive record per window covers the long tail and leaves no previous results", () => {
  const start = diagnosticSqlWindow().windowStart;
  finishSqlWindow(start + 300000);
  for (let i = 1; i <= 25; i++) recordSqlQuery("SELECT " + i, i);
  assert.equal(finishSqlWindow(start + 599999), null);
  const closed = finishSqlWindow(start + 600000)!;
  assert.equal(closed.totals.count, 25);
  assert.equal(closed.totals.totalMs, 325);
  assert.equal(closed.outsideTop.count, 5);
  assert.equal(closed.outsideTop.totalMs, 15);
  assert.equal(finishSqlWindow(start + 600000), null);
  assert.equal(diagnosticSqlWindow().totals.count, 0);
});
