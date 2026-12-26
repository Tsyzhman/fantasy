---
status: active
---

<a name="root"></a>

# INFRA-006: Continuous production deployment {#root}

<a name="plain-language"></a>

## In simple words {#plain-language}

Users keep using the current website while the next version is prepared. A deployment starts and checks a second web version before switching traffic. Stopping the serving website to build, back up, rehearse migrations or start its replacement is prohibited.

<a name="goal"></a>

## Goal {#goal}

A release keeps a healthy web target available at every step, preserves existing sessions and assets, and allows rollback before the previous runtime is retired.

<a name="governing-specs"></a>

## Control specifications {#governing-specs}

- `spec://common/main#root`: existing product workflows and shared authentication.
- `spec://common/structure#release-transport`: immutable source, transport, ancestry and bounded resources.

<a name="scope"></a>

## Scope and control {#scope}

The contract owns the immutable Docker production promoter and the Fantasy Scout Caddy upstream. It preserves `spec://common/main#root` and `spec://common/structure#release-transport`: exact committed source, ancestry, checksums, bounded resources and verified rollback. Other hosted applications, PostgreSQL, uploads and session data retain their ownership.

<a name="environments"></a>

## Environments and dependencies {#environments}

Production uses Docker's existing `fantasy-scout_default` network, the healthy PostgreSQL container, operator-owned runtime configuration and upload volumes. Caddy owns TLS and public routing on the host. GitHub Actions serializes production jobs; a host deployment lock excludes a second promoter, while existing collector locks protect worker handoff. Candidate ports are loopback only.

<a name="decisions"></a>

## Canonical decisions {#decisions}

Use two running web generations and a graceful upstream reload rather than rebuilding the serving container. Preserve canonical service names by renaming running containers; their port bindings do not change. Worker handoff remains exclusive because two scheduler workers would duplicate jobs. Do not rotate application credentials or clear the database/cache to deploy.

<a name="runtime"></a>

## Runtime and traffic {#runtime}

- CI builds runtime and migration images from the frozen lockfile on a digest-pinned Node 24 LTS base. The exact Node patch in `.nvmrc` matches every base stage; CI runs both runtime and setup image IDs without networking to verify their Node version and verifies the runtime non-root user before publishing the archive. The promoter loads the checksum-verified image archive and verifies both exact image IDs and release labels. Production never builds application images.
- The setup image shares the lockfile, Prisma schema, and operator source with the runtime build. Its separate build stage generates Prisma Client and supports migration, seeding, and price-sync commands. CI checks the setup entry points and the absence of web output in that image before publishing.
- Web and worker run as uid 1000 with all capabilities dropped and no-new-privileges. Web: 2 GiB, 2 CPUs, 128 PIDs and 1 GiB V8 old heap; worker: 4 GiB, 3 CPUs, 256 PIDs and 2 GiB V8 old heap. PostgreSQL has a separately measured 2 GiB/2 CPU/256 PID budget, applied online; relay has 128 MiB/0.5 CPU/64 PIDs. Validate full imports and simultaneous web versions against these budgets.
- Each Node process shares one Prisma client, connection pool and query listener across independently compiled Next server bundles. Loading another bundle must not create another pool.
- Docker's classic store identifies a config digest while containerd may identify an OCI manifest. Verify both through the exact exported archive: unique CI tags, Linux/amd64 config hash, source label and the OCI manifest-to-config digest binding. The loaded daemon ID must be one of those verified identities. Preserve both CI and loaded IDs in the release manifest; never accept labels alone or rebuild on the server to work around a mismatch.
- Web versions alternate between `127.0.0.1:3000` and `127.0.0.1:3001`. A candidate has schedulers disabled, uses the same database/session configuration and uploads, and passes health with the requested commit before promotion.
- `scripts/production-web-routing.py` changes only the `fantasy.tsyzhman.ru` upstream in `/etc/caddy/Caddyfile`. It checks the expected old port, validates the complete candidate configuration and reloads Caddy gracefully. It never restarts Caddy or edits another site's routing. A failed reload restores the original file.
- The old web remains running through the switch and a 30-second drain, then receives a graceful stop with a further 30-second timeout. Public health must confirm the exact candidate commit before finalizing the current-release symlink.
- Candidate and prior image static assets are combined from their original images, bounded to those two releases. Existing browser tabs can still fetch prior hashed JS/CSS after the old process stops. Authentication storage and secrets are retained; deployment does not revoke sessions.
- A stable compiler ID salt is supplied through a BuildKit secret mount. In the same build layer, strip the salt from both Node action manifests, remove private build caches and scan all build output for residual salt before publishing the runtime image. The active AES-256 encryption key is a separate mode-600 host file, injected into private runtime environments only; it never enters CI or a release artifact. Next 16.4.2 uses that runtime environment in preference to the cleared manifest. Current actions are unbound module-level functions: verify all existing IDs and old forms when rotating the runtime key. Closure-capturing or bound actions require an explicit compatibility review. `deploymentId` is the exact release commit. Unsaved Squad plans persist in tab sessionStorage, scoped by account/provider/league/season/squad, with a 24-hour TTL, 64 KiB per entry and eight-entry limit; saved baselines must match before restoration. Captains, locks, round links and transfer state survive refresh.
- Exactly one scheduler worker runs at a time. Only after the candidate web is healthy, the old worker stops and the new worker starts. Relay identities and volumes follow the actual mounted socket volume; collector locks and active-ingestion checks remain mandatory.
- Normalize inherited runtime environment keys to one effective final value before creating the next generation. Remove keys supplied by explicit runtime-role overrides from the inherited files, preserving private values and preventing duplicate growth across releases.
- The operator-owned VPN adapter accepts a complete AmneziaWG profile or a plain WireGuard profile. Plain profiles retain their protocol fields without adding obfuscation settings; partial AmneziaWG settings and executable configuration hooks are rejected. The new tunnel must pass the official FPL bootstrap probe before replacing the old VPN and relay; the serving web remains running.
- Web-owned FPL and probable-lineup schedules retain their cadence. A release-specific read-only activation file defers their startup in the candidate until the old web has stopped after draining; its content must match the candidate commit. HTTP readiness does not wait for activation. The pending timer is unreferenced and ends after activation or cancellation, preventing duplicate web schedules during preparation and draining. Authorized manual starts for these two sources also require ownership and return 409 while the new web is waiting. On startup failure the activation callback rechecks ownership before retrying with backoff capped at 60 seconds. After the enabled scheduler modules have initialized, the new web acknowledges the exact commit. The promoter waits up to 20 checks for this acknowledgement and reports an incomplete handoff on timeout. Successful activation confirms registration only. Verify each scheduled task separately against its due time and data result.

