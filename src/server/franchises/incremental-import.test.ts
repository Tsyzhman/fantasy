/** @spec spec://modules/franchises/FEAT-005-franchise-analytics#data */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";
import { importChangedSquads, sourceManifest } from "./incremental-import";

test("source receipt requires matching snapshot, file digest and database row revision", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "franchise-receipt-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, "source/squads"), { recursive: true });
  const file = "epl_2026-7-2.json";
  const path = join(root, "source/squads", file);
  const bytes = JSON.stringify({ team: "7", slug: "epl_2026", round: 2, franchise: 1, manager: "M" });
  await writeFile(path, bytes);
  const manifest = { squads: { [file]: createHash("sha256").update(bytes).digest("hex") }, pools: {} };
  let version = "1";
  let sha256 = "before";
  let writes = 0;
  const db = {
    franchiseAnalyticsSnapshot: { findUnique: async () => ({ sha256 }) },
    $queryRaw: async () => [{ file, version }],
    $executeRaw: async () => { writes++; return 1; },
  } as unknown as PrismaClient;
  const run = (force = false) => importChangedSquads(db, root, "2026/2027", new Date(), [file], manifest, force);
  await run(); // interrupted before publication
  const commit = await run();
  assert.equal(writes, 2);
  sha256 = "published";
  await commit(sha256);
  await run();
  assert.equal(writes, 2);
  version = "2";
  await run();
  assert.equal(writes, 3);
  version = "1";
  sha256 = "different";
  await run();
  assert.equal(writes, 4);
  await writeFile(path, "{}");
  await assert.rejects(run(true), /Source changed/);
  await assert.rejects(importChangedSquads(db, root, "2026/2027", new Date(), [file, file], manifest, false), /inventory/);
  assert.equal(writes, 4);
});

test("publication fingerprint covers the complete inventory and H2H metadata", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "franchise-manifest-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, "source"));
  const hash = createHash("sha256");
  for (const name of ["squad-index.json", "leagues.json", "franchises.json", "freezes.json"]) {
    await writeFile(join(root, name), "[]");
    hash.update("[]");
  }
  const bytes = JSON.stringify({ squads: {}, pools: {} });
  await writeFile(join(root, "source/incremental.json"), bytes);
  const signature = hash.update(bytes).digest("hex");
  assert.deepEqual(await sourceManifest(root, signature), JSON.parse(bytes));
  await writeFile(join(root, "leagues.json"), "[1]");
  await assert.rejects(sourceManifest(root, signature), /differ/);
});
