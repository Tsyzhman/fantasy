/** @spec spec://modules/franchises/FEAT-005-franchise-analytics#data */
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { PrismaClient } from "@prisma/client";

type Manifest = { squads: Record<string, string>; pools: Record<string, string> };
type Entries = Record<string, string>;
type Ledger = { snapshot: string; entries: Entries; rounds?: Entries };
type Input = { slug: string; round: number; team: string; franchise: number; manager: string };

export async function checkedJson(path: string, digest: string) {
  const bytes = await readFile(path);
  if (!digest || createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new Error("Source changed during franchise publication");
  return JSON.parse(bytes.toString("utf8"));
}

export async function sourceManifest(root: string, fingerprint: unknown): Promise<Manifest> {
  const hash = createHash("sha256");
  for (const file of ["squad-index.json", "leagues.json", "franchises.json", "freezes.json"]) {
    hash.update(await readFile(resolve(root, file)));
  }
  const bytes = await readFile(resolve(root, "source/incremental.json"));
  if (hash.update(bytes).digest("hex") !== fingerprint)
    throw new Error("Export inputs differ from the current franchise volume");
  return JSON.parse(bytes.toString("utf8"));
}

/** Cache entries are hints. Match both the last published revision and the actual
 * PostgreSQL row version, so a failed import or missing row always gets repaired. */
export async function previousImport(db: PrismaClient, root: string, season: string) {
  const ledger = resolve(root, "source/imported.json");
  const latest = await db.franchiseAnalyticsSnapshot.findUnique({ where: { season }, select: { sha256: true } });
  if (latest) {
    try {
      const prior: Ledger = JSON.parse(await readFile(ledger, "utf8"));
      if (latest.sha256 === prior.snapshot && prior.entries) return prior;
    } catch { /* Missing local receipt only costs a full source reconciliation. */ }
  }
  return { snapshot: "", entries: {}, rounds: {} } as Ledger;
}

export async function roundImport(db: PrismaClient, season: string, prior: Entries, forceRead: boolean) {
  const versions = async () => {
    const rows = await db.$queryRaw<{ id: string; version: string }[]>
      `SELECT id, xmin::text AS version FROM franchise_h2h_rounds WHERE season=${season}`;
    return new Map(rows.map(r => [r.id, r.version]));
  };
  const existing = await versions();
  const checked = new Map<string, string>();
  let skipped = 0;
  return {
    reuse(id: string, metadata: unknown, pool: string) {
      if (!pool || checked.has(id)) throw new Error("Missing pool or duplicate round");
      const digest = createHash("sha256").update(JSON.stringify([metadata, pool])).digest("hex");
      checked.set(id, digest);
      if (forceRead || !existing.has(id) || prior[id] !== digest + "/" + existing.get(id)) return false;
      skipped++;
      return true;
    },
    async receipt() {
      const after = skipped === checked.size ? existing : await versions();
      const next: Entries = {};
      for (const [id, digest] of checked) {
        if (!after.has(id)) throw new Error("Missing persisted round");
        next[id] = digest + "/" + after.get(id);
      }
      console.info("FRANCHISE_POOLS", { checked: checked.size - skipped, skipped });
      return next;
    },
  };
}

export async function importChangedSquads(db: PrismaClient, root: string, season: string,
  fetchedAt: Date, files: string[], manifest: Manifest, forceRead: boolean, previous?: Ledger, rounds?: Entries) {
  const ledger = resolve(root, "source/imported.json");
  const { entries } = previous ?? await previousImport(db, root, season);
  if (!files.length || new Set(files).size !== files.length || files.length !== Object.keys(manifest.squads).length)
    throw new Error("Incomplete franchise source inventory");
  const revisions = new Map<string, string>();
  if (Object.keys(entries).length) {
    const rows = await db.$queryRaw<{file: string; version: string}[]>
      `SELECT concat(slug,'-',team,'-',round,'.json') AS file, xmin::text AS version
       FROM franchise_h2h_squads WHERE season=${season}`;
    for (const r of rows) revisions.set(r.file, r.version);
  }

  const next: Record<string, string> = {};
  const pending = files.filter(file => {
    const hash = manifest.squads[file];
    if (!hash) throw new Error("Missing file digest");
    const version = revisions.get(file);
    if (!forceRead && version && entries[file] === hash + "/" + version) {
      next[file] = entries[file];
      return false;
    }
    return true;
  });
  let written = 0;
  for (let start = 0; start < pending.length; start += 50) {
    const batch = pending.slice(start, start + 50);
    const data = await Promise.all(batch.map(async file => {
      const payload: Input = await checkedJson(resolve(root, "source/squads", file), manifest.squads[file]);
      const { slug, round, team, manager, franchise } = payload;
      if ([slug, team, round].join("-") + ".json" !== file) throw new Error("Franchise source identity mismatch");
      return { id: [season, slug, round, team].join(":"), season, slug, round, team, manager, franchise, payload };
    }));
    // No rewrites of unchanged JSONB, including the first run after upgrade.
    written += await db.$executeRaw`
      INSERT INTO franchise_h2h_squads AS old (id, season, slug, round, team, manager, franchise, payload, fetched_at)
      SELECT id, season, slug, round, team, manager, franchise, payload, (${fetchedAt}::timestamptz AT TIME ZONE 'UTC')
      FROM jsonb_to_recordset(${JSON.stringify(data)}::jsonb) AS x(
        id text, season text, slug text, round integer, team text, manager text, franchise integer, payload jsonb)
      ON CONFLICT (id) DO UPDATE SET manager=excluded.manager, franchise=excluded.franchise,
        payload=excluded.payload, fetched_at=excluded.fetched_at
      WHERE (old.manager,old.franchise,old.payload) IS DISTINCT FROM
        (excluded.manager,excluded.franchise,excluded.payload)`;
  }
  if (pending.length) {
    const rows = await db.$queryRaw<{file: string; version: string}[]>
      `SELECT concat(slug,'-',team,'-',round,'.json') AS file, xmin::text AS version
       FROM franchise_h2h_squads WHERE season=${season}`;
    for (const r of rows) revisions.set(r.file, r.version);
    for (const file of pending) {
      const version = revisions.get(file);
      if (!version) throw new Error("Missing persisted franchise source");
      next[file] = manifest.squads[file] + "/" + version;
    }
  }
  console.info("FRANCHISE_IMPORT", { checked: pending.length, skipped: files.length - pending.length, written });
  return async (snapshot: string) => {
    await writeFile(ledger + ".tmp", JSON.stringify({ snapshot, entries: next, rounds }));
    await rename(ledger + ".tmp", ledger);
  };
}