- If a daily FPL or probable-lineup timer fires during a manual sync, reserve a single scheduled pass for that source. Subsequent manual requests stay busy. The scheduled pass waits for completion or failure, then checks the exact activation marker again. It runs the full scheduled workflow, including eligible FPL deadline inputs or all configured lineup sources. Only an admitted scheduled pass enters job diagnostics. A failed pass still arms the next daily timer. Startup retains its existing cadence and creates no extra scheduled pass.
- After successful promotion, suspend the previous marker in place before draining. An owner that lost activation skips pending work. Restore the previous marker after its container stops so the retained release remains usable for recovery. Avoid switching over a scheduled slot, as a stopped release cannot transfer in-memory work.

<a name="heavy-jobs"></a>

## Heavy background jobs {#heavy-jobs}

The production worker sets `MALLOC_ARENA_MAX=2` to limit glibc allocation arenas. The scheduled franchise sync has a 1,536 MiB limit. A verified publication-only import keeps its separate 1,792 MiB limit. Custom maintenance commands retain 3,584 MiB. Every mode requires an additional 1,024 MiB of available host memory and takes the same host, volume and calculation locks. Only the fixed import accepts a read-only snapshot mount.

On the Linux production worker, full player-pool refreshes, isolated model forecast recalculation and the daily franchise collector share one process-lifetime exclusive `flock` at `/app/storage/franchises/.heavy-job.lock`. Calculation children retain their PID, Node IPC and signals. Waiting jobs remain outside Node and cannot retain a calculation working set. Exit or forced termination releases the kernel lock; the lock file itself is retained. The franchise collector starts at 09:10 Europe/Moscow. Keep source and deployment exclusion and atomic publication. Operator collection uses `ops/franchises-sync.sh`. A configured `FANTASY_HEAVY_JOB_LOCK_PATH` identifies the same lock for all three entry points. Local non-Linux launches retain their existing behavior.

KHL statistics and EP run at 05:00 Moscow. Football starts at 07:00 Moscow without startup replay. FPL runs on the active web relay. The worker refreshes shared FotMob data and calendars, then prices, external forecasts, squad imports and trends. Live, bookmaker feeds and predicted starting lineups retain their own schedules. Do not run full forecasts on a lineup change.

