# SorareInside starting XI

Contract: `spec://modules/machete/INFRA-004-sorareinside-starters#root`.

The worker runs at :05 every hour and once on startup. It reads gameweeks and
the full fixture schedule first, chooses the nearest future match per club
across all competitions, then reads only that match's published prediction.
If the nearest forecast is missing or its starter list is incomplete, use the
XI from the latest finished FotMob match across competitions. All eleven must
still be active for the club in the target fantasy pool. A stored forecast for
a future kickoff retains priority.

Only the eleven `starting_players` count. All eleven must map uniquely
into the active roster after any corroborated membership repair.
The same club forecast applies to that club's current fantasy league pools,
including its Champions League pool. National-team contests are excluded.

The player picker shows the roster marker and SorareInside's chance of starting
the club's next match. Percentages for distinct positions are added up to a
maximum of 100%. Bench and DNP players keep their published values, including
zero. A dash means the source has no current percentage for that player.
The worker stores the verified percentages in the team's existing lineup
metadata. Changes to percentages alone are visible on the next page or pool
read without a forecast rebuild.

## Operation

```sh
npm run starters:sync-sorareinside -- --json
npm run starters:sync-sorareinside -- --apply --json
# Immutable production image contains the equivalent bundled CLI:
docker exec fantasy-scout-worker node scripts/sync-sorareinside.cjs --json
```

Dry-run is the default. `--apply` writes persistent maps and team flags. A shared
PostgreSQL advisory lock excludes overlapping CLI/scheduler cycles. Current-XI
snapshot refresh requests are committed with flag changes, and deduplicated by
league/season/team. When the flags already match, a newly used last-played
match records provenance once and skips recalculation. A successful repeat
verification advances only the team's freshness timestamp. The latest valid
time from `probableLineup.appliedAt` and `startingXiVerifiedAt` in team metadata
drives the freshness display. The flag-change time still controls recalculation.

Environment: `SORAREINSIDE_SYNC_ENABLED=true`, `SORAREINSIDE_EMAIL`,
`SORAREINSIDE_PASSWORD`. On this production host deploy reads the three keys
from `/home/deploy/.config/fantasy-scout/sorareinside.env` (directory 0700, file
0600), and adds them to the worker only. This config must be in place before
deployment. Setting enabled=false there takes effect with the next worker
deployment. No credential is committed, returned in reports, or copied to web.

## Identity and incomplete coverage

`ProviderEntityMap` stores provider `SORAREINSIDE`, season `GLOBAL`, entity types
`TEAM` and `PLAYER`, source UUID and canonical FotMob ID. This reuses the existing
unique external-identity key; there are no new player rows or database columns.

First binding uses exact club identity (including reviewed explicit aliases),
then exact normalized player name or full slug inside that club. Birth dates
are checked when available from FotMob or mapped fantasy prices. A unique
birthday plus a meaningful matching name token can resolve abbreviated names;
birthday alone never approves a binding. A stored ID
is authoritative and cannot silently fall back to another same-name player.
An inactive player with verified identity can be restored using a fresh mapped
Sports.ru price for the same club and season in any current competition, or
positive minutes for that club in the player's latest finished match within 30
days. An active membership or newer appearance with another team blocks the
repair. Unknown or ambiguous players are reported for review, preserving the
entire previous XI.

To resolve a reported UUID, verify the player using club and date of birth,
then insert a MATCHED PLAYER map to the verified FotMob ID (matchedBy=MANUAL).
Never bulk approve fuzzy matches or overwrite an existing mapping to work around
a transfer. The target must belong to the active roster for each affected pool.
For a verified disagreement between two birth dates on an existing mapping,
record the exact UUID, player, club and both dates in the reviewed registry.

Status reports list league, season, team, selected kickoff/match/lineup, unresolved
player UUIDs and reasons. The last-played match and result are reported
separately from forecast coverage. SOURCE_ERROR/APPLY_ERROR/MAPPING_CONFLICT
cause the CLI to exit nonzero. Missing coverage is reported as PARTIAL.
Worker logs use existing Docker retention. Schedule/lineup
bodies are per-run memory only; the worker reuses only its bounded cookie jar.

Before initial apply, retain a private snapshot of affected `team_player_seasons`
flags and `league_season_teams` source metadata. Disabling sync stops future
writes; rolling back the image does not undo imported flags or ID mappings.
