# Machete FotMob Import

Machete supports three FotMob provider modes:

```env
MACHETE_FOTMOB_PROVIDER_MODE="mock"
MACHETE_FOTMOB_PROVIDER_MODE="unofficial"
MACHETE_FOTMOB_PROVIDER_MODE="real"
```

`mock` is the default and uses local seed data.

`unofficial` calls FotMob public endpoints directly. Two transport layers:

* **Unsigned `/api/data/*`** for league / team / fixtures / single-match
  summaries. Plain GET, no headers, edge-cached at CloudFront.
* **Unsigned `/_next/data/{buildId}/match/{matchId}/playbyplay.json`** for
  the full match payload (matchFacts, playerStats, shotmap, lineup, stats,
  …). This is the same content shape that the signed `/api/data/matchDetails`
  endpoint returns, but indexed by matchId in the URL path and not gated by
  Cloudflare Turnstile. The Next.js buildId is parsed out of the homepage
  HTML once per session and refreshed automatically on 404.

Transport does not imply access. Check the provider's [terms](https://www.fotmob.com/tos.txt)
and permission for the intended use. On 17 December 2026 the league, team
and player routes returned HTTP 403 with `TURNSTILE_SILENT`. Treat that as
an access denial. Stop retries on this resource for the current client.
Do not copy browser sessions. A failed archive batch reports deferred
players separately and preserves prior successful timestamps.

## Recovery when the calendar is unavailable

The incremental worker rechecks exact registered match IDs for each
canonical league and season. It covers past unfinished games, postponed
matches, kickoffs within 48 hours, conflicting dates and timed kickoffs in
matched Sports.ru and FPL fixtures observed within 72 hours, Sports.ru protocols, unfinished raw
protocols and recent finals without player normalization. One verified
match page supplies the header and available detail. Midnight in a linked
calendar triggers a recheck only when the UTC date differs. A fixture-only result
can include events without player statistics. Do not infer a starting roster
from an appearance or zero shots from absent coverage.

Read `ingestion_jobs.metadata.completed_scopes[].known_fixture_recovery`.
Compare `expected` with `verified`, `failed`, `unresolved` and the saved IDs.
`protocol_counts` records source array sizes. A provisional kickoff can change.
`promoted_sports` identifies full replacements. For a closed Sports.ru match,
require a final FotMob result with the same ID, league, season, oriented teams,
score and UTC date. Store the actual kickoff even when the start was delayed.
Upcoming schedules and deadlines retain timestamp precision. Discovery evidence stays
separate. Missing new fixtures and season squads require restored provider
access. Match recovery never makes the calendar freshness gate pass.

Live and final shot coordinates may differ. The final transaction retires an
old fingerprint only for the same unique FotMob event in the same match.
Absent, duplicated or incomplete identifiers cannot authorize removal.

`real` is reserved for a licensed provider adapter.

## How the playbyplay endpoint dodges the slug-collision trap

The intuitive next-data path `/match/{id}.json` → 308 redirect to
`/matches/{slug}` → fetch `/matches/{slug}.json` does NOT work. FotMob's
slugs are per team-pair, not per match, so for any home/away pair (e.g.
Liverpool vs Bournemouth round 1 vs round 23) FotMob serves the canonical
match's data for both. Validators in this codebase catch the mismatch and
treat the payload as unavailable.

`/match/{matchId}/playbyplay.json` is a separate Next.js page whose getter
takes matchId as the URL parameter directly. It returns the exact match we
ask for, with the full content tree intact. Verified against finished PL
matches across the 2024/25 and 2025/26 seasons: 100% success rate, all
matchIds returned exactly as requested.

## Smoke test

```bash
docker compose --profile setup run --rm db-setup npm run fotmob:smoke -- 47
docker compose --profile setup run --rm db-setup npm run fotmob:smoke -- 47 2025/2026 10
```

A successful run reports `matchDetails sample: N/M matches returned detailed
payloads` with `hasPlayerStats: true` / `hasShotmap: true` for the sample.

## Run the actual backfill

```bash
docker compose --profile setup run --rm db-setup npm run ingestion:queue-initial-backfill -- current_league_47
# Full multi-league backfill (long-running)
docker compose --profile setup run --rm db-setup npm run ingestion:queue-initial-backfill
docker compose --profile setup run --rm db-setup npm run ingestion:status
```

