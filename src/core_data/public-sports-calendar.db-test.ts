/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import assert from "node:assert/strict";
import test from "node:test";

import { prisma } from "@/lib/db";
import { refreshSportsCalendars, sportsCalendarInbox } from "./public-sports-calendar";

test("public discovery is idempotent and preserves the last good calendar through denial and bad data",
  { skip: !process.env.DATABASE_URL }, async () => {
    const rollback = new Error("test rollback");
    await assert.rejects(prisma.$transaction(async tx => {
      const season = "2098/2099";
      const clock = (day: number) => new Date(Date.UTC(2098, 10, day));
      const leagueId = 38n;
      await tx.coreLeague.upsert({ where: { id: leagueId }, create: { id: leagueId, name: "Test" }, update: {} });
      await tx.leagueSeason.create({ data: { leagueId, season, isCurrent: true } });
      const list = async (day: number) => (await sportsCalendarInbox(tx, clock(day)))
        .find(row => row.league === "38" && row.season === season)!;
      const matches = await tx.coreMatch.count({ where: { leagueId } });
      const html = '<title>Test 2098/2099</title><article class="calendar-card" id="783" data-match-status="NOT_STARTED">' +
        '<time datetime="2098-12-27T15:00:00Z"></time><a class="calendar-card__home" href="/football/club/one/">A</a>' +
        '<a class="calendar-card__away" href="/football/club/two/">B</a>' +
        '<a class="calendar-card__match-link" href="/football/match/one-vs-two/"></a></article>';
      await refreshSportsCalendars(tx, clock(1), async () => html, 0);
      assert.equal((await list(1)).total, 1);
      const repeat = await refreshSportsCalendars(tx, clock(1), async () => html, 0);
      assert.equal(repeat.requests, 0);
      await refreshSportsCalendars(tx, clock(2), async () =>
        html.replace("12-27", "12-28") + html.replace('id="783"', 'id="803"'), 0);
      assert.deepEqual((await list(2)).review.map(g => g.change).sort(), ["added", "changed"]);
      const failed = await refreshSportsCalendars(tx, clock(3), async () => { throw new Error("DENIED"); }, 0);
      assert.equal(failed.requests, 1);
      assert.equal(failed.circuit, "DENIED");
      assert.equal((await list(3)).stale, true);
      await refreshSportsCalendars(tx, clock(4), async () => html.replace("2098/2099", "2096/2097"), 0);
      const retained = await list(4);
      assert.equal(retained.issue, "SEASON");
      assert.deepEqual(retained.success, clock(2));
      assert.equal(retained.total, 2);
      assert.equal(await tx.coreMatch.count({ where: { leagueId } }), matches);
      throw rollback;
    }, { timeout: 15_000 }), (error: unknown) => error === rollback);
  });
