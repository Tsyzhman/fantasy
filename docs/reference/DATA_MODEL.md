# Data Model

The canonical schema is `prisma/schema.prisma`. Versioned SQL migrations in
`prisma/migrations` are the deployment source of truth. This document is a
map of the current model groups, not a full Prisma schema copy.

## Auth And Preferences

- `User`: application account with role, password hash, status, sessions, saved
  views, watchlist rows, and fantasy squads.
- `UserSession`: hashed cookie-session token with expiry.
- `AuthRateLimit`: persisted login/setup rate-limit buckets.
- `AuthBootstrapState`: durable completion of one-time administrator setup.
- `UserSavedView`: saved Machete explorer URLs, player table preferences, and Squad presets per user.
- `UserWatchlistPlayer`: watched player keys per user and source.

## Historical Wyscout Records

These tables retain data from the retired Baltika workspace. Machete reads
published player metrics from `PlayerSnapshot`.

- `League`, `Season`, `Team`: league structure for historical imports.
- `SourceFile`: uploaded workbook metadata and storage pointer.
- `TeamImport`: versioned player workbook import for a team and season.
- `Player`: canonical player identity for imported snapshots.
- `PlayerSnapshot`: typed imported player metrics, fantasy scores, model scores,
  starter flags, and publication state.
- `BaltikaTeamStatsImport`: versioned Wyscout Team Stats workbook import.
- `BaltikaFixture`: manual or imported Baltika fixture.
- `BaltikaTeamMatchStat`: imported team-level fixture statistics.

## Shared FotMob Core

These lower-case mapped tables are the normalized source for Machete and MiXerr.

- `CoreLeague`, `CoreTeam`, `CorePlayer`: provider identities for leagues,
  teams, and players.
- `LeagueSeason`: active season metadata per league.
- `LeagueSeasonTeam`: teams participating in a league season.
- `TeamPlayerSeason`: roster membership, position, starter status, nationality,
  age, and shirt data per league/team/player/season.
- `CoreMatch`: normalized match fixture and score row.
- `RawMatchPayload`: temporary or audit storage for fetched provider payloads.
- `MatchTeamStat`: normalized team match stats.
- `MatchPlayerStat`: normalized player match stats.
- `MatchShot`: normalized shot rows with 0-100 pitch coordinates and
  `sourceFingerprint`.
- `MatchEvent`: normalized match events.
- `FantasyRuleset`, `FantasyPoint`, `FantasyPointBreakdown`: normalized fantasy
  scoring outputs for shared match data.
- `IngestionRun`, `IngestionJob`, `IngestionCheckpoint`: operational state for
  initial backfills, incremental updates, retries, and progress display.

`MatchShot.sourceFingerprint` is required and unique with `matchId`. It lets the
importer upsert shots without storing full raw shot payloads in the normalized
table.

## Machete Models

Machete has legacy provider-state tables plus read-model snapshots.

- `MacheteLeague`, `MacheteTeam`, `MachetePlayer`, `MacheteFixture`: legacy
  FotMob shell entities used by Machete pages and sync jobs.
- `MachetePlayerMatchStat`: Machete-specific player fixture stats.
- `MachetePlayerSnapshot`: aggregate current or period-specific player rows with
  projection scores and value scores.
- `MacheteSyncJob`: status and result payloads for Machete sync endpoints.
- `MacheteRawPayload`: retained provider payloads for Machete-specific syncs.
- `ProviderEntityMap`: links provider ids to internal entities where automatic
  matching is not enough.

- `FantasyModel`, `FantasyModelRule`: global scoring models and rules. Machete
  can fall back to a stored Wyscout model.
- `FantasyBacktestRun`: immutable-by-convention model evaluation record with
  model version/hash, season coverage, baseline and model MAE/RMSE, the full
  report, and the beta-gate result.
- `DataQualityAuditRun`: persisted forecast coverage, active-player and match
  coverage, basic-stat completeness, ingestion-promotion latency, model
  version/hash, and the data-quality gate result.

The player explorer reads the shared FotMob core and Machete read models.

## Fantasy Provider Prices And Squads

- `FantasyContest`: provider/league/season contest settings, such as budget,
  squad size, max players per team, official rule source, and sync freshness.
  Sports.ru and FPL contests can coexist over CoreLeague 47.
- `FantasyPlayerPrice`: provider price rows scoped by contest and optional
  mapping to normalized FotMob players and teams.
- `FantasyPlayerPriceSnapshot`: revision and observation metadata for a
  provider price publication.
- `FantasyPlayerPoolSnapshot` and `FantasyPlayerPoolSnapshotPlayer`: published
  `CURRENT_XI` revisions and their player rows for a contest. The publisher
  retains three READY revisions.
- `FantasyPlayerPoolRefreshRequest`: coalesced, team-scoped refresh requests.
  The event token allows a newer lineup change to survive an older job's
  acknowledgment.
- `UserFantasySquad`: a provider/contest-scoped named saved squad variant. A
  user can keep multiple variants for the same contest and select them by id.
- `UserFantasySquadPlayer`: selected squad players with starter, lock, captain,
  vice-captain, slot, and purchase-price fields.