After refreshing calendars, take a single 14-day window from the start of league selection, inclusive. Use dated fixtures from FotMob and Sports.ru, exclude cancelled, postponed and completed games and deduplicate by league and season. Order leagues by next kickoff. Await the isolated model process, isolated pool process and bounded coverage audit of one league before beginning the next. Missing or failed inputs must not erase the last READY publication. Retain all rounds of a selected league. Pre-match planning uses morning projections. Log stage times, league selection, RSS and cgroup counters without user or query data.


Franchise source recovery reads at most 100 identities and 25 missing squad payloads per batch. Existing source files do not trigger JSON payload reads. Preserve the previous ready snapshot on failure and verify old collector processes are absent before removing stale collection markers.

The franchise CLI runs in one disposable container named `fantasy-scout-franchises-job`, using the exact worker image digest, database network and persistent franchise source volume. It starts no web server or schedulers and publishes no ports. The scheduled job has its own 1.5 GiB RAM limit, no swap, two CPUs and at most 128 PIDs. The long-lived worker keeps its separate 4 GiB limit. Startup requires at least 2,560 MiB available including 1 GiB of host headroom. The oneshot service invokes the scheduled wrapper. Only an initial host-lock or memory conflict (exit 75) triggers up to two retries at ten-minute intervals. Each wait releases the host lock. Manual invocations return immediately on failure. A calculation or validation failure keeps the last published report. The next sync revalidates the inputs before reusing completed rounds. Acquisition, pre-round calculation, round assembly and validation release their working sets before the next stage. A budget change requires measured working sets and a monitored complete production refresh. A private temporary environment file is removed on launcher exit. The job container uses `docker run --rm`. Keep the host deployment lock and shared calculation lock for the entire job.

An operator may resume a verified interrupted acquisition with `FRANCHISE_RESUME_AFTER=<timezone-qualified timestamp>` no older than three hours. HTTP reuse beyond the normal TTL is limited to responses since that checkpoint. Settled valid lineups and verified closed boards with identical source inputs remain eligible for reuse. Every run reconciles database scope revisions in a consistent read-only transaction. The regular timer does not set this override. The exact known H2H blank historical-lineup template remains missing data, never a zero XI, and is retried on later normal collections; malformed/error pages still abort publication.

<a name="data"></a>

## Data and compatible migrations {#data}

`fantasy_app` retains only schema usage, table SELECT/INSERT/UPDATE/DELETE and sequence usage. It has no ownership, superuser, CREATEDB, CREATEROLE, replication, BYPASSRLS, TRUNCATE or migration-journal write privileges. `fantasy_migrator` owns application schema objects, applies migrations and creates the disposable rehearsal database; its protected host credential is never copied to web/worker. `fantasy_operator` is the protected administrative/recovery identity. Default privileges of the migration owner grant runtime access to future tables. Ownership/attribute changes are transactional with short lock timeouts, preceded by isolated positive/negative probes; existing application credentials and sessions remain valid.

<a name="migrations"></a>

### Online migration compatibility {#migrations}

Pending migrations must carry a reviewed `deployment.json` with `mode: online` and the exact `sqlSha256` of `migration.sql`. This explicitly asserts compatibility with the currently serving and candidate binaries, including rollback to the old binary. An absent, mismatched or unsupported declaration aborts promotion without stopping the website.

PostgreSQL 16's bootstrap OID 10 cannot lose SUPERUSER. If it has the legacy runtime name, a short separate administrative session atomically renames it to `fantasy_operator`, creates the limited `fantasy_app` with unchanged credentials, and transfers application ownership. Remove the temporary transition login on success or rollback. Existing connections retain their original role until the old generations drain; after promotion only the protected operator owns OID 10. Each concurrent index uses one migration statement; the migration role has five-second lock and 120-second statement timeouts. Only when every pending migration is a checksum-reviewed single `CREATE INDEX CONCURRENTLY` statement may the private connection environment extend lock waiting to 30 seconds; ordinary/mixed DDL retains five seconds. Failed invalid indexes require an exact definition check, concurrent removal and migration rollback resolution before retry.

Keep custom-format backup verification and restore/apply rehearsal, but perform them while production serves traffic. Apply only the reviewed compatible migration set, with bounded database lock/statement timeouts in its SQL; check the old serving version afterward. Breaking schema changes require an expand/contract sequence across separate releases. A normal deployment must never silently fall back to a stop-and-replace path. Applied migrations are not undone by runtime rollback.

