import assert from "node:assert/strict";
import test from "node:test";

import { compareNaturalText, formatCompactScore, formatDate, formatDateTime, formatNumber, NULL_GLYPH } from "./format";

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#projection-precision */
test("shared formatters retain UTC, Moscow and arbitrary numeric precision", () => {
  assert.equal(formatDate("2026-07-22T21:05:42.000Z"), "Jul 22, 2026");
  assert.equal(formatDateTime("2026-07-22T21:05:42.000Z"), "23.07.2026, 00:05");
  assert.equal(formatDate("invalid"), NULL_GLYPH);
  for (const maximumFractionDigits of [0, 1, 2, 3, 5, 1, 0]) {
    const format = new Intl.NumberFormat("en", { maximumFractionDigits });
    for (const value of [-0, 0.045, -99.995, 12345.67892]) {
      assert.equal(formatNumber(value, maximumFractionDigits), format.format(value));
    }
  }
  assert.equal(formatNumber(NaN), NULL_GLYPH);
  assert.throws(() => formatNumber(1, -1), RangeError);
  assert.ok(compareNaturalText("Team 2", "Team 10") < 0);
  assert.equal(compareNaturalText("TEAM 2", "team 2"), 0);
});

test("formatDateTime includes date, hours, and minutes in Moscow time", () => {
  assert.equal(formatDateTime(new Date("2026-07-22T11:05:42.000Z")), "22.07.2026, 14:05");
});

test("formatDateTime keeps an unknown starting-XI change visibly empty", () => {
  assert.equal(formatDateTime(null), NULL_GLYPH);
});

test("formatCompactScore keeps narrow squad-card values readable", () => {
  assert.equal(formatCompactScore(3.61), "3.6");
  assert.equal(formatCompactScore(9.54), "9.5");
  assert.equal(formatCompactScore(12.76), "13");
  assert.equal(formatCompactScore(null), NULL_GLYPH);
  assert.equal(formatCompactScore(null, "0"), "0");
});
