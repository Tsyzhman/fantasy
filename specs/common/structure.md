<a name="root"></a>

# Technical map {#root}

The public squad functions in `src/machete/squad_logic.ts` dispatch to `squad-core.ts` and `global-strategy-planner.ts`. Shared analysis types live in `global-strategy-analysis.ts`. `squad-pool-wire.ts` owns the optional compact response. `player-photo-requests.ts` bounds request concurrency and confirmed misses. `src/lib/providers/fpl-schedule.ts` supplies FPL freshness cutoffs. The scheduled football sources share `src/server/football-source-health.ts`.

The public football planner and its lightweight shell stay in `src/machete/squad_planner.ts`.
Under `src/machete/`, `squad-planner-data.ts` loads inputs, calculates player rows without database access, then assembles the requested squad.
`squad-player-history.ts` reads historical features and `squad-fpl-forecast.ts` handles official FPL points.
`squad-roster.ts` resolves the contest and roster. `squad-fixtures.ts` builds the calendar and team strengths.
`squad-formulas.ts` calculates point components and explanations. `squad-pool-cache.ts` owns the shared pool and separate user overlays.

Runtime monitoring and restore checks live in `ops/monitoring/storage-report.sh`, `ops/monitoring/storage-headroom.awk`, `scripts/audit-runtime.sql`, `scripts/check-squad-replay.sql`, `scripts/verify-restored-data.sql` and `scripts/rehearse-application-recovery.sh`. Use the operating instructions in `docs/reference/PERFORMANCE_CHECKS.md`.

The football identity registry in `src/machete/reviewed-sports-identities.ts` and the operator repair in `scripts/reconcile-reviewed-football.ts` implement the Machete player identity contract. Preview is the default. Reviewed corrections never promote a footballer to the active roster.

The daily football worker uses `src/providers/fotmob/public-player-page.ts` for bounded public profile reads and `verified-player-history.ts` for compact, player-level history. The data quality reader and all-player history share those records. The reviewed football CLI also verifies missing price identities and supports a Portugal-only history repair.

## Franchise analytics
`ops/franchises-sync.sh` and `ops/franchises-job.py` run the bounded collector and supervised import. `scripts/import-franchise-data.ts` validates the export against the shared sources before publishing. The decoder in `src/server/franchises/snapshot.ts` supports versions 1 to 3.

Under `spec://modules/franchises/FEAT-005-franchise-analytics#data`, `scripts/franchise-analytics/public_reader.py` owns bounded public H2H reads and connection reuse. `scripts/franchise-analytics/delta.py` reconciles projected PostgreSQL inputs, `round_cache.py` owns dependency checks and reusable results, and `incremental.py` assembles league rounds into v3. `src/server/franchises/incremental-import.ts` verifies source manifests and successful import receipts.

`src/franchises/`, `src/server/franchises/`, `src/app/franchises/`, `src/app/api/franchises/`, `scripts/franchise-analytics/` — подготовка снимка, алгоритмическая агрегация по дистанции, общий UI и xФО. Namespace: `spec://modules/franchises/FEAT-005-franchise-analytics#root`. Независим от ограничений франшизы Machete; использует общий session auth и статистику core_data.

## Sports trends и Telegram deadline

KHL planner page reads share one database snapshot in `src/server/khl/planner-snapshot.ts`. Published forecast details use `src/server/khl/read-model.ts` under `spec://modules/khl/INFRA-002-khl-storage-and-api#api`.

Squad saves, contest validation, saved round plans and transfer baselines live in `src/machete/squad-persistence.ts` under `spec://modules/agents/FEAT-017-squad-workflows#squads`. The planner re-exports its previous public API.

Sports.ru price membership, player positions, base cards and bounded load-order cache: `src/machete/squad-price-roster.ts` under `spec://modules/machete/FEAT-001-global-ranking-strategy#contracts`.

Sports.ru club limits and cached Squad rule reads: `src/machete/sports_ru_team_limits.ts`, `src/machete/squad_planner.ts`; ownership `spec://modules/machete/FEAT-001-global-ranking-strategy#club-limits`. Import defaults and current-season contest migrations share the explicit league-ID matrix.

