/** @spec spec://modules/franchises/FEAT-005-franchise-analytics#data */
import { measureJob, observeJobDatabase, recordProcessStatement } from "../src/server/job-diagnostics";
import {
  readFile,
  readdir,
  mkdir,
  open,
  unlink,
} from "node:fs/promises";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { PrismaClient, type Prisma } from "@prisma/client";
import { validateSnapshot, MAX_SNAPSHOT_BYTES, MAX_COMPRESSED_SNAPSHOT_BYTES } from "../src/server/franchises/snapshot";
import { restoreFranchiseSources } from "../src/server/franchises/restore-sources";

import { checkedJson, importChangedSquads, previousImport, roundImport, sourceManifest } from "../src/server/franchises/incremental-import";

// Validate the exact bytes being published in a short-lived process. The full
// report and its decoded JSON must be released before starting the DB import.
function validationSummary(payload: Buffer) {
  const snapshot = validateSnapshot(
    JSON.parse(gunzipSync(payload, { maxOutputLength: MAX_SNAPSHOT_BYTES }).toString("utf8")),
  );
  const { season, generated, version, acquisition, checks, freeze } = snapshot;
  return { season, generated, version, acquisition, checks, freeze, squadCount: snapshot.squads.length };
}

function checkPublication(payload: Buffer): ReturnType<typeof validationSummary> {
  const result = spawnSync(process.execPath, [...process.execArgv, process.argv[1], "--validate-stdin"], {
    input: payload, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 180_000,
  });
  if (result.error || result.status !== 0)
    throw result.error ?? new Error(result.stderr.trim() || "Franchise snapshot failed validation");
  return JSON.parse(result.stdout);
}

