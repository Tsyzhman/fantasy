/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#sportlab-fun */
import assert from "node:assert/strict";
import test from "node:test";

import { parseSportLabFunPage, sportLabFunSession, sportLabLeagueKeys } from "./sportlab-fun";

const tours = [{ tourId: "2514" }, { tourId: "2515" }, { tourId: "2516" }];

function builder(rows: object[], league = "epl", fixtureTours = tours) {
  const record = `a:${JSON.stringify(["$", "$La", null, {
    data: { league, snapshotKey: '["81","", "2026-12-18 09:45:22",true]', tours: fixtureTours, rows }
  }])}\n`;
  return [record.slice(0, 100), record.slice(100)].map((chunk) =>
    `<script nonce="test">self.__next_f.push(${JSON.stringify([1, chunk])})</script>`
  ).join("");
}

test("FUN reads the probability-weighted points at the exact tour index", () => {
  const forecast = parseSportLabFunPage(builder([
    { id: "71390", pts: [6.42266059, null, 6.16839266], ifs: [9, 8, 7] },
    { id: 71391, pts: [0] }
  ]), "epl");
  assert.deepEqual(forecast, { providerSeasonId: "81", tours: [
    { tourId: "2514", pointsByProviderPlayerId: { "71390": 6.42266059, "71391": 0 } },
    { tourId: "2515", pointsByProviderPlayerId: {} },
    { tourId: "2516", pointsByProviderPlayerId: { "71390": 6.16839266 } }
  ] });
});

test("FUN cannot publish a different league, an ambiguous pool or duplicate identities", () => {
  const row = { id: "71390", pts: [5] };
  assert.throws(() => parseSportLabFunPage(builder([row], "rpl"), "epl"), /one forecast pool/);
  assert.throws(() => parseSportLabFunPage(builder([row]) + builder([row]), "epl"), /one forecast pool/);
  assert.throws(() => parseSportLabFunPage(builder([row, row]), "epl"), /invalid player forecast row/);
  assert.throws(() => parseSportLabFunPage(builder([row], "epl", [tours[0], tours[0]]), "epl"), /duplicate tour/);
  assert.throws(() => parseSportLabFunPage(builder([{ ...row, pts: ["5"] }]), "epl"), /invalid forecast points/);
  assert.equal(sportLabLeagueKeys.size, 12);
});

test("the scoped requests share one SportLab session and never follow a sign-in redirect", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const request: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/api/auth/login")) return Response.json({ ok: true }, { headers: { "set-cookie": "sportlab=test; HttpOnly" } });
    if (url.endsWith("league=epl")) return new Response(builder([{ id: "71390", pts: [5] }]));
    return new Response(null, { status: 307, headers: { location: "https://example.test/" } });
  };
  const session = await sportLabFunSession({ email: "test@example.test", password: "fixture" }, request);
  assert.equal((await session("epl")).providerSeasonId, "81");
  await assert.rejects(() => session("rpl"), /HTTP 307/);
  assert.deepEqual(calls.map(({ url, init }) => [url, init?.cache, init?.redirect]), [
    ["https://sportlab.fun/api/auth/login", "no-store", "manual"],
    ["https://sportlab.fun/sportsru/builder?league=epl", "no-store", "manual"],
    ["https://sportlab.fun/sportsru/builder?league=rpl", "no-store", "manual"]
  ]);
  assert.equal(new Headers(calls[1].init?.headers).get("cookie"), "sportlab=test");
});