- FPL-specific snapshots, gameweek/transfer state, chip definitions/usages,
  and official provider score rows retain the same contest scope. FPL official
  rows are intentionally separate from shared `FantasyPoint` rows.

Database constraints enforce a unique variant name per user/contest and one
player per squad. Application validation enforces provider-specific budget,
roster shape, team limits, and captain/vice-captain roles before persistence.

## Hockey, Franchises and Notifications

- `KhlCompetition`, `KhlSeason`, `KhlContest` and the `Khl*` match, player,
  roster, forecast and squad models hold the isolated hockey module.
  [KHL storage](../../specs/modules/khl/INFRA-002-khl-storage-and-api.md)
- `FranchiseH2hSquad`, `FranchiseH2hRound`, `FranchiseH2hState`, and
  `FranchiseAnalyticsSnapshot` hold participant histories, source state, and
  published franchise analytics.
  [Franchises](../../specs/modules/franchises/FEAT-005-franchise-analytics.md)
- `TelegramLink`, `TelegramLinkSession`, `TelegramLinkChallenge`, and
  `TelegramSubscription` track account linking, short-lived challenges,
  and per-contest consent. `TelegramInbox` tracks received updates, and
  `TelegramRateLimit` persists linking rate limits.
- `DeadlineCampaign`, `DeadlineStageJob`, `DeadlineDataSnapshot`, and
  `DeadlineUserReport` track the provider-round campaign from preparation to a
  versioned report. `TelegramOutbox` stores the delivery state and attempt
  count for each report part.
  [Deadline pipeline](../../specs/modules/telegram/INFRA-005-deadline-pipeline.md)

## Historical Arena records

Release 0.4.10 removed the six `betting_*` tables and their contents after the Arena web and worker code was retired in 0.4.9. [Retired Arena contract](../../specs/modules/betting/FEAT-001-virtual-league.md)

## Moderated Beta Measurement

- `BetaTestRun`: one opt-in moderated journey tied internally to a user for
  distinct-participant counting. Stores device class, synthetic exclusion,
  server-recorded submission time, moderator judgments and timestamps; it does
  not copy account email or name. A valid review requires `submittedAt`.
- `BetaTestObservation`: bounded allowlisted milestone, pathname page-view, Web
  Vital, or coarse client-error observation. The unique run/kind/name/route key
  makes client retries idempotent.

Synthetic runs, invalid runs and unreviewed runs never satisfy the user gate.
The aggregate report uses only the first moderator-approved valid run per
distinct user and omits internal user IDs.

## Shot-Map Support

- `ShotmapPreset`: saved shot-map configuration.
- `ShotmapComparisonsCache`: cached comparison results and source-match ids.

MiXerr and player/team shot-map views read from `MatchShot`, `MatchTeamStat`,
`MatchPlayerStat`, and `CoreMatch`.

## Migration Notes

Fresh databases are created with:

```bash
npm run prisma:migrate:deploy
```

Existing production databases from before Prisma migrations must be backed up,
baselined with `000001_init`, and then upgraded with deploy migrations. The
`000002_runtime_schema_cleanup` migration moved historical runtime schema
mutation and data repair into versioned SQL. `000003_multiple_fantasy_squads`
preserves existing squads while replacing the single-squad unique key with a
named-variant key.
`000004_fantasy_backtest_runs` adds the persisted registry for reproducible
historical model evaluations.
`000005_data_quality_audit_runs` adds persisted forecast/data coverage and
promotion-latency audits.
`000006_beta_test_telemetry` adds opt-in moderated beta runs and bounded
observations; it does not enable collection for ordinary navigation. On
2026-07-15 it was restore-tested against a production backup; `migrate deploy`
was run twice on the disposable database and the second run reported no pending
migrations, then it was applied once to production.
`000007_match_promotion_timestamps` adds the atomic raw-received/normalized
timing pair and its ordering constraint without backfilling historical values.
It was applied on 2026-07-16 after a verified production backup, followed by a
real 380-match refresh.
`000008_beta_test_moderated_environment` adds nullable structured moderator
environment evidence and a database allowlist CHECK. It was applied on
2026-07-16 after a custom-format backup verified with `pg_restore --list`.
`000009_beta_test_submission` is an expand-only migration that adds nullable,
server-recorded `submittedAt`. It deliberately performs no historical backfill
and adds no constraint: a moderator review is not evidence that the participant
submitted the run. Legacy reviewed rows therefore remain `submittedAt = null`,
block the gate when marked valid, and are excluded from valid/primary participant
counts. It was applied to production on 2026-07-17 from the exact beta39 setup
image, after a custom-format backup verified with `pg_restore --list`;
production then reported 9 applied migrations, zero failed migrations, and
unchanged application row counts.
`000010_beta_test_submission_contract` adds a bounded-lock `CHECK ... NOT VALID`
contract: new or updated real runs cannot be marked valid without `submittedAt`.
It performs no backfill and deliberately does not validate historical rows, so
no submission provenance is fabricated. Historical violations remain an explicit
gate blocker until resolved from real evidence.
