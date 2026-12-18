# Deployment

<!-- @spec spec://common/INFRA-006-continuous-deployment#contracts -->

The only production promoter is [Deploy Production](../../.github/workflows/deploy-production.yml), governed by `spec://common/INFRA-006-continuous-deployment#root`. Package a clean committed ref present on origin that contains both current main and the serving production commit.

## Prepare and verify

Run `npm run check`, isolated database integration checks, `python3 scripts/continuous-deployment.test.py`, `node --test scripts/strip-server-action-key.test.mjs` and source/version verifiers. CI uses `.nvmrc` and `npm ci`; Docker uses digest-pinned Node 24 LTS. CI builds runtime/setup images with exact commit/version labels and a stable `NEXT_SERVER_ACTIONS_ID_SALT` supplied through BuildKit. The build removes that compiler salt from manifests/caches in the same layer and rejects residual salt. The separate active encryption key stays on the host and is injected only into runtime containers. The setup image uses pinned dependencies, Prisma Client, and operator source. CI verifies it can start the Prisma CLI and contains no web build. `scripts/archive-release-source.sh` exports the verified Git commit and excludes work evidence and archived guides from the release archive. CI retains the source and image checksums, then removes its temporary builder. The VPS only verifies and loads those images.

Run the workflow with `dry_run=true` first. Commit/tree/version, source checksum, exact runtime/setup image IDs and image checksum identify the reviewable release. Promote the same verified ref with `dry_run=false`. Releases are serialized; history rollback is rejected.

## Continuous rollout

The workflow transports only its own freshly built artifact. `artifact_transport=https` downloads it on the server using eight bounded HTTPS ranges; the GitHub credential stays in CI and the short-lived signed URL travels only through SSH stdin. The artifact ID, current run/attempt/repository, full ZIP digest, four archive entries, individual hashes and image manifest must all agree before the existing promoter can run.

For a slow runner/server route, dispatch the same workflow with `artifact_transport=operator-prestage`. Its `WAITING_CI_ARTIFACT` line reports the exact current release, run, attempt, artifact ID, digest and private inbox path. The workflow waits at most 20 minutes. On the trusted operator machine, set `GITHUB_REPOSITORY`, `GITHUB_REPOSITORY_ID`, `GITHUB_SHA` (workflow revision), `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`, `ARTIFACT_ID`, `ARTIFACT_DIGEST` (hex without `sha256:`) and `RELEASE` from that run; supply `GITHUB_TOKEN` only in the process environment. Run `python scripts/transfer-ci-artifact.py --download-zip <new-local-path.zip>`. This command checks current-run provenance and the complete digest and never invokes the promoter. Upload the verified ZIP over pinned SSH to the reported inbox path with an added `.partial` suffix, mode 600 inside the deploy-owned mode-700 directory, then rename it atomically to the reported final name. The workflow independently repeats all checks and continues its canonical promotion. Never reuse another run's artifact, publish a partially uploaded final name, print credentials/signed URLs or manually invoke the promoter. Remove an abandoned `.partial` only after confirming its writer has exited; successful verification consumes the inbox ZIP and removes temporary extracted files.

The daily `ops/systemd/fantasy-verified-backup.timer` runs at 04:40 host time with up to five minutes of jitter. Install its matching service and `scripts/verified-production-backup.sh` at the service's ExecStart path. It takes the deployment lock, dumps the serving database, restores into a disposable network-isolated PostgreSQL using the serving image, then publishes the verified dump. Inspect `journalctl -u fantasy-verified-backup.service` for completion time, size, table count and restore duration.

The serving web remains running while the alternate loopback web is prepared. Only reviewed online migrations with matching SQL hashes are permitted. Existing custom-format backup, restore/apply rehearsal and old-version health checks run before promotion. A bounded authenticated canary checks Squad SSR, its materialized pool and progressive fallback after migrations; its temporary session is removed.

The promoter starts the candidate on port 3000 or 3001, verifies its exact commit, hands off the single scheduler worker, and switches only Fantasy Scout through a validated graceful Caddy reload. The prior web drains for 30 seconds and stops gracefully. Web-owned schedules activate after the drain. Prior/current hashed assets remain available. Stable actions and bounded tab-local unsaved Squad drafts preserve existing clients. A failed switch restores the old upstream before removing the candidate. Applied additive migrations remain compatible with the old binary.

Never stop the serving web to build/back up/rehearse, restart Caddy for rollout, replace live files or run `docker compose down`. PostgreSQL, uploads and session data retain their volumes. Retain current plus one rollback and one verified full database dump. New dumps use `.partial` until full archive verification succeeds; cleanup verifies the newest full dump before removing older dump files. Install both `scripts/prune-production-artifacts.sh` and `scripts/prune-production-backups.py` in the host maintenance directory. Scheduled cleanup uses `/home/deploy/.cache/fantasy-production-deploy.lock`, shared with the promoter. Shared Docker build cache is untouched unless an operator explicitly enables `--prune-host-build-cache`, which removes all unused build cache without pruning images, containers, networks or volumes. CI uses disposable builders; application deployment creates no host build cache.

