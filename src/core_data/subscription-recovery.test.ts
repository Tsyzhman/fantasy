/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import assert from "node:assert/strict";
import test from "node:test";
import type { Prisma } from "@prisma/client";
import { fetchPublishedCalendar, parsePublishedCalendar } from "@/providers/fotmob/published-calendar";
import type { FotMobClient } from "@/providers/fotmob/client";
import { comparePublished, PublishedCalendarReader } from "./subscription-recovery";
import { createIngestionScope } from "./ingestion-scope";

const fields = [
  "BEGIN:VEVENT", "DESCRIPTION:https://www.fotmob.com/match/104\\nExample Cup 2026\\nRou", " nd 1",
  "DTSTART:20270109T180000Z", "DTEND:20270109T200000Z", "SUMMARY:⚽️ 🇲🇨 Monaco - Lyon  (2-1)",
  "UID:104@fotmob.com", "URL:https://www.fotmob.com/match/104", "END:VEVENT"
];
const event = fields.join("\r\n");
const file = (data = event) => ["BEGIN:VCALENDAR", "METHOD:PUBLISH", "PRODID:-//FOTMOB//FOTMOB 1.0//EN", data, "END:VCALENDAR"].join("\r\n");
const present = new Date("2026-12-25T00:00:00Z");
const scope = createIngestionScope({ league_id: 47, season: "2026/2027", include_upcoming: true });
const games = parsePublishedCalendar(file());
const match = { id: 104n, leagueId: 47n, season: scope.season, source: "fotmob", started: false, finished: false,
  cancelled: false, utcTime: new Date("2027-01-08T19:00Z") };

test("subscription UID and both official links must agree across folded lines and scores", () => {
  assert.deepEqual(games, [{ id: 104n, year: 2026, home: "Monaco", away: "Lyon", kickoff: new Date("2027-01-09T18:00Z") }]);
  assert.deepEqual(parsePublishedCalendar(file(event + "\n" + event)), games);
  for (const invalid of [
    event.replace("UID:104", "UID:204"), event.replace("URL:https", "URL:http"),
    event.replace("DESCRIPTION:https", "DESCRIPTION:http"), event.replace("20270109", "20270229"),
    event.replace("END:VEVENT", ""), event.replace("DTSTART:", "DTSTART;TZID=UTC:"),
    event + "\n" + event.replace("180000", "190000"), event.replace("UID:", "UID:x\nUID:"),
    event.replace("Monaco", "Lyon"), event.replace("UID:", "STATUS:CANCELLED\nUID:")
  ]) assert.throws(() => parsePublishedCalendar(file(invalid)));
});

test("changes require exact league and season, retained final matches are not rewritten", () => {
  assert.deepEqual(comparePublished(scope, games, [], present).evidence.missing, ["104"]);
  assert.deepEqual(comparePublished(scope, games, [match], present).changed, [104n]);
  assert.deepEqual(comparePublished(scope, games, [{ ...match, finished: true }], present).changed, []);
  assert.equal(comparePublished(scope, games, [{ ...match, leagueId: 42n }], present).evidence.status, "conflict");
  assert.equal(comparePublished(scope, games, [{ ...match, season: "2025/2026" }], present).evidence.status, "conflict");
  assert.equal(comparePublished({ ...scope, season: "2026" }, games, [], present).evidence.status, "different-season");
  const endYear = [{ ...games[0], year: 2027 }];
  assert.equal(comparePublished(scope, endYear, [], present).evidence.status, "conflict");
  assert.equal(comparePublished(scope, endYear, [match], present).evidence.status, "read");
});

test("a refusal pauses all remaining subscriptions in this run without retry or redirects", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  const db = {} as Prisma.TransactionClient;
  const reader = new PublishedCalendarReader();
  const client = { getPublishedCalendar: fetchPublishedCalendar } as FotMobClient;
  assert.equal((await reader.read(db, client, scope))?.evidence.status, "unavailable");
  assert.equal((await reader.read(db, client, { ...scope, league_id: 48 }))?.evidence.status, "paused");
  assert.equal(request.mock.calls.length, 1);
  assert.equal(request.mock.calls[0].arguments[0], "https://pub.fotmob.com/prod/pub/api/v2/calendar/league/47.ics");
  assert.equal(request.mock.calls[0].arguments[1]?.redirect, "error");
  await assert.rejects(() => fetchPublishedCalendar(-3), /Invalid/);
});