Use incremental reconciliation for gaps. Keep existing matches, player
history, fantasy points and fallback evidence. Never reset the database
as part of recovery.

## When FotMob's deploy or schema rotates

The playbyplay path is keyed on the Next.js `buildId`. Every FotMob deploy
mints a new buildId. On a data 404, the client refreshes the homepage once.
If the CDN still returns the same build, the client reads the corresponding
public match page once. It accepts embedded page data only for a different
build with the correct route, query, fixture ID and detailed content. The
new build stays in memory for subsequent matches. A missing page remains
an error. A 401, 403 or 429 never triggers this recovery.
If smoke suddenly fails on every match with
`buildId-related` errors, check the homepage:

```bash
curl -s https://www.fotmob.com/ | grep -oE '"buildId":"[^"]+"'
```

If the provider withdraws the match route, retain the previous data and
record the unresolved IDs until authorized access is available.

## Skipping broken fixtures

Incremental runs retain failed IDs and continue to the next match.
The `current_league_47` quick backfill intentionally uses
`require_detailed_payloads: false` because a pre-season fixture has no detailed
match payload yet. Add genuinely broken finished fixture id(s)
to `MACHETE_FOTMOB_SKIP_FIXTURE_IDS` in the host `.env`:

```env
MACHETE_FOTMOB_SKIP_FIXTURE_IDS="4813374,4813380"
```

```bash
docker compose --profile setup run --rm db-setup npm run ingestion:queue-initial-backfill -- current_league_47
```

Incremental ingestion retains upcoming fixtures. Scheduled fixtures are stored
fixture-only and do not trigger unavailable `matchDetails` requests; live and
finished fixtures still use the detailed normalization path. Operators can run
one exact league without queueing all configured competitions:

```bash
npm run ingestion:incremental-update -- 47
```

The resulting job remains an `incremental_update`, records
`target_league_ids` in metadata, and therefore supplies auditable current-scope
freshness without pretending that other leagues were refreshed.

## Custom database credentials

```env
DATABASE_URL_INTERNAL="postgresql://fantasy_app:fantasy_app_password@postgres:5432/fantasy_scout"
```

## Endpoint Mapping

```text
Unsigned (no cookie, no x-mas):
  GET /api/data/leagues?id={leagueId}&ccode3={CCODE3}                (metadata/season discovery)
  GET /api/data/leagues?id={leagueId}&season={YYYY/YYYY}&ccode3={CCODE3}
  GET /api/data/teams?id={teamId}&ccode3={CCODE3}
  GET /api/data/fixtures?id={leagueId}&season={YYYY/YYYY}           (fixtures fallback)
  GET /api/data/match?id={matchId}                                  (summary)
  GET /_next/data/{buildId}/match/{matchId}/playbyplay.json         (full content)

Signed + Turnstile cookie required (only used by getPlayer today):
  GET /api/data/playerData?id={playerId}
```

Run metadata sync before teams and fixtures. Metadata discovery intentionally
omits a stored season so summer rollover can select FotMob's current season;
passing the old season here would keep the league pinned to stale metadata.
Fixture sync then requests the discovered season and prefers
`leagues.fixtures.allMatches`, because it contains round numbers. The separate
`/api/data/fixtures` response remains a fallback when the league response has no
usable fixture array.

## Seeded League IDs

| League | FotMob ID |
| --- | ---: |
| Championship | `48` |
| Premier League | `47` |
| Bundesliga | `54` |
| Ligue 1 | `53` |
| Serie A | `55` |
| Primeira Liga / Liga Portugal | `61` |
| Eredivisie | `57` |
| Turkish Super Lig | `71` |
| Russian Premier League | `63` |
| World Cup 2026 | `77` |

Machete normalizes provider responses directly into:

```text
MacheteLeague
MacheteTeam
MachetePlayer
MacheteFixture
MachetePlayerMatchStat
MachetePlayerSnapshot
```

Legacy `MacheteRawPayload` rows are not written by default. Set
`MACHETE_STORE_RAW_PAYLOADS=true` only for short-lived debugging, then run
`npm run payloads:prune-machete -- --yes`.

## Local Team Logos

Machete team sync prefers local repository logos from `public/team-logos` over FotMob CDN URLs. Matching uses the seeded `fotMobLeagueId`, team name, short name, and aliases from `src/lib/leagues/seed-data.ts`.