<a name="contracts"></a>

## Contracts and entry points {#contracts}

Deployment resolves the requested source to one full commit SHA and runs the reusable Check workflow freshly against that SHA before packaging. Required checks include production dependency audit, unit and database integration tests, migration drift, lint, types/build, isolated UI keyboard checks and release/SSH/resource regressions. Packaging checks out the same validated SHA and rechecks ancestry against current main; moving a ref cannot substitute an unvalidated tree. Validation failures preserve the running release.

Local dev cleanup previews or removes generated build and test output. It preserves database and upload directories, sign-in state, and operator backups.

All production SSH/SCP workflows require `DEPLOY_KNOWN_HOSTS`, provisioned by matching a host key through an independently trusted channel. An isolated private SSH configuration uses strict host verification and only this known-hosts file. Missing, malformed or mismatching keys abort the connection; live `ssh-keyscan` output is not an identity authority.

The canonical workflow may transfer its own freshly built immutable release artifact by HTTPS from GitHub artifact storage, controlled over the same pinned SSH channel. Bind the artifact to the current run and expected validated source; verify the full artifact digest and individual source/image checksums and identities before publishing the archive files atomically. Download into bounded private temporary storage, restrict ZIP entries to the expected release files, reject traversal/symlinks/mismatches and remove temporary downloads on failure. Obtain a short-lived verified HTTPS download URL immediately before transfer; never persist a GitHub token on the server or print the URL/token in logs. This transport changes neither the mandatory fresh Check and ancestry gates nor the canonical promoter, image verification, locks and continuous rollback behavior.

An explicit current-run prestaged transport mode may wait for the same artifact ZIP delivered by an operator over the trusted SSH channel when the runner/storage route is degraded. The receiving path is derived from the current run and artifact identity, receives complete bytes atomically, and is subject to exactly the same provenance/digest/allowlist checks and bounded waiting/cleanup. Operator delivery supplies bytes only: promotion remains exclusively inside Deploy Production after its fresh Check, ancestry and image checks. Parallel HTTPS range downloads are bounded, verify each range's status, position and length, and still require the complete artifact digest.

`Deploy Production` exports the exact validated commit with `git archive` through `scripts/archive-release-source.sh`. The production price-sync workflow uses the same script. It excludes archived documentation and work evidence from the operational archives. GitHub source archives include the complete committed tree for repository import. The release still records the commit and its full tree identity and checksums the exported bytes. It invokes the promoter with source archive path/SHA-256, release/commit/tree/version, image archive path/SHA-256 and exact runtime/setup image IDs. Internal `/api/health` checks include the requested commit; public health confirms the upstream actually changed. After compatible migrations, a bounded authenticated canary checks Squad SSR, the materialized player-pool route and its progressive API fallback; its ephemeral session is deleted. The routing helper accepts only the expected old and alternate port, rejecting unknown/ambiguous sites and concurrent configuration changes. Release manifests and `PRODUCTION_HISTORY.tsv` identify the resulting runtime.

<a name="recovery"></a>

## Rollout and recovery {#recovery}

The verified backup job estimates dump and restore space before creating a partial file and monitors the backup and verifier filesystems during the run. Reserve at least 5 GiB and 10% on each. A failed capacity check or invalid restored player set, catalog identity or complete lineup fails the job before promotion. Retain the previous verified dump. `--check-space` performs only the initial read-only estimate.

After restoring the dump on an isolated verifier, use `scripts/verify-restored-data.sql` to check READY counts and player IDs, the aggregate digest, unique catalog identities, completed lineups, trend entries and forecasts. A restore on the same host verifies the dump. Independent recovery requires a separate backup location and evidence from that location.

For an on-host application rehearsal, use `scripts/rehearse-application-recovery.sh` between promotions under the same lock. Restore a verified local dump on a disconnected network with a private anonymous volume. Enforce a 20 GiB free disk and 1.5 GiB available memory reserve during restore. The current image must pass revision, authorized squad reads and one successful worker queue read on the restored database. Report cumulative elapsed times. Isolate all traffic from live services and delete only verified rehearsal containers and their private storage.