## Credentials and budgets

`fantasy_app` is the web/worker CRUD identity. Protected mode-600 host files under `/home/deploy/.config/fantasy-scout/`: `database-migration.env` owns migrations/rehearsals, `database-operator.env` owns recovery, `server-actions.key` supplies the private active encryption key, and `server-actions-id-salt.key` preserves the compiler IDs. The active encryption key is absent from GitHub and all image layers. Migration/operator credentials are absent from runtime containers. Initial restriction uses reviewed `scripts/configure-production-database-roles.py` after isolated permission probes; `--verify-only` repeats read/rollback/negative checks.

The optional `sportlab.env` file in the same directory supplies `SPORTLAB_FUN_SYNC_ENABLED`, `SPORTLAB_EMAIL` and `SPORTLAB_PASSWORD` to the worker. Use `SPORTLAB_FUN_SYNC_ENABLED=true` to import FUN hourly.

Reviewed single concurrent index migrations receive a bounded 30-second lock wait through a derived private URL; ordinary/mixed DDL retains five seconds, and all statements retain 120 seconds. Recover an interrupted concurrent build only after verifying its exact invalid index definition: drop that index concurrently, resolve that migration as rolled back, and retry through the canonical promoter.

Web/worker run as uid 1000 with dropped capabilities/no-new-privileges. Budgets: web 2 GiB/2 CPUs/128 PIDs (1 GiB V8), worker 4 GiB/3 CPUs/256 PIDs (2 GiB V8), PostgreSQL 2 GiB/2 CPUs/256 PIDs and relay 128 MiB/0.5 CPU/64 PIDs. Apply PostgreSQL limits online after checking peak and full-import rehearsal. Check simultaneous web generations, external memory and OOM/restarts; idle memory does not establish capacity.

If the legacy runtime is PostgreSQL's bootstrap OID 10, the role adapter preserves that immutable superuser as the protected `fantasy_operator` and creates a limited runtime login with the same credentials. Existing old-generation connections retain their original role until draining; verify the new web/worker connections and absence of the temporary transition login after promotion. `configure-production-postgres.py` applies the database budget, redacted slow/temp-file logging and migration timeouts online, without a database restart.

## Verify the running release

```bash
curl -fsS https://fantasy.tsyzhman.ru/api/health
cat /var/www/fantasy-scout-current/.release-commit
docker inspect fantasy-scout-web --format '{{.Image}}'
docker stats --no-stream fantasy-scout-web fantasy-scout-worker fantasy-scout-postgres
```

Public/internal health, source manifest and OCI revision must agree. `PRODUCTION_HISTORY.tsv` and [Production releases](PRODUCTION_RELEASES.md) record verified releases; no historical beta is described as current. Check domain canary, old tabs/actions/drafts, provider health, duplicate jobs/deliveries and retention. Keep real coverage failures visible.

Franchise collection starts every three hours at minute 10 MSK. Run it through `bash /var/www/fantasy-scout-current/ops/franchises-sync.sh` or its systemd service. Collection, full player-pool refreshes and isolated forecast recalculation share one process-lifetime kernel flock; delayed cycles wait without overlapping. The host collector/deploy lock still protects worker handoff. KHL full statistics uses its daily timer/lock. Inspect service status/journals before recovery; verify old collector PIDs are absent before removing stale `.sync.lock` or `.collection.lock` markers. Quality, price and snapshot schedulers share active scopes; manual commands retain domain checks.

`ops/franchises-job.py` launches the CLI in a disposable container using the worker's exact image digest, database network and franchise volume. The CLI has its own 3.5 GiB/no-swap, two-CPU and 128-PID budget and requires 4.5 GiB available host memory before launch, retaining 1 GiB host headroom. The column-based computation and streamed JSON avoid duplicate full working sets; verify the complete Linux collection/calculation/import cycle under monitoring after changing this budget. It exposes no ports and starts no scheduler. The shared source-volume flock serializes calculations across containers; the host lock prevents worker promotion during a job. The private temporary environment file and the one-off container are removed after exit.

Operator recovery pipes a new password to `scripts/recover-admin.cjs <existing-email>` in a one-off container with the protected operator env, never through public setup or a command-line password. It restores an existing administrator and records completion; setup stays closed.

Existing pre-release backups and restore rehearsals remain mandatory. Offsite backup/PITR expansion (F02) is excluded. [Monitoring](PRODUCTION_MONITORING.md) owns diagnostics. Superseded beta/PM2/reset procedures and incident snapshots are in [the archive](https://github.com/Tsyzhman/fantasy/blob/bd493e0f61f64843f169821e2de9272ee018d561/docs/operations/archive/DEPLOYMENT-before-WI-072.md).
