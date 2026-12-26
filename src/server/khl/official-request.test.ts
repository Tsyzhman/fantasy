/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { officialFailureKind, officialRequest } from "./official-request";
import { fetchSportsBirthDate } from "@/providers/sports-ru-hockey/identity";

function mockDatabase() {
  const saved = new Map<string, { jobType: string; completedAt: Date }>();
  const db = { khlProviderCheckpoint: {
    findMany: async () => [...saved.values()],
    upsert: async ({ create }: { create: { provider: string; scope: string; jobType: string; completedAt: Date } }) => {
      assert.equal(create.provider, "KHL_HTTP");
      assert.equal(create.scope, "www.khl.ru");
      saved.set(create.jobType, create);
    }
  } } as unknown as PrismaClient;
  return { db, saved };
}

test("all official endpoints share the access hold through a restart without extending it on blocked reads", async () => {
  for (const prefix of ["PROTOCOL", "INJURY", "KHL_BIO"]) for (const status of [401, 403, 429]) {
    const { db, saved } = mockDatabase();
    const error = new Error(`${prefix}_HTTP_${status}`);
    await assert.rejects(officialRequest(db, async () => { throw error; }), error);
    const checkpoint = saved.get("ACCESS")!;
    checkpoint.completedAt = new Date(Date.now() - 23 * 3600000);
    const nextWorker = { ...db } as PrismaClient;
    let calls = 0;
    for (let i = 0; i < 2; i++) await assert.rejects(officialRequest(nextWorker, async () => ++calls), /KHL_OFFICIAL_SOURCE_BACKOFF/);
    assert.equal(calls, 0);
    assert.equal(saved.get("ACCESS"), checkpoint);
    checkpoint.completedAt = new Date(Date.now() - 24 * 3600000);
    assert.equal(await officialRequest(db, async () => ++calls), 1);
  }
});

test("transport holds are bounded and are separate from parser, storage and lease errors", async () => {
  for (const code of ["PROTOCOL_HTTP_503", "INJURY_SESSION_UNAVAILABLE", "KHL_BIO_TRANSPORT_FAILED"]) {
    const { db, saved } = mockDatabase();
    await assert.rejects(officialRequest(db, async () => { throw new Error(code); }), new RegExp(code));
    await assert.rejects(officialRequest(db, async () => 1), /KHL_OFFICIAL_SOURCE_BACKOFF/);
    saved.get("TRANSPORT")!.completedAt = new Date(Date.now() - 50 * 60000);
    assert.equal(await officialRequest(db, async () => 2), 2);
  }
  for (const code of ["PROTOCOL_MATCH_INVALID", "DNP_STATS_CONFLICT", "LEASE_LOST", "STORAGE_FAILED", "SPORTS_HTTP_403"]) {
    assert.equal(officialFailureKind(code), null);
  }
});

test("Sports identity lookups stop before a second redirect after the historical deadline", async t => {
  const controller = new AbortController();
  const network = t.mock.method(globalThis, "fetch", async () => {
    controller.abort(new Error("DAILY_BUDGET"));
    return new Response(null, { status: 302, headers: { location: "/next/" } });
  });
  await assert.rejects(fetchSportsBirthDate("10", controller.signal), /DAILY_BUDGET/);
  assert.equal(network.mock.callCount(), 1);
});