The host runs `fantasy-temp-clean.timer` daily at 06:35 Europe/Moscow. Under the deployment lock, `scripts/clean-production-temp.py` removes only exact Fantasy Scout image and source upload archives in `/tmp` owned by the deployment user. Both the release and the unchanged regular file must be at least 48 hours old. Retained releases, hard links, symbolic links, busy files, partial transfers, database storage, backups, user uploads and other projects remain untouched. Preview is the default, deletion requires `--apply`. A busy promotion takes priority.

Keep the prior web, worker and relay until the candidate has passed internal and public health. If promotion fails, restore the old Caddy upstream before deleting the candidate, restore canonical container names and restart only the old worker. The old web must remain available. Retain the current and one stopped rollback release; remove only unused project relay volumes and bounded candidate/extraction containers. Never prune another application's resources.

Retain exactly one completed full PostgreSQL custom-format dump in `/var/backups/fantasy-scout`. Write new dumps to `.partial`, verify the entire archive by rendering it to `/dev/null`, then atomically publish the completed filename. Cleanup verifies the newest full dump again before deleting older dump files; invalid or changing archives abort deletion. Temporary partial dumps are never treated as backups. Scheduled artifact cleanup uses the same host lock as production promotion and the current checked-in cleanup implementation, including its backup helper. Application/session/source caches and persistent volumes are preserved. Production builds run in disposable CI builders. Host-wide unused build-cache deletion requires the explicit operator option `--prune-host-build-cache`; it removes build cache only, with no image, container, network or volume prune.

<a name="observability"></a>

## Verification and observability {#observability}

The hourly read-only report tracks every valid ready public index by OID, scan count and size in groups of 32. Record cluster I/O and WAL counters with reset timestamps. Include active KHL profile age, current match checkpoint coverage, the latest franchise publication, overdue deadline stages and duplicate delivery key counts. Do not retain user IDs, SQL text, external response bodies or notification content in monitoring output.

A completed scheduled job emits one `job-diagnostics` entry. The worker, web schedules,
isolated model and pool jobs, KHL runner and franchise importer use fixed job names.
`orm` counts calls in the job's async context including transactional calls and failures.
`processWindow` describes physical statements, CPU time, RSS, maximum sampled event loop
delay and concurrency across that process during the job. A short job with no samples
reports null delay. Intersecting process windows must never be added together.
Queries, values, exception text and account IDs are excluded. Setting
`FANTASY_JOB_DIAGNOSTICS=false` disables the job instrumentation on startup and leaves the
existing process diagnostics in place.

Cancelled GET requests are logged without paths or parameters and use a bodyless internal 499 only when the thrown value is the exact AbortError or ResponseAborted reason of the aborted incoming request. An upstream abort, an unrelated failure and all write errors retain their existing handling.

Each minute the main runtime reports cumulative start, finish and overlapping-start counts per observed job name within this process. Count running slots independently and include the age of the oldest running slot in milliseconds. Use deltas within one container, PID and commit. A finish includes failures and negative results. Verify outcomes against delivery keys, stage results, the ingestion queue and provider timestamps. Independent child processes report their own final events. At most four inactive delay histograms are retained for reuse. Concurrent jobs have separate histograms, reset before each start.

The read-only hourly sample records the remaining KiB above the preflight limits for a verified dump and an application rehearsal separately. The services share a host lock. The report marks a negative margin BLOCKED, a margin up to 5 GiB WARN and unavailable capacity UNKNOWN. The live preflight of each job still owns its decision. The sample never starts a backup, changes retention or removes files.

Hourly storage monitoring follows the current release through `fantasy-storage-report.timer`. It records host space, latest backup size, memory, restarts, bounded table and duplicate-index counters, and aggregate queue progress in the existing rotating journal. A sample runs as deploy with a 45-second limit and read-only database access. It does not publish identities, change PostgreSQL configuration or delete files. The promoter updates the verified backup script only where the operator already installed the backup service. Scheduling and backup destinations remain operator-owned.


Emit one additive SQL summary per completed five-minute window. Include totals for the top 20 and remaining fingerprints. Named cache counters are cumulative per process and contain no keys. The worker samples table and index sizes and direct and cross-competition XI requests daily. A size sample taken after a worker restart starts a new series for that process.

`ops/monitoring/storage-report.sh` reads filesystem capacity, visible journals, local dumps and database size. `scripts/audit-runtime.sql` reports index definitions, constraints, write activity, provider gaps and queues in a bounded read-only transaction. Both write to stdout. Capture snapshots outside the serving host to compare across time. A zero scan count alone never authorizes removal.