async function main() {
  if (process.argv[2] === "--validate-stdin") {
    process.stdout.write(JSON.stringify(validationSummary(readFileSync(0))));
    return;
  }
  for (const file of [".env.local", ".env"])
    if (existsSync(file)) process.loadEnvFile(file);
  const root = resolve(process.env.FRANCHISE_DATA_DIR ?? "storage/franchises");
  await mkdir(resolve(root, "source/squads"), { recursive: true });
  const lock = resolve(root, ".sync.lock");
  // flock(2) is attached to the open file description shared with fd 3.
  // Killing the owner releases the lock without unlinking a contended inode.
  const linux = process.platform === "linux";
  if (linux && existsSync(lock)) throw new Error("Legacy .sync.lock requires owner verification.");
  const handle = await open(linux ? resolve(root, ".sync.flock") : lock, linux ? "a" : "wx");
  if (linux) {
    const acquire = spawnSync("flock", ["--nonblock", "--conflict-exit-code", "75", "3"], {
      stdio: ["ignore", "inherit", "inherit", handle.fd],
    });
    if (acquire.status !== 0) {
      await handle.close();
      throw acquire.error ?? new Error(acquire.status === 75 ? "Another franchise import is active." : "Failed to acquire franchise import lock.");
    }
  } else {
    await handle.writeFile(String(process.pid));
  }
  const db = observeJobDatabase(new PrismaClient({ log: [{ level: "query", emit: "event" }] }));
  db.$on("query", event => recordProcessStatement(event.duration));
  const json = async (name: string) =>
    JSON.parse(await readFile(resolve(root, name), "utf8"));
  try {
    const publish = process.argv[2] === "--publish-only";
    if (publish && (process.argv.length !== 4 || !/^[0-9a-f]{64}$/.test(process.argv[3])))
      throw new Error("Publication requires a snapshot digest");
    if (process.argv.includes("--restore") || process.argv.includes("--sync")) {
      // Resume completed H2H rounds from our database after replacing a container or cache.
      console.log(JSON.stringify(await restoreFranchiseSources(db, root)));
      if (!process.argv.includes("--sync")) return;
      const python =
        process.env.FRANCHISE_PYTHON ??
        (process.platform === "win32"
          ? "python"
          : "/opt/franchises/bin/python");
      const result = spawnSync(
        python,
        [resolve("scripts/franchise-analytics/sync.py")],
        {
          stdio: linux ? ["inherit", "inherit", "inherit", handle.fd] : "inherit",
          env: { ...process.env, FRANCHISE_DATA_DIR: root },
          timeout: 1000 * 60 * 150,
        },
      );
      if (result.error || result.status !== 0)
        throw new Error(
          "Franchise collector did not finish; the previous published snapshot remains available.",
        );
    }
    const payload = await readFile(publish ? "/tmp/franchise-publication.json.gz" : resolve(root, "snapshot.json.gz"));
    if (payload.length > MAX_COMPRESSED_SNAPSHOT_BYTES)
      throw new Error("Compressed snapshot exceeds bounds");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    if (publish && sha256 !== process.argv[3]) throw new Error("Publication digest mismatch");
    const snapshot = checkPublication(payload);
    const season = snapshot.season;
    const fetchedAt = new Date(snapshot.acquisition.to);
    const manifest = snapshot.checks.sourceFormat === "rounds-v1"
      ? await sourceManifest(root, snapshot.checks.sourceFingerprint)
      : undefined;
    if (publish || manifest) {
      const previous = await db.franchiseAnalyticsSnapshot.findUnique({ where: { season }, select: { generatedAt: true } });
      const latest = await db.franchiseH2hRound.findFirst({ where: { season }, orderBy: { fetchedAt: "desc" }, select: { fetchedAt: true } });
      if (snapshot.version !== 3 || !snapshot.squadCount || !Number.isFinite(+fetchedAt) ||
          snapshot.checks.unique_squads !== snapshot.squadCount || snapshot.checks.duplicate_selections !== 0 ||
          snapshot.checks.future_history !== 0 || snapshot.checks.missing_active_state !== 0 ||
          +fetchedAt > Date.now() || (latest && latest.fetchedAt > fetchedAt) ||
          (previous && previous.generatedAt >= new Date(snapshot.generated)))
        throw new Error("Refusing stale or incomplete franchise publication");
    }
    if (publish && !manifest) {
      const fingerprint = createHash("sha256");
      for (const filename of ["squad-index.json", "leagues.json", "franchises.json", "freezes.json", "source/decisions.pkl", "source/purchases.pkl"]) {
        for await (const chunk of createReadStream(resolve(root, filename))) fingerprint.update(chunk);
      }
      if (snapshot.checks.sourceFingerprint !== fingerprint.digest("hex"))
        throw new Error("Export inputs differ from the current franchise volume");
    }
    const leagues = (await json("leagues.json")) as {
      slug: string;
      rounds: { round: number }[];
    }[];
    const prior = manifest ? await previousImport(db, root, season) : undefined;
    const pools = prior ? await roundImport(db, season, prior.rounds ?? {}, publish) : undefined;
    for (const league of leagues)
      for (const round of league.rounds) {
        const id = `${season}:${league.slug}:${round.round}`;
        const name = `players-${league.slug}-${round.round}`;
        const meta = { ...round, collected_finished: existsSync(resolve(root, "source", name + ".complete")) };
        const digest = manifest?.pools[name + ".json"];
        if (pools?.reuse(id, meta, digest ?? "")) continue;
        const players = manifest
          ? await checkedJson(resolve(root, "source", name + ".json"), digest ?? "")
          : await json("source/" + name + ".json");
        const payload = JSON.stringify({ ...meta, players });
        await db.$executeRaw`INSERT INTO franchise_h2h_rounds AS old (id,season,slug,round,payload,fetched_at)
          VALUES (${id},${season},${league.slug},${round.round},${payload}::jsonb,(${fetchedAt}::timestamptz AT TIME ZONE 'UTC'))
          ON CONFLICT (id) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at
          WHERE old.payload IS DISTINCT FROM excluded.payload`;
      }
    const files = existsSync(resolve(root, "squad-index.json")) ? await json("squad-index.json") as string[] : (await readdir(resolve(root, "source/squads"))).filter((f) =>
      f.endsWith(".json"),
    );
    if (files.some((f) => !/^[a-z0-9_-]+\.json$/.test(f)))
      throw new Error("Invalid source file name");
    const saveReceipt = manifest
      ? await importChangedSquads(db, root, season, fetchedAt, files, manifest, publish, prior, await pools?.receipt())
      : undefined;
    if (!manifest) for (let start = 0; start < files.length; start += 50) {
      const rows = await Promise.all(
        files.slice(start, start + 50).map((f) => json("source/squads/" + f)),
      );
      await db.$transaction(
        rows.map((r) => {
          const id = `${season}:${r.slug}:${r.round}:${r.team}`;
          const data = {
            season,
            slug: String(r.slug),
            round: Number(r.round),
            team: String(r.team),
            franchise: Number(r.franchise),
            manager: String(r.manager),
            fetchedAt,
            payload: r as Prisma.InputJsonValue,
          };
          return db.franchiseH2hSquad.upsert({
            where: { id },
            create: { id, ...data },
            update: data,
          });
        }),
      );
    }
    const franchises = (await json("franchises.json")) as {
      id: number;
      name: string;
    }[];
    for (const f of franchises) {
      const id = `${season}:${f.id}`;
      const data = {
        season,
        franchise: f.id,
        fetchedAt,
        payload: {
          ...f,
          events: snapshot.freeze.events.filter((r) => r.franchise === f.id),
          basis: snapshot.freeze.basis.filter((r) => r.franchise === f.id),
        } as Prisma.InputJsonValue,
      };
      await db.$executeRaw`INSERT INTO franchise_h2h_states AS old (id,season,franchise,payload,fetched_at)
        VALUES (${id},${season},${f.id},${JSON.stringify(data.payload)}::jsonb,(${fetchedAt}::timestamptz AT TIME ZONE 'UTC'))
        ON CONFLICT (id) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at
        WHERE old.payload IS DISTINCT FROM excluded.payload`;
    }
    // Publish only after every source row has been persisted. Readers retain the previous ready snapshot on failure.
    // Do not return or materialize a second large byte array in the Prisma client.
    const written = await db.$executeRaw`
      INSERT INTO franchise_analytics_snapshots AS old (season,version,payload,sha256,generated_at,squads)
      VALUES (${season},${snapshot.version},decode(${payload.toString("base64")},'base64'),${sha256},
              (${new Date(snapshot.generated)}::timestamptz AT TIME ZONE 'UTC'),${snapshot.squadCount})
      ON CONFLICT (season) DO UPDATE SET version=excluded.version, payload=excluded.payload,
        sha256=excluded.sha256, generated_at=excluded.generated_at, squads=excluded.squads
      WHERE old.generated_at < excluded.generated_at`;
    if (written !== 1) throw new Error("Superseded franchise snapshot");
    if (saveReceipt) {
      try { await saveReceipt(sha256); }
      catch { console.warn("Source receipt not saved. Next run will recheck persisted sources."); }
    }
    console.log(
      JSON.stringify({
        season,
        franchises: franchises.length,
        squads: snapshot.squadCount,
        compressedBytes: payload.length,
      }),
    );
  } finally {
    await db.$disconnect();
    await handle.close();
    if (!linux) await unlink(lock);
  }
}
measureJob("franchise-import", main, console.error).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
