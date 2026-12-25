# Performance and recovery checks

Run the following on an isolated checkout with the same Node build and lockfile for both revisions.

```sh
npm run typecheck
npm test
npm run lint
npm run build
npm run benchmark:squad-interactions
npm exec --offline -- tsx scripts/benchmark-football.ts
```

Compare the complete selection digests for each strategy before interpreting timings. The generated inputs cover 603 fixtures, 618 bookmaker events and a 640-player pool. The first odds run includes warm-up. Measure peak RSS in separate processes with the same CPU and memory limits. The interaction benchmark compares isolated checks to a shared evaluator in one revision.

For browser checks, use an isolated database, synthetic identities and a local-only web server. Disable `INGESTION_WORKER_IN_PROCESS`, `FPL_PRICE_SYNC_ENABLED` and `PROBABLE_LINEUP_SYNC_ENABLED`. Enable `KHL_ENABLED` for the seeded KHL tests. The keyboard suite uses its own local fixture.

```sh
npm exec --offline -- playwright test --config e2e/ui-keyboard.config.ts
```

## Read-only sampling

Use an existing PostgreSQL connection configured for the intended database. These reports do not start migrations, collect raw SQL text or reschedule work.

```sh
psql -X -v ON_ERROR_STOP=1 -f scripts/audit-runtime.sql
psql -X -v ON_ERROR_STOP=1 -v league=63 -f scripts/check-squad-replay.sql
bash ops/monitoring/storage-report.sh
```

The replay compares successive publications within the same contest and settings. It reuses equal historical statistics and projection details, retains changed values, and checks a digest over all rows in canonical player ID order. A false result or missing predecessor is insufficient evidence for reuse. The component byte count is a logical estimate. It does not account for compression, references, indexes or retention. Ranking and pricing still use the full application path.

Compare disk readings in bytes on the same filesystem. Capacity for a restore includes the decompressed database, indexes, WAL and temporary space. Check the target filesystem, available bytes, inodes and the size of the most recent database before starting. During a test, compare the free space to the pre-test sample. Stop the isolated verifier if reserve is at risk. Capture the disposable container and anonymous volume IDs. Check that both disappeared and that free space returned after cleanup. Keep unrelated volumes, release images and all backup files intact.

## Verified backup

Install `scripts/verify-restored-data.sql` alongside `scripts/verified-production-backup.sh`. A copy in the current release under `scripts/` is also supported. The verifier refuses to start without the integrity checks. Run the capacity probe as the backup service account.

```sh
bash scripts/verified-production-backup.sh --check-space
python3 -B scripts/verified-production-backup.test.py
```

The read-only probe prints KiB and exits before acquiring locks or creating a dump. The local tests use a temporary directory and stub Docker. The initial estimate includes one source database for the compressed archive, twice its size plus 1 GiB for the restore, and a reserve of 10% or 5 GiB, whichever is larger. Free space is sampled every five seconds during the dump and restore. Concurrent writers can still exhaust space between samples.

A failed capacity, restore or integrity check exits with nonzero status. The exit handler removes the current partial file and its isolated verifier with anonymous volumes. Existing snapshots are preserved. After a host crash or forced termination, inspect the backup verifier label and temporary files before another run.

## Isolated restore

Use only the disconnected verifier after restoring an existing dump. Execute the following against that verifier before disposing of it.

```sh
psql -X -v ON_ERROR_STOP=1 -f scripts/verify-restored-data.sql
```

Require zero invalid READY sets. Compare the digest and row counts with a manifest at the same backup boundary where available. Later live counts can legitimately differ. A successful local restore does not verify any off-host copy or a traffic switch.

### Application recovery rehearsal

Run `bash scripts/rehearse-application-recovery.sh` as deploy from the current release, outside the rollout window. Run `python3 -B scripts/rehearse-application-recovery.test.py` for the offline stub checks. The rehearsal holds the release lock. It reads the newest verified dump on the host. It checks capacity for twice the current DB plus 1 GiB and reserves 20 GiB on the root filesystem and 1.5 GiB of available RAM. It requires Docker data on that filesystem.

The restore runs on an isolated loopback network using the local PostgreSQL image. The current web and worker images share only the verifier's loopback interface. No production env file, service credentials, mounts, published ports or external routes are supplied. Database integrity checks run before application startup. The canary creates a short-lived session in the verifier and checks the squad page and two API routes. The worker must read its queue without ORM errors. Times are cumulative seconds from the start of the rehearsal, excluding recovery of a lost host. No traffic is switched and no real messages are sent. The cleanup trap checks the unique `fantasy.recovery` owner label before removing each disposable container and verifies removal of the anonymous data volume. A nonzero exit requires investigation. After loss of power inspect leftover containers and volumes manually.

### Hourly storage samples

Use `journalctl -u fantasy-storage-report.service -o cat` on the host. Each `indexes` record contains a chunk number, total count, never-read non-unique count and their total size in bytes, then up to 32 space-separated triples of index OID, scans and bytes. Resolve names in `pg_stat_user_indexes` on the same host. Compare only uninterrupted intervals across a stable index definition, OID and statistics epoch. A zero scan count alone never authorizes removal.

`io` counts cluster reads, writes, extends, hits and evictions per backend type and object. `wal` counts bytes, records and full-page images since its reset. Neither includes SQL text or parameters. Use deltas within one statistics epoch. The sample is separate from application timings.

`profiles` counts active KHL players and their checkpoints, oldest and newest observations, missing or at least 48-hour-old checks and recorded failures. `finals` counts mapped current final games, missing checks, failed checks, the oldest and newest observation, and checks at least seven days old. These ages are independent of statistical coverage. `franchise` lists the three most recent snapshot sizes and publishing times. `deadlines` counts queued stages past both their due and retry timestamps by five minutes. `outbox` records totals and duplicate delivery keys per state and across all states without logging identities or messages.