Caddy assigns a request UUID and records it with upstream and release commit; application errors include the same ID, PID and commit. Every minute, bounded process diagnostics record CPU, RSS/heap/external memory and event-loop delay. SQL is represented by at most 128 hashed fingerprints and top 20 summaries in a five-minute window, without parameter values. PostgreSQL slow-query/temporary-file logging is bounded and redacts bind parameters; runtime diagnostics report actual interval deltas for temp files, never cumulative counters as a short-window result. The operational SLO is a rolling 24 hours with retained start/end coverage and unchanged <1% 5xx threshold. Fixed beta evidence remains a separate historical artifact and an explicit beta acceptance mode.

Release manifests, image labels, internal health and public health agree on version/commit. Each rollout records candidate readiness, traffic switch, drain and rollback decisions. Verify public responses repeatedly during a real promotion, including an old static asset after switching. Check failed migrations, duplicate workers/jobs/deliveries, memory, OOM/restarts, release count and temporary containers/volumes after completion.

<a name="traceability"></a>

## Implementation ownership {#traceability}

The promoter, routing helper, online migration validator, relay adapter and their direct behavioral tests carry this specification's `@spec` markers. `AGENTS.md` and `docs/operations/DEPLOYMENT.md` expose the mandatory rule to future changes.

<a name="acceptance"></a>

## Readiness {#acceptance}

Unready candidates and unsafe migrations preserve the serving version. Routing validation/reload failures restore the old configuration. Successful promotion has no interval with zero serving web processes, one scheduler worker, available prior static files, exact public revision and bounded retained resources.

Regression checks reject invalid/different release SHAs and require packaging to depend on full validation. An isolated loopback SSH server verifies that a trusted key reaches authentication while a substituted key fails before authentication without modifying the trust file; malformed and wrong-endpoint input also fails closed.

<a name="relationships"></a>

## Related contracts {#relationships}

- `spec://modules/khl/INFRA-001-khl-data-ingestion#operations`: collector exclusion.
- `spec://modules/franchises/FEAT-005-franchise-analytics#data`: franchise collector lock and retained storage.
- `spec://modules/telegram/INFRA-005-deadline-pipeline#recovery`: operator notification configuration and deduplicated delivery.
- `spec://modules/machete/INFRA-004-sorareinside-starters#runtime`: private source credentials and refresh scopes.

<a name="changelog"></a>

## Change history {#changelog}

- 2026-11-13: Keep GitHub source archives complete for repository import and apply history exclusions when packaging production deploy and price-sync archives.
- 2026-11-06: WI-099 separates setup from web compilation and excludes repository history artifacts from release exports.
- 2026-11-04: WI-090 — current-run HTTPS artifact delivery with provenance, full archive digests, strict SSH control, bounded allowlisted extraction and atomic transport files; canonical validation/promotion is unchanged.
- 2026-11-04: WI-087 — fresh exact-SHA reusable validation before packaging and independently trusted pinned SSH host identity across production workflows.
- 2026-12-24: WI-043 — isolate per-round calculations and snapshot validation, bound retries and keep the host reserve.
- 2026-11-04: WI-088 — column-based aggregation and streamed output; measured 3.5 GiB disposable job budget with unchanged 1 GiB host headroom and mandatory complete-refresh verification.

- 2026-10-23: WI-081 — retain one verified full dump, publish backups atomically, share the deployment lock for scheduled cleanup and support explicit complete host build-cache removal.

- 2026-10-23: WI-080 — normalize inherited runtime environment and exclude explicit role overrides so repeated promotions do not accumulate duplicate configuration.

- 2026-10-21: WI-079: bound operator source resume to a verified three-hour acquisition checkpoint, refresh database exports, and keep known absent historical lineups explicit and retryable.

- 2026-10-21: WI-079: serialize heavy worker calculations and bound franchise source recovery; retain refresh cadence.

- 2026-10-20: WI-078 — accept an operator-supplied plain WireGuard profile in the existing guarded VPN rotation without weakening its API probe or configuration allowlist.
- 2026-10-09: WI-060 — prohibit direct production replacement and require a verified second web version with graceful traffic switch and compatible online migrations.
- 2026-10-10: WI-072 — least-privilege database identities, Node 24, CI image artifacts, resource budgets, domain canary, stable actions/drafts and bounded correlated diagnostics. F02 is explicitly excluded: existing pre-release backup/rehearsal remains; no new offsite schedule/PITR.
