/** @spec spec://modules/franchises/FEAT-005-franchise-analytics#data */
import {
  readFile,
  readdir,
  mkdir,
  open,
  unlink,
} from "node:fs/promises";
import { createReadStream, existsSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { PrismaClient, type Prisma } from "@prisma/client";
import { validateSnapshot, MAX_SNAPSHOT_BYTES, MAX_COMPRESSED_SNAPSHOT_BYTES } from "../src/server/franchises/snapshot";
import { restoreFranchiseSources } from "../src/server/franchises/restore-sources";

async function main() {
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
  const db = new PrismaClient();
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
          timeout: 1000 * 60 * 90,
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
    const snapshot = validateSnapshot(
      JSON.parse(
        gunzipSync(payload, { maxOutputLength: MAX_SNAPSHOT_BYTES }).toString(
          "utf8",
        ),
      ),
    );
    const season = snapshot.season;
    const fetchedAt = new Date(snapshot.acquisition.to);
    if (publish) {
      const previous = await db.franchiseAnalyticsSnapshot.findUnique({ where: { season }, select: { generatedAt: true } });
      const latest = await db.franchiseH2hRound.findFirst({ where: { season }, orderBy: { fetchedAt: "desc" }, select: { fetchedAt: true } });
      if (snapshot.version !== 3 || !snapshot.squads.length || !Number.isFinite(+fetchedAt) ||
          snapshot.checks.unique_squads !== snapshot.squads.length || snapshot.checks.duplicate_selections !== 0 ||
          snapshot.checks.future_history !== 0 || snapshot.checks.missing_active_state !== 0 ||
          +fetchedAt > Date.now() || (latest && latest.fetchedAt > fetchedAt) ||
          (previous && previous.generatedAt >= new Date(snapshot.generated)))
        throw new Error("Refusing stale or incomplete franchise publication");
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
    for (const league of leagues)
      for (const round of league.rounds) {
        const id = `${season}:${league.slug}:${round.round}`;
        const data = {
          season,
          slug: league.slug,
          round: round.round,
          fetchedAt,
          payload: {
            ...round,
            collected_finished: existsSync(
              resolve(
                root,
                `source/players-${league.slug}-${round.round}.complete`,
              ),
            ),
            players: await json(
              `source/players-${league.slug}-${round.round}.json`,
            ),
          } as Prisma.InputJsonValue,
        };
        await db.franchiseH2hRound.upsert({
          where: { id },
          create: { id, ...data },
          update: data,
        });
      }
    const files = existsSync(resolve(root, "squad-index.json")) ? await json("squad-index.json") as string[] : (await readdir(resolve(root, "source/squads"))).filter((f) =>
      f.endsWith(".json"),
    );
    if (files.some((f) => !/^[a-z0-9_-]+\.json$/.test(f)))
      throw new Error("Invalid source file name");
    for (let start = 0; start < files.length; start += 50) {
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
      await db.franchiseH2hState.upsert({
        where: { id },
        create: { id, ...data },
        update: data,
      });
    }
    // Publish only after every source row has been persisted. Readers retain the previous ready snapshot on failure.
    const data = {
      version: snapshot.version,
      payload,
      sha256,
      generatedAt: new Date(snapshot.generated),
      squads: snapshot.squads.length,
    };
    await db.franchiseAnalyticsSnapshot.upsert({
      where: { season },
      create: { season, ...data },
      update: data,
    });
    console.log(
      JSON.stringify({
        season,
        franchises: franchises.length,
        squads: snapshot.squads.length,
        compressedBytes: payload.length,
      }),
    );
  } finally {
    await db.$disconnect();
    await handle.close();
    if (!linux) await unlink(lock);
  }
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