Player identity letter folding: `src/machete/player-identity.ts`; Sports.ru mapping, FPL full-name/position matching and FPL price-backed virtual roster reads share `spec://modules/machete/FEAT-001-global-ranking-strategy#player-identity`. Shared FotMob memberships and starter flags are not written by FPL availability reads.

Contracts: `spec://modules/machete/FEAT-006-sports-popularity#root`, `spec://modules/telegram/FEAT-007-deadline-assistant#root`, `spec://modules/telegram/INFRA-005-deadline-pipeline#root`. Ownership: `src/providers/sports-ru-trends/` (feed/article HTTP и parser), `src/server/sports-trends/` (collector, ownership snapshots, scheduler), `src/machete/sports-trends.ts` (read view), `src/server/telegram/` (link service, webhook, bot API, rate limits), `src/server/deadline-reports/` (campaign planning, classifier, renderer, delivery) и `src/app/api/telegram/webhook/`. Флаги `SPORTS_TRENDS_SYNC_ENABLED`, `TELEGRAM_LINK_ENABLED`, `TELEGRAM_DEADLINE_ENABLED`, `TELEGRAM_SEND_ENABLED`, `TELEGRAM_PAID_BROADCAST_ENABLED` по умолчанию off. Existing Sports price/squad import, Sorare, scoring and session auth retain their ownership. The historical rollout plan is indexed in the [documentation archive](../../docs/archive/README.md#superseded-guides-and-reports).

## Runtime

- Next.js App Router, React, TypeScript (`src/app`, `next.config.mjs`).
- Prisma Client and versioned SQL migrations (`prisma/schema.prisma`, `prisma/migrations`).
- PostgreSQL locally via Docker Compose on host port `5433` (`docker-compose.yml`, `docs/development/LOCAL_DEVELOPMENT.md`).
- Tailwind CSS for application pages.
- Node test runner through `tsx --test`; Playwright for e2e.
- Production packaging through Docker and the scripts in `docs/operations/DEPLOYMENT.md` / `docs/operations/DOCKER_PRODUCTION.md`.
- ExcelJS archive matcher compatibility: `vendor/minimatch-compat/` delegates to patched minimatch 11.x and retains the legacy glob token metadata required by its archive dependencies; regression ownership `src/lib/excel-glob-compat.test.ts`, `spec://common/INFRA-006-continuous-deployment#runtime`.
- Hourly full Squad pool refreshes use the bundled `scripts/refresh-fantasy-player-pool-snapshots.ts` child process. The existing scheduler holds its full/incremental exclusion until child exit; a stopped parent terminates the child. Atomic READY publication and the prior ready revision on failure are preserved. Child exit releases native database/allocator memory; incremental queue polling stays in the worker.

<a name="heavy-jobs"></a>

## Heavy background jobs {#heavy-jobs}

`src/server/heavy-job-process.ts`, the pool/model schedulers and `ops/franchises-sync.sh` own the shared Linux calculation exclusion under `spec://common/INFRA-006-continuous-deployment#heavy-jobs`. `src/server/franchises/restore-sources.ts` owns bounded missing-file restoration under `spec://modules/franchises/FEAT-005-franchise-analytics#data`. The canonical contracts preserve cadence and publication while preventing concurrent heavy working sets.

`scripts/franchise-analytics/forecast_sources.py` owns exact UTC-deadline matching, pre-deadline selection and duplicate-alias validation for planning snapshots under `spec://modules/franchises/FEAT-005-franchise-analytics#time`.

`ops/franchises-job.py` owns the disposable franchise CLI container, immutable worker-image selection, shared source volume/lock, private environment-file lifetime and separate host-checked memory budget under `spec://common/INFRA-006-continuous-deployment#heavy-jobs`.

## Modules and code ownership

`src/machete/fantasy-player-pool-snapshots.ts` owns the compact player list and optional per-player projection details for each Sports.ru snapshot. `src/app/api/machete/squads/projection-details/route.ts` serves the selected revision for eligible requests and retains the planner fallback. `src/machete/fantasy_projection_service.ts` owns training-season selection and the bounded calibration cache under `spec://modules/machete/FEAT-001-global-ranking-strategy#contracts`.

`src/components/use-modal-focus.ts` owns shared modal keyboard focus containment, restoration and body scroll lifetime under `spec://common/PROP-002-editorial-sport-design#contracts`. The isolated `e2e/ui-keyboard.config.ts` browser suite exercises real table/planner components without production accounts or database writes.

`src/server/deadline-reports/fpl.ts` resolves the linked FPL entry, verifies the completed gameweek and reads or records public picks for enabled subscriptions. The scheduled job reuses the manual import's read-only membership checks without changing saved plans.

`src/server/deadline-reports/publication.ts` owns transaction fencing before report/outbox publication under `spec://modules/telegram/INFRA-005-deadline-pipeline#recovery`; campaign/version/lease checks precede side effects.

Shared visual system: `src/app/globals.css`, `src/components/app-header.tsx`, `src/components/intent-link.tsx` for home and breadcrumb navigation, theme/density controls and early preferences in `src/app/layout.tsx` follow `spec://common/PROP-002-editorial-sport-design#root`. The module styles in `src/app/franchises/ui.module.css` and `src/components/khl/KhlSquadPlanner.module.css` share its surface, typography and density tokens. The canonical user-supplied instruction is `docs/design/DESIGN.md`.

| Area | Responsibility | Primary code |
|---|---|---|
| League strength | `spec://modules/machete/FEAT-015-league-strength#root`: bounded season reader and Massey rating view | `src/machete/league-strength*.ts`, `src/app/machete/leagues/[leagueId]/strength/` |
| Spec workflow tooling | PROP-001: explicit standalone/managed mode validation, mirrored client skills and contract fixtures | `.agents/skills/spec-driven-work/scripts/check-workflow.mjs`, `.claude/skills/spec-driven-work/scripts/check-workflow.mjs`, `src/lib/workflow-validator.test.ts` |
| Machete UI | League, player, model, squad, and sync screens | `src/app/machete` |
| Squad player card | FEAT-003: contact-sheet pitch/bench card and themed styles | `src/components/machete/FantasySquadPlanner.tsx`, `src/app/globals.css` |
| Squad snapshot reads | FEAT-001 covers shared SSR and API snapshot eligibility, ordered player rows, progressive cursors and batch sizes | `src/machete/squad-snapshot-read.ts`, `src/machete/squad-player-pool-batches.ts`, `src/app/api/machete/squads/route.ts` |
| Machete domain | Read models, scoring, Sports.ru mapping, squad planning | `src/machete` |
| Squad pool and explanations | FEAT-001: virtual desktop pool, paginated touch cards, selected metrics, accessible widths and forecast explanations. FEAT-004: rotation-risk column and tooltip | `src/components/machete/PlayerPool.tsx`, `ColumnResizeHandle.tsx`, `planner-explanations.tsx` |
| Squad commands, data and drafts | FEAT-001/INFRA-006: captain/selection/round transitions, bounded saved-view and export requests, tab draft lifecycle | `src/components/machete/planner-squad-commands.ts`, `planner-data.ts`, `planner-draft.ts`, `use-planner-draft.ts` |
| Squad projection and team strength | FEAT-001: pure forecast arithmetic and normalized team-strength inputs; public planner exports remain compatible | `src/machete/squad-projection.ts`, `src/machete/squad-team-strength.ts` |
| Cup season validation | FEAT-001 validate listed and verified fixture dates, reconcile reviewed 2025/26 identities | `src/core_data/scope-validation.ts`, `scripts/reconcile-cup-seasons.sql` |
| FotMob subscriptions | FEAT-001 parse published calendar IDs and verify per-match evidence before inserting under an existing competition | `src/providers/fotmob/published-calendar.ts`, `src/core_data/subscription-recovery.ts`, `src/lib/providers/bounded-text.ts` |
| Public calendar | FEAT-001 group dated and postponed Sports.ru observations for administrative review | `src/lib/providers/sports-ru-calendar.ts`, `src/core_data/public-sports-calendar.ts`, `src/app/admin/ingestion/page.tsx` |
| Squad forecast inputs | FEAT-001: verify the provider calendar, player list and completed match stats, reconcile exact calendar duplicates and refresh the forecast pool | `src/machete/verified-planner-inputs.ts`, `src/machete/sports-ru-match-recovery.ts`, `src/machete/sports-ru-reviewed-match-players.ts`, `src/server/fantasy-provider-schedule.ts`, `src/server/sports-ru-fantasy-sync-scheduler.ts` |
| Squad transfer start evidence | FEAT-001: derive match-specific start eligibility from published projections and verified lineup history | `src/machete/squad-transfer-ranking.ts`, `src/machete/squad-start-evidence.ts` |
| Current Squad FFO | FEAT-001: automatic Sports.ru scope, exact open tour, latest imported batch and compact status update | `src/server/foontasy-forecast-scheduler.ts`, `src/machete/foontasy_forecasts.ts`, `src/machete/squad-foontasy.ts`, `src/app/api/machete/squads/snapshot/route.ts` |
| Football league translation | FEAT-001: shared feeder pairs and attack factors for earlier player history in Squad and the internal horizon projection | `src/machete/player-season-prior.ts`, `src/machete/squad_planner.ts`, `src/machete/foontasy_style_forecast_service.ts` |
| Sports.ru research forecasts | FEAT-001: archived replay, FO and Alt point calibration, expected points and the chance of 5+ in Squad | `scripts/research/*squad*study*`, `scripts/research/backtest-squad-research.mts`, `scripts/research/*squad-five-plus*`, `scripts/research/train-squad-point-calibration.py`, `src/machete/squad-point-*`, `src/machete/squad-research-*.ts`, `src/components/machete/PlayerPool.tsx` |
| SportLab FUN | FEAT-001: exact Sports.ru season, tour and player IDs, hourly import, selected-tour Squad column | `src/lib/providers/sportlab-fun.ts`, `src/machete/sportlab-fun.ts`, `src/server/sportlab-fun-scheduler.ts`, `src/app/api/machete/squads/fun/`, `src/components/machete/PlayerPool.tsx` |
| Historical opponent forecast | FEAT-001: pre-match defense factors, player history adjustment, and a parallel Squad comparison | `src/machete/historical-opponent-strength.ts`, `src/machete/shared_read_model.ts`, `src/components/machete/PlayerPool.tsx` |
| Source scope and freshness | FEAT-001: shared active contest registry and receipt-based home/source health | `src/server/fantasy-source-registry.ts`, `src/server/home-freshness.ts` |
| Runtime diagnostics and credentials | INFRA-006: shared process database pool and bounded SQL observability, protected migration/operator roles, CI image delivery | `src/lib/db.ts`, `src/server/runtime-diagnostics.ts`, `scripts/configure-production-database-roles.py`, `scripts/runtime-database-roles.sql`, `.github/workflows/deploy-production.yml` |
| Franchise report worker | FEAT-005: one disposable thread for snapshot parsing/validation/aggregation/serialization; bounded async report cache | `src/server/franchises/report-worker.ts`, `scripts/franchise-report-worker.ts` |
| Platform transfer trends | FEAT-008: bounded readers of saved plans vs published round squads; aggregate API and shared football/KHL panel | `src/machete/platform-transfer-trends.ts`, `src/server/platform-transfer-trends.ts`, `src/app/api/machete/platform-transfers/`, `src/components/machete/PlatformTransferTrendsPanel.tsx` |
| Rotation risk | FEAT-004: RR math and bounded normalized history reader | `src/machete/rotation-risk.ts`, `src/server/rotation-risk.ts` |
| Global ranking strategy | FEAT-001/002: pure K/EP-loss math, bounded candidate search, provider context/cache, recommendation audit and UI | `src/machete/global-strategy*.ts`, `src/server/global-strategy*.ts`, `src/app/api/machete/squads/global-strategy`, `src/components/machete/GlobalStrategyPanel.tsx` |
| Shared FotMob core | Normalized match, team, player, shot, and event tables; profile birthdays survive roster/match payloads without birthdays (`FEAT-001#player-identity`) | `src/core_data` |
| Football match reconciliation | Known-ID recovery and source checks under `spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness` | `src/core_data/fixture-recovery.ts`, `src/core_data/ingestion-jobs.ts`, `src/providers/fotmob/client.ts` |
| MiXerr | Shot-map explorer and comparison UI | `src/app/mixerr` |
| Admin | Users, leagues, ingestion controls, franchise squads | `src/app/admin` |
| HTTP API | Auth, imports, ingestion, squads, shot maps, cron | `src/app/api` |
| Auth and shared lib | Sessions, Prisma client, request parsing, helpers | `src/lib` |
| Session authentication | FEAT-009: atomic login, durable bootstrap, trusted returns and bounded expired-session cleanup | `src/lib/auth*.ts`, `src/app/login/`, `src/app/setup/`, `scripts/recover-admin.ts` |
| Personal agent access | FEAT-016: profile keys, effective permissions, audit and shared HTTP/MCP tool dispatch | `src/server/agent-api/`, `src/app/profile/`, `src/app/api/profile/`, `src/app/api/mcp/`, `src/app/api/v1/agent/` |
| Football statistics API | FEAT-016#football-stats: individual protocol metrics, calendar, match, round and player history | `src/core_data/player-detail.ts`, `src/server/football-stats/`, `src/app/api/leagues/`, `src/app/api/matches/`, `src/app/api/players/[snapshotId]/stats/` |
| Personal squad workflows | FEAT-017: owned squad transfer previews, editable workflow versions and repeatable runs | `src/server/agent-workflows/`, `src/machete/`, `prisma/` |
| Ingestion jobs | Backfill, incremental update, worker loop | `scripts/ingestion-runner.ts`, `src/app/api/admin/ingestion` |
| SorareInside starters | INFRA-004: ближайший матч, UUID-маппинг, последний сыгранный XI, вероятность старта, обновление в :05 и время последнего успешного обновления | `src/providers/sorareinside/`, `src/machete/sorareinside-sync.ts`, `src/machete/sorareinside-last-played.ts`, `src/machete/sorareinside-start-chances.ts`, `src/machete/starting-xi-freshness.ts`, `src/components/machete/ClubStartIndicator.tsx`, `src/server/sorareinside-scheduler.ts`, `scripts/sync-sorareinside.ts` |
| Sports trends | FEAT-006: лента/статьи Sports, до 15 игроков, ownership и дельта | `src/providers/sports-ru-trends/`, `src/server/sports-trends/`, `src/machete/sports-trends.ts` |
| Telegram linking | FEAT-007: link session, код 15 секунд, webhook, подписки | `src/server/telegram/`, `src/app/api/profile/telegram/`, `src/app/api/telegram/webhook/` |
| Deadline reports | INFRA-005: кампании 08:00/08:10/09:00, классификация, рендер, outbox | `src/server/deadline-reports/`, `scripts/deadline-reports.ts` |
| Browser extension | Sports.ru squad transfer | `extensions/sports-squad-transfer` |
| Schema | Canonical datamodel and migrations | `prisma` |

## Namespaces

- UI routes live under `src/app/<mode>` and `src/app/admin`.
- Domain logic stays out of route files: Machete in `src/machete` and shared provider tables in `src/core_data`.
- Cron routes under `src/app/api/cron` are protected by `CRON_SECRET`.

## Checks

`npm run check` runs version verification, tests, lint, typecheck, and production build in sequence because Next type generation and `.next` writes must not race.

## KHL

`src/server/job-diagnostics.ts` owns the async job context and process interval measurements for schedulers and isolated jobs.

`src/server/khl/official-request.ts` enforces a persistent host pause for current and archived game protocols, club injuries and official profiles. See `spec://modules/khl/INFRA-001-khl-data-ingestion#operations`.
`src/core_data/reviewed-ucl-clubs.ts` checks the ordered identities of two reviewed UCL clubs for `scripts/reconcile-reviewed-football.ts ucl-clubs`. See `spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness`.
`src/khl/player-pool-wire.ts` handles response-local dictionaries and the initial document for the KHL planner.
`src/khl/player-windows.ts` describes changes between history windows. `src/components/khl/useKhlPlayerWindow.ts` owns the current read, expiry and cancellation.
`src/server/khl/export-process.ts` serializes KHL workbook requests. `scripts/khl-export-child.ts` owns the database connection and ExcelJS rendering for each request.

`src/server/khl/player-history.ts` owns the bounded per-player SQL windows shared by the table and rolling forecast. The display selects played matches and official scores independently. The model pairs scores with the exact eligible match, including DNP in its ten-match participation history. Contracts in `INFRA-002#protocol-aggregates` and `FEAT-013#rolling-beta`.

Isolated `src/khl/`, `src/server/khl/`, `src/components/khl/`, `src/app/machete/khl/`, `src/app/api/machete/khl/` and tables `khl_*`. Adapters: `src/providers/sports-ru-hockey/`, `khl-mobile/`, `khl-xg/`, `fonbet/hockey-*`. Contracts in `specs/modules/khl/` (FEAT-011/012/013, INFRA-001/002/003). Football core_data and scoring remain independent. KHL flags are turned off until production readiness.

Матчевые протоколы КХЛ: одноразовый HTTP `scripts/khl-protocol-http.py` (зависимости `khl-http-requirements.txt`, без браузера), серверный таймер `ops/fantasy-khl-statistics.*` → `src/providers/khl-mobile/protocol*.ts` → `src/server/khl/protocol-import.ts`/`protocol-scheduler.ts` → агрегаты в `read-model.ts`. Базовый семидневный EP: `rolling-forecast.ts`; owning contracts INFRA-001#protocols, INFRA-002#protocol-aggregates, FEAT-013#rolling-beta.

Sports fantasy weeks: `src/khl/fantasy-calendar.ts` resolves agreeing club observations; `src/server/khl/fantasy-calendar.ts` fetches bounded club calendars and atomically corrects assignments in the existing hourly cycle. Ownership: INFRA-001#fantasy-weeks; verified boundaries and readiness gates remain independent.

Идентичность КХЛ: `sports-ru-hockey/identity.ts`, `khl-mobile/identity.ts`, `server/khl/identity-sync.ts` и проверенный операторский `identity-audit.ts`; клубные травмы `khl-mobile/injuries.ts` → `server/khl/injury-sync.ts`. Тот же ограниченный HTTP helper и часовой цикл, ownership INFRA-001#normalization/#runtime.

<a name="release-transport"></a>

## Release transport {#release-transport}

`scripts/clean-production-temp.py` and `ops/systemd/fantasy-temp-clean.{service,timer}` own daily removal of stale staging archives under `spec://common/INFRA-006-continuous-deployment#recovery`. The promoter installs one timer on the production host.

`.github/workflows/check.yml`, `scripts/verify-release-revision.mjs` and `scripts/release-validation.test.mjs` own reusable exact-revision release validation. `scripts/prepare-deploy-ssh.py` and its direct tests prepare private SSH configuration from an independently trusted host key under `spec://common/INFRA-006-continuous-deployment#contracts`.

`scripts/transfer-ci-artifact.py` and its direct tests own current-run artifact provenance, bounded HTTPS/range delivery or operator prestaging, full ZIP/archive digests, restricted extraction and atomic transport files. `.github/workflows/deploy-production.yml` remains the exclusive production promotion entry point under `spec://common/INFRA-006-continuous-deployment#contracts`.

`scripts/normalize-production-env.py` owns private inherited-environment normalization and bounded role overrides under `spec://common/INFRA-006-continuous-deployment#runtime`.

`scripts/prune-production-artifacts.sh` owns release/image/relay retention; `scripts/prune-production-backups.py` owns verification and single full-dump retention under `spec://common/INFRA-006-continuous-deployment#recovery`. Installed scheduled copies include both files and run under the production deployment lock. Host-wide unused build-cache deletion is an explicit operator option.

Continuous rollout ownership: `spec://common/INFRA-006-continuous-deployment#root`, `scripts/deploy-production-docker.sh`, `scripts/production-rollout.sh`, `scripts/production-web-routing.py`, `scripts/check-online-migrations.py`, `scripts/prepare-online-migration-env.py`, `scripts/strip-server-action-key.mjs` and its direct regression test, `src/server/web-scheduler-activation.ts`, its instrumentation boundary and the production relay adapter. Keep the serving web running until a verified candidate on the alternate loopback port receives traffic through a validated graceful Caddy reload. Builds, backups and migration rehearsals run without stopping the serving website. Candidate web schedules activate only after the old web stops.

The immutable GitHub production promoter keeps its SSH channel alive every 15 seconds and terminates an unresponsive channel after four unanswered probes. Authentication, host verification, release ancestry/checksums and automatic rollback remain mandatory. Docker dependency downloads use a 60-second request timeout, three retries, and bounded 1–10 second retry delays; a failed download stops the candidate without replacing production. A disconnected promotion is inspected before retrying so that collectors, canaries and release processes are never duplicated.

<a name="documentation"></a>

## Documentation ownership {#documentation}

Public documentation prose is English. Preserve executable examples, identifiers,
formulas, exact UI labels, provider fixtures, and raw verification evidence when
their original spelling is part of the contract or source data.

The root README introduces the current product. `docs/README.md` indexes product,
development, reference, integrations, guides, operations, testing, research,
design concepts, and an explicit archive. Former `product/`, `prompts/`, and
`implementation-notes/` documents are grouped under `docs/`. Historical MVP
prompts and planning inputs live in `docs/archive/`.

Canonical specification paths stay in `specs/common/` and `specs/modules/`;
relocating other documentation must preserve `spec://` addresses, contract
anchors, code ownership, and relative navigation. The `.agents/` and `.claude/`
workflow copies are intentional matching client entry points.

Keep verification summaries with their work items. Large historical reports and
replay inputs can point to their immutable Git revision. Use the archive index
for retrieval. Release exports omit archived documentation and work evidence.

<a name="changelog"></a>

## Changelog {#changelog}

- 2026-11-06: WI-099 records the release export boundary and historical evidence retrieval.

- 2026-11-06: WI-098 removes the Baltika workspace and its exclusive runtime code.

- 2026-10-23: WI-081 — map bounded full-backup verification and installed artifact maintenance.

- 2026-10-09: WI-060 — own the continuous production rollout, isolated Caddy upstream switch and compatible migration guard.

- 2026-10-04: WI-046 — isolate the hourly full Squad refresh while preserving scheduler serialization and atomic READY publication.

- 2026-09-28: WI-042 — keep long release SSH channels alive and bound Docker package fetch retries after a disconnected KHL status release attempt.

- 2026-09-28: English documentation and topic-based document ownership; local
  artifacts and credentials excluded from Git (WI-039).

- 2026-10-21: WI-079 — serialize memory-heavy worker jobs and restore only missing franchise payloads; retain collection cadence.

## Sports Live

`src/server/sports-live/`, `src/app/machete/live/` and `src/app/api/machete/live/` own the linked-profile collector, shared match scores, stored round cohorts and the database-backed matchday view. The Sports Live scheduler runs on the ingestion worker. Contract in `spec://modules/machete/FEAT-011-sports-live#root`.

### Daily football and KHL processing

See `spec://common/INFRA-006-continuous-deployment#heavy-jobs`. `src/server/machete-daily-sync.ts` coordinates the daily run and `src/server/fantasy-source-registry.ts` owns eligibility and kickoff order. `src/machete/squad-xi-read.ts` reads the active league roster and percentages in one statement. `src/machete/squad-xi.ts` applies the reversible view in the API and the browser. `src/khl/daily-forecast.ts` defines the publication age window. KHL prices, quotes and transfer locks keep their own checks.
