import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const plannerSource = ["squad-planner-data.ts", "squad-pool-cache.ts", "squad-fixtures.ts", "squad-player-history.ts"]
  .map(file => readFileSync(new URL("./" + file, import.meta.url), "utf8")).join("\n");
const pageSource = readFileSync(new URL("../app/machete/fantasy-squad-page.tsx", import.meta.url), "utf8");
const headerSource = readFileSync(new URL("../components/app-header.tsx", import.meta.url), "utf8");
const shellSource = readFileSync(new URL("../components/machete/MacheteShell.tsx", import.meta.url), "utf8");

test("initial squad render defers the all-player formula projection", () => {
  assert.match(pageSource, /deferFormulaProjections: true/);
  assert.match(plannerSource, /deferFormulaProjections\s*\? Promise\.resolve\(\[\]\)/);
  assert.match(plannerSource, /options\?\.deferFormulaProjections\s*\? emptyComponentProjectionIndex\(\)/);
});

test("navigation prefetches only the link the user intends to open", () => {
  for (const source of [headerSource, shellSource]) {
    assert.match(source, /prefetch=\{false\}/);
    assert.match(source, /onPointerEnter=\{\(\) => router\.prefetch\(/);
    assert.match(source, /useLinkStatus\(\)/);
  }
});

/** @spec spec://common/PROP-002-editorial-sport-design#workspace-navigation */
test("showing the header and breadcrumbs does not start home or league fetches", () => {
  const crumbs = readFileSync(new URL("../components/section-crumb.tsx", import.meta.url), "utf8");
  const link = readFileSync(new URL("../components/intent-link.tsx", import.meta.url), "utf8");
  assert.match(headerSource, /<IntentLink href="\/"/);
  assert.match(crumbs, /<IntentLink href=\{item.href\}/);
  assert.match(link, /prefetch=\{target === href \? null : false\}/);
  assert.match(link, /onPointerEnter=\{activate\}/);
  assert.match(link, /onTouchStart=\{activate\}/);
  assert.match(link, /onFocus=\{activate\}/);
});

// @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes
test("shared fixture and full player-pool work is coalesced for five minutes per lineup revision", () => {
  assert.match(plannerSource, /fantasyPlayerPoolCacheTtlMs = 5 \* 60_000/);
  assert.match(plannerSource, /return projectionXiState\(xi\)\.revision/);
  assert.equal(plannerSource.match(/lineupCacheRevision\(prisma, league\)/g)?.length, 2);
  assert.match(plannerSource, /startingXiRevision/);
  assert.match(plannerSource, /upcomingRoundFixturesCacheTtlMs = 5 \* 60_000/);
  assert.match(plannerSource, /upcomingRoundFixturesCache\.getOrCreate/);
});
