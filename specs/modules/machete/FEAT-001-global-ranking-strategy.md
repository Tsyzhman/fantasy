---
status: active
---

<a name="root"></a>

# FEAT-001: Automatic global ranking strategy {#root}

<a name="plain-language"></a>

## Plain language {#plain-language}

The squad planner gains a global-ranking mode, labeled `По глобальному рейтингу` in the UI. Rank, points, the gap to the leader, and field size are retrieved from Sports.ru or FPL. Squad selection departs from the popular template only within the permitted EP loss.

The full text dated 2026-09-06 is preserved below and in `docs/archive/planning/GLOBAL_STRATEGY_SPEC.md`. The user authorized this contract; implementation readiness and verification evidence are tracked separately in WI-001.

<a name="goal"></a>

## 1. Goal {#goal}

Give the user with the linked command a reproducible global K factor and valid squad with explicit EP comparison. If there are problems with the source, the usual selection remains available.

<a name="governing-specs"></a>

## 2. Governing specifications {#governing-specs}

- Related: `spec://modules/machete/FEAT-002-global-strategy-formula#root`

<a name="scope"></a>

## 3. Scope {#scope}

<a name="scope.in"></a>

### 3.1. In scope {#scope.in}

Two providers, automatic global context, pure K and strategyScore functions, application in squad selection, starting lineup, captain and transfers, EP loss budget, explanation and saving of settings.

<a name="scope.out"></a>

### 3.2. Out of scope {#scope.out}

Simulation of opponents, probability of victory, mini-leagues, new EP engine, automatic sending of transfers, full-fledged effective ownership model.

<a name="actors"></a>

## 4. Participants and triggers {#actors}

Fantasy-user with a linked Sports.ru profile or FPL entry. The admin does not set rank manually. The client cannot be sent someone else’s rank or entry as a personal setting.

<a name="scenarios"></a>

## 5. Scenarios {#scenarios}

The user enables the mode instead of balanced/reliable/upside. The UI shows the location, field size, backlog, remaining rounds, K, base and suggested predictions and reason. When K=0 - “Neutral strategy”. If the data is unsuitable, use the usual selection.

<a name="data"></a>

## 6. Data and state {#data}

For a saved Sports.ru squad bound to the linked profile’s provider squad, the complete publication for the latest started provider tour becomes the next transfer baseline exactly once. Keep explicit future-round edits and the contest quota. A missing, duplicate, previous-tour or partial roster cannot reset the baseline. Begin checking at kickoff, retry during the first day and continue at a reduced cadence while this is the current tour. Browser drafts restore edits against the published baseline using provider round IDs.

Sports price synchronization, provider snapshots and data-quality audits share the active source registry. Active scope follows the current season and explicit tournament calendar, not metadata updatedAt or stale environment scope lists. Retained finished tournaments remain visible as archives with integrity/count diagnostics and no ongoing freshness SLA. Only existing explicitly reviewed identity exclusions affect the eligible price-mapping denominator; unresolved players remain failures under unchanged thresholds. The home page uses active/user-selected leagues and separate successful price, statistics, lineup refresh and forecast calculation timestamps. For lineups use the latest active club receipt from `spec://modules/machete/INFRA-004-sorareinside-starters#freshness`. Missing or stale facts remain visible.

Context: N, rank, team and leader points, T/R, ER for no more than 6 completed rounds, ownership of the same provider/tournament/season. GlobalContestStrategyState, UserGlobalStrategyState and GlobalStrategyRecommendation models. The setting is GLOBAL_AUTO in existing JSON filters.

<a name="contracts"></a>

## 7. Contracts {#contracts}

Progressive Sports.ru reads pin the publication ID and a revision of the ordered roster. If the roster no longer matches the complete set of published players, use the calculated path. Reject a stale pinned order with HTTP 409. The Squad client uses adaptive pages capped at 240 and an optional column encoding with a row shape per set of fields. Preserve missing fields, explicit nulls and unsaved choices across retries. Default JSON clients keep the existing shape. `scripts/check-squad-replay.sql` compares the latest two READY snapshots for one league without modifying or publishing data.

Scheduled calculations follow `spec://common/INFRA-006-continuous-deployment#heavy-jobs`. The 07:00 Moscow run prepares a daily Sports.ru snapshot, including the complete requested horizon. Starting XI updates have a separate revision, checked by visible tabs. Pending legacy refresh markers are coalesced by club and acknowledged only after successful daily publication. Read current prices and saved transfer state for saves. Use the complete planner when a required player or position cannot be verified. Price health uses a daily 26-hour budget with a separate operator override. A match starting after the last daily calendar observation is due for verification on the next import. Keep blocking closed fixtures without enough players and overdue games already started by the observation. Report leagues on a break separately in data-quality health.

The desktop pool remains virtualized and touch pool remains paginated at 18 players. Column selection and its existing persisted preferences are also available on touch screens; expanded mobile analytics use the selected metrics, including FFO and rotation risk, with touch/keyboard explanations. Confidence percentages have a visible data-quality label. Resize separators are focusable and support arrows, Shift acceleration, Home/End bounds and Enter reset, with current/min/max ARIA values; pointer resize and double-click reset remain. Pool rendering, forecast explanations, projection arithmetic and team-strength inputs have separate responsibility modules while preserving planner public exports and recommendations.

Touch users can choose a supported player column/metric and reverse ascending/descending order through visible controls before the mobile player list. The active column and direction remain explicit. Supported fixed columns and selected sortable analytical columns use the same sort state and arithmetic as desktop; fixtures/actions are not presented as numeric sort options. Sorting applies to the complete filtered pool before pagination, retains null-last and stable ties, returns pagination to its first group, and preserves the squad, active filters and selected column preferences.

Production full Squad pool refreshes run in a terminating child process so native database working memory is released after each cycle. The scheduler keeps full and incremental work serialized until that child exits; parent shutdown terminates its child. Refresh hours, bootstrap-only-missing behavior, atomic READY publication, retained revisions, complete player data and request-time loading remain unchanged. Development without the production bundle keeps the same in-process implementation.

Pure functions in `src/machete/global-strategy.ts` and `src/machete/global-strategy-config.ts`. Loading the context into server/global-strategy-context.ts. `GET /api/machete/squads/global-strategy`. Integration into `src/machete/squad_logic.ts`, worker and `FantasySquadPlanner.tsx`.

`PATCH` of this route binds only the team of the associated profile in the selected season. `POST` maintains a compact recommendation audit: the server checks its own context and budget, and the sent forecast marks `CLIENT_EP_REPORTED`; This is not server-side verification of the forecast. The start and captain are selected separately for each round, the bench gives 0 EP until the auto-replacement model appears. Old pool snapshots are read by the regular UI and are sequentially rebuilt by workers in the absence of `providerIdentityVersion: 1`; incomplete mapping disables GLOBAL_AUTO until rebuilding.

<a name="starter-event-minutes"></a>

### Recent starts and minutes in the next predicted XI {#starter-event-minutes}

For every football league and player, weight the last 5, 10 and 15 club matches by 45%, 35% and 20% respectively. Each window ends at the newest completed match. Use the same weights separately for the historical starting share and default FO and Alt minutes per match. Use the available records within short windows, include zero minutes, skip unknown start flags and normalize over windows with evidence. Keep the historical starting share separate from appearance probability and the published provider percentage. Longer history remains available for scoring rates, archive fallback and custom formulas.

Apply the current complete predicted XI to the nearest future fixture only. Require an exact kickoff for dated forecasts. Ignore lineups from played matches. A starting outfield player receives at least 60 projected minutes, a starting keeper 90, including in event exposure and participation scoring. Preserve higher estimates and keep evidence for rate reliability separate from guaranteed minutes. Keep other fixtures, external forecasts, saved squads and user formula definitions intact.

Compute the whole eligible roster in the morning. On a Sports.ru read, overlay the latest flags and probabilities, restoring the original minutes when the start expires or changes. For a complete eleven, mask the nearest Alt slot outside the XI together with its adjusted value and restore both on changes. Use the roster and fixture revision for calculated caches. After the scheduled lineup sync, publish only changed teams from a compatible snapshot under the shared job lock. Percentage-only changes do not require new projections.

Squad pool metadata records the component projection version. Earlier READY pools remain readable until sequential refresh publishes a full revision with the current version. Incremental team refreshes copy player rows only from a revision using that version.

Resolve the current Sports.ru price roster independently of saved squads. A reviewed exclusion takes precedence over a stale foreign key. Use the same ID membership for missing-only checks and incremental refresh eligibility. A full publication retains the prior READY revision on unresolved membership or duplicate IDs. Newly confirmed players may contribute verified price cards with null forecasts until the next calculation. Preserve their saved slots when opening an older snapshot. Calculated fallbacks are scoped to the roster, and changing the price sync or schedule restarts progressive pagination.

After a calculated Sports.ru DETAILS fallback, projection links drop the rejected snapshot ID. Only a user eligible for standard snapshots receives `snapshotEligible`. If membership differs, `skippedSnapshotId` identifies the rejected immutable revision. The visible tab can resume on a different READY ID after completing the load. A continuation marked `snapshotMode=calculated` restarts at page zero with HTTP 409 if an eligible READY snapshot appears mid-load. Personalized formula and history reads keep their calculated results.

A complete background refresh replaces the catalog in the order of the new pool. It preserves personal placeholders and draft selections. An unavailable selection remains removable without returning the player to the active catalog. An incomplete or rejected refresh cannot replace a displayed pool or its linked projection details.

For progressive reads, `columns-v2` optionally shares field names of nested metrics and immutable fixture and factor arrays within one page. Decode to the identical ordered player objects. The default list and `columns-v1` formats stay compatible. Reject unknown dictionary references before updating the player pool.

<a name="league-translation"></a>

### Attacking history across divisions {#league-translation}

An explicitly paired feeder division contributes historical goals, assists, xG and xA at its calibrated attack factor when forecasting the higher division. Championship to Premier League uses 0.74, Eerste Divisie to Eredivisie 0.70, and LaLiga2 to LaLiga 0.70. Other recognized feeder pairs use the shared 0.78 prior. Same-division and unrelated histories use factor 1. The static pair table is shared by the archive reader, team-strength lookup and internal horizon forecast, and is bounded by the supported divisions.

In the latest available earlier archive season, use destination-league appearances before feeder appearances, preferring the player's current club within each competition. FO and Alt translate the archived attacking prior once before blending it with current evidence. The internal 3/5-round forecast translates detailed lower-division attack inputs before calculating shares or rate fallbacks. The factor applies to attacking event rates. Minutes, provider observations, team totals and the scoring rules keep their independent calculations. Component pools refresh under the projection version. Internal horizon forecasts use the existing recalculation and upsert keys.

<a name="historical-opponent-forecast"></a>

### Historical opponent forecast {#historical-opponent-forecast}

Sports.ru Squad offers two sortable comparisons for the selected round, `FO Opp.` / `ФО соп.` and `Alt Opp.` / `Альт соп.`, with optional horizon columns. Each starts with its corresponding FO or Alt fixture projection, uses that model's fixture, minutes, team totals and scoring formula, and adjusts the player's goals and assists. Alt Opp. follows the user's active Alt configuration. Both comparisons are available for column filters, sorting and export. The default layout shows both next-round comparisons. Earlier saved layouts showing FO Opp. receive Alt Opp. once and can then hide it. FO and Alt remain the inputs to existing selection and transfer workflows.

For each earlier match use the opposing club's xG allowed at its venue, relative to the average of the same competition and venue. Use finished matches whose kickoff was more than three hours earlier, a 180-day half-life, and a league prior of six matches. The minimum is three earlier opponent observations and 16 league observations at that venue. Observed score is the fallback for a missing team xG cell. The inverse allowance ratio is bounded to 0.80–1.25 and applied at half strength. Player goal and assist factors are the adjusted event totals divided by the original totals over the last ten club observations within the forecast history window. Use observed goals or assists for missing xG or xA and factor 1 for missing opponent ratings. Three rated appearances and 180 rated minutes are required. A zero event total has factor 1.

Multiply each model's player goal and assist predictions once by the respective factors, bounded by that model's club forecast totals for each event. Recalculate the corresponding score formula and sum fixtures in each round. A scheduled blank is zero with valid history. Missing history or fixture projections render as unavailable. A pool refresh reads team results once per competition set in a bounded window, retains the shared factor index only for the calculation, and saves compact factors and both sets of round totals in the existing snapshots.

<a name="projection-precision"></a>

### Precision of player projections {#projection-precision}

Sports.ru Squad FO, Alt and their historical opponent comparisons store numeric round scores rounded to hundredths after summing full-precision fixtures. The player horizon adds the stored round values to hundredths. Desktop player-pool cells and their touch equivalents show exactly two fractional digits for numeric forecasts, including trailing zeroes. Unavailable comparisons retain the unavailable glyph. Sorting and filters use the numeric values, and the existing exports retain numeric forecast precision. The component snapshot version tracks these changes and uses the existing sequential upgrade path for READY revisions.

<a name="calendar-forecast-horizon"></a>

### Forecast horizon within the displayed calendar {#calendar-forecast-horizon}

A selected horizon is a maximum. Sum the displayed, scheduled provider rounds
from the selected starting round, up to that maximum. Use the resulting number
of rounds in the column labels, detail views, sorting, filters and Excel. Keep
the requested maximum in saved settings and squads so a newly published round
can extend the forecast automatically. With no available rounds the forecast
has no value.

A scheduled round with no fixture for the player's team contributes zero. A
missing projection for a scheduled fixture leaves that player's formula total
unavailable. The internal Foontasy-style column uses stored forecasts matched
by canonical match ID to the same calendar. Each fixture in a double is
counted once in its round. External Foontasy continues to follow the current
round contract.

### Verified inputs for football Squad {#forecast-input-readiness}

Players search matches the displayed Sports.ru identity or its FotMob fallback and the club labels. Uncombined rows can be filtered before reading match history. Keep calendar coverage league-wide. When a search matches up to three clubs, reuse a fresh complete pool if available or calculate the entire effective membership of those clubs for team allocations. Scope both feature and personal formula cache entries by club IDs. A search result must never replace a complete league pool.

Football odds refresh applies the matched provider events as one atomic statement.
Use the match and provider key in stable lock order. Preserve existing primary keys,
source timestamps and explicit missing prices. Never overwrite a newer observation
with an older feed. Storage counts include only the rows accepted by the database.

Club history first selects official match slots, including matches with missing protocols.
For a missing player row, count a zero-minute absence only if that match has eleven distinct
starters with individual statistics for the same team. A partial team report or the opponent's
statistics cannot establish an absence. Always retain a recorded player observation. Gaps
stay visible in calendar coverage and must not extend the requested window or introduce
extra previous-club matches. The rule applies to current and previous clubs, including
domestic cup and cross-competition history. Check the original team reports independently
of player filters and reuse coverage only within a single planner read.

При постановке задания календарь не запрашивается. В пределах одного запуска проверка сезонов, составов и календаря разделяет паузу в пять минут после HTTP 403 для трёх разных лиг на /data/leagues. Перепроверка известных матчей не считается подтверждением календаря. Для даты последнего полного сбора требуется завершённая общая задача с проверкой каждой включённой лиги по фактически прочитанным матчам, включая старые задания с повторяющимися сезонами.

When discovery fails, an incremental run may separately reconcile existing
FotMob identities in the exact league and season. Verify the match, parent
competition, oriented teams, kickoff and status before writing. A standalone
stage with its own parent ID may match via the existing canonical league rules
when the provider's country, name and stage identity agree. A match page
does not attest to the league calendar or current squad. Keep discovery errors
and known-ID outcomes separate, including missing protocols and postponements.
When a match page or verified fixture establishes both clubs, reject a third
team or opponent in the statistics before any write. Preserve the existing
placeholder behavior for legacy flat imports without a match header.
Zero and negative player or team identifiers in match statistics, events and
shots are unassigned. Keep each shot's original fingerprint for replay.
A missing team ID in player statistics may be resolved from a verified final
team sheet for the same positive player ID listed once. A positive conflicting
club ID remains an error.
When a verified final contains a standard or simple lineup without individual statistics,
record both verified team sheets separately in recovery evidence. Keep unknown
player IDs null. Do not infer minutes, ratings, current memberships or complete
statistics from a starter or substitute listing. A match data 404 with a stale
homepage can use the same rendered page only after verifying its new build,
route, requested ID and detailed content. Access denials never trigger this path.
Only a verified final protocol with both teams and playing lineups may replace
Sports.ru statistics atomically. For two final results require the same match ID,
league, season, oriented teams, score and UTC calendar date. A delayed kickoff
on that date keeps the FotMob timestamp. A linked date-only observation
can trigger verification of a changed day. Only the verified FotMob header
supplies the new date, time and provisional flag. Upcoming fixtures and
deadlines retain their exact times where known. Never mix residual box scores
from two sources. Before retiring a live protocol, replace a corrected shot
only when the same unique provider event is present in both maps for the
same match. Preserve unpaired observations and reject ambiguous matches.
For upcoming Sports.ru and FPL reports, separately count missing oriented pairs,
ambiguous/unlinked reports, date changes, time-only changes and stale batches.
A midnight report confirms only a day. Require the current contest batch and a
fetch within 72 hours. Counts are by provider and competition. Never infer a
canonical match or confirm completeness from these observations. Show the
comparison in admin ingestion and log aggregate counts on daily runs.
Access challenges stop retries for the affected resource. Preserve archive
success timestamps and existing rosters on provider failure.

For a tournament labelled YYYY/YYYY, check every fixture date against the
requested edition, even on a short list without explicit season fields.
Allow June qualifying rounds through delayed summer finals in the following
year. Reject dates before June of the first year or from September of the
following year onward. Preserve single-year national tournament rules.

The 2025/26 correction is an explicit operation outside deployment. Require
the seven exact ID sets and their original team registrations. Change only
the season and modification timestamp. Check all other match fields, reject
concurrent edits or newly linked provider results, and support a repeat and
a reverse operation. Keep every statistic, player association and historical
audit. Do not copy a previous season's coverage into a new season.

After prioritizing current fixtures, retry at most ten historical final
protocols per incremental job across detailed leagues with a READY pool.
Require seven days since both the last change and a recorded attempt, a
missing raw payload and no player rows. Keep missing statistics unknown.
Require the exact kickoff and score and a complete replacement on both
sides before filling a gap. Do not overwrite a concurrent publication.

When a current league listing fails, the default FotMob client may read the
published calendar subscription once per competition in that job. Bound the
decoded feed to 1 MiB and 700 unique events. Pause further subscription
reads after access refusal or three consecutive failures. Support disabling
this source with `MACHETE_FOTMOB_CALENDAR_SYNC_ENABLED=false`. Respect
the existing scope, skip list and date span. The UID and both official match
links must identify the same game. Treat the season's ending year as a cup
label only with an existing match from the same competition and season.
Never switch active seasons from calendar evidence. A partial subscription
cannot certify full league coverage or remove missing fixtures.

Feed new IDs and kickoff disagreements into the existing per-match verification
queue, with at most 800 extra checks per run. Only publish a new UID from a
matching header with confirmed competition, ordered registered clubs and
kickoff. A delayed final may be confirmed on the same UTC day. Reject
conflicting teams, duplicate pairings on the day, a final before kickoff, or
an unconfirmed new fixture. Reserve a new final ID and store its verified
protocol in a single transaction. An intervening insert must win. Report
feed totals, deferred seasons and the actual numbers added and updated
separately from primary listing success, roster status and player coverage.

After the scheduled football pipeline, independently observe public Sports.ru
calendars for enabled current seasons. Use the fixed tournament page and at
most one linked month for a classic table. Limit each decoded page to 5 MiB,
space requests by at least two seconds and stop on access refusal, three
consecutive errors or a 210-second deadline. Allow disabling with
`SPORTS_RU_PUBLIC_CALENDAR_ENABLED=false`. The process never blocks a
forecast publication. Keep the last successful compact observations per
league and season in a separate checkpoint. No raw HTML. Report incomplete,
empty, failed, stale and wrong-season reads without advancing last success.
Expose additions, changes, postponements and unlinked observations on the
admin ingestion page. Require a unique ordered pair and a current verified
fantasy mapping to compare a classic row. For modern cards also require the
same Sports.ru fixture ID. Retain date-only precision. Public observations
cannot create canonical matches, change kickoff times, validate full coverage
or serve as proof of a player's participation.

For players without any detailed match records, the morning cycle can collect up to ten distinct dated FotMob observations per player, checking at most 48 profiles sequentially in one 120-second window. Leagues with fixtures in the next 14 days have priority and recheck after seven days. When that schedule has at least one league, only the remaining slots may check previously unexamined profiles from other active leagues of the same season. Reuse an ID across tournaments. A successful empty check can postpone a retry without changing the observation time or dropping previously verified games. A missing page cannot attest to an absence of appearances. Access denials and throttling stop the entire pass. Only documented appearances and confirmed unused bench places count. A shot reference alone supplies no player statistics. Resolve it against a separate final protocol with the same match, date, sides, player and team. Store only the compact evidence for up to two years of match history. Do not infer starts, minutes or ratings, alter shared rosters or populate synthetic fixtures. A detailed match takes precedence over this fallback. All-player history and the audit use the same path. Competition-specific views keep their selected history scope.

A fresh Sports.ru calendar can confirm a rescheduled fixture while the earlier canonical date remains POSTPONED. Require the exact existing match link with full confidence, both sides, a verified provider round, the same source revision time, a past original date, a future provider kickoff and an unstarted match without a score. A cancelled game without this evidence still blocks verification.

Default-season health can use verified Sports.ru inputs instead of incomplete discovery only when the current XI snapshot matches the calendar revision and verification still passes at read time. Keep reporting the ingestion reasons. The audit must pass its planner gate and freshness checks. Missing players, missing fixtures or a failed coverage check remain blocking for that default.

The calendar and current roster come from the successfully synchronized
Sports.ru contest. When the latest FotMob import cannot attest to the season,
the planner can use the current Sports.ru inputs if upcoming fixture identities
agree with the canonical season and all closed fixtures have a confirmed result
and player minutes for both teams. Each upcoming team needs at least 11 mapped
players from the current Sports.ru roster within the existing freshness budget.
Recent matches still shown as unplayed require reconciliation. Keep the audit,
coverage thresholds and source failure available in operational diagnostics.
The planner shows the actual missing input when it blocks forecast actions.

After a successful Sports.ru calendar sync, the existing cycle can recover
missing match statistics from closed fixtures in up to three active or finished
tours. A protocol must confirm the fixture, teams, kickoff, score and both
starting XIs. All starters must resolve to distinct canonical players on their
side. A reviewed identity uses an existing player under the verified club and
season and requires the provider's observed birth date. Retain the complete
source protocol when an appearing substitute lacks a confirmed player mapping.
Normalize the confirmed players and require at least 11 played records per team.
Publish each box score and its forecast refresh request atomically. Retry a
transient database failure once with a bounded transaction and continue the
remaining fixtures. Compare the observed calendar revision and match stats
against the published forecast pool before using the fallback. A repeat
preserves existing data and a later full FotMob protocol can replace the
fallback. Recovery uses existing canonical matches and player identities.
Update a canonical kickoff by up to six hours only when the two independently
linked Sports.ru and official FPL fixtures confirm the same kickoff and are
both closed.

A validated Sports.ru calendar import uses a bounded transaction and can retire
an unlinked future duplicate. Require the exact provider kickoff, league,
season, round, home and away teams and the same calendar date as the linked
canonical match. Retire only a scheduled record without dependent data. Keep
its identity and the matched fixture reference. The planner uses the nearest
remaining kickoff to order Sports.ru tours, retains completed fixtures in the
first active tour, and refreshes older published calendars that have a dated
tour out of order.

Commit a change to the Sports.ru calendar revision and its existing snapshot
refresh requests in the same transaction. The worker rebuilds the affected
league's forecasts when its published calendar revision differs, even when
the teams' starting lineups did not change. At startup, refresh published
pools left behind by a calendar update. Re-importing the same revision does
not schedule another rebuild. Preserve the previous pool if the calendar
changes again before publication.

The official FPL planner checks its separately synchronized contest calendar
and price roster. Require current official fixtures with canonical match
bindings, at least 11 mapped players per upcoming club, and confirmed results
and player minutes for completed matches. The 26-hour freshness limit covers
the daily FPL sync. Preserve the upstream import and audit signals for
diagnosis.

On each official FPL sync, check the last five finalized gameweeks, refresh the
latest and fill gaps from checked gameweeks. Accept the official boolean
auto-substitution flags while validating numeric scoring fields separately.
Keep published data when an individual gameweek fails and continue filling the
other gaps. A successful score import advances the FPL forecast cache revision.

This check applies to the forecast data used by Squad. A future target still
needs its own evidence of a player's projected start for a new transfer.

### Football transfer ranking {#transfer-ranking}

Recommendations and auto-pick of replacements for a full Squad use the
same eligibility rule for incoming players. They need a remaining fixture in
the selected round. A SorareInside start chance for a fixture in that round
qualifies at 70% or above. A published lower chance takes precedence over
historical evidence for that fixture. Without a matching publication, use the
existing fresh rotation-risk inputs and require at least four starts in the
last five known lineups, risk at most 0.40 and at most 28 days of rest before
the next match. When expected minutes for the selected round are available,
the historical estimate also requires at least 50 minutes. Manual picks and
players already on the roster do not require this evidence.

For a full roster, compare legal starting XIs using the provider's
`starterPositionLimits`, including the goalkeeper, and respect locked roles.
Use projected starters already on the bench when they can fill a minimum.
Rank legal transfer packages by how many missing projected starters they
restore before comparing forecast points. Compare alternatives with the leading
package's transfer count and recovered coverage. Prefer a different set of
incoming players that leaves more budget in the bank. If no such package is
available, prefer the next ranked different set of incoming players. A free
repair can be offered with no numeric gain when the forecast comparison is
unavailable. Paid repairs need a positive net forecast gain. Transfer cards show the affected position and
coverage before and after the recommendation. Applying a recommendation or
auto-picking replacements uses the same legal XI that was scored.

For standard ALT transfer comparisons, the current squad's missing ALT values
use available FO for the same player and round. Use those values consistently
before and after the transfer. Each incoming player needs actual ALT across
the requested horizon and a projected start. Preserve numeric zero and require
available inputs for a numeric comparison. Label recommendations using these
inputs ALT/FO. The player's displayed ALT series stays unchanged.

In Sports.ru RPL, the first scheduled match after a 56–100 day league break
can use a preliminary club-history start forecast. Require complete, known
starting XIs in the club's ten preceding matches of the same league season,
the player in all five most recent XIs and at least eight of the ten, and
at least 50 projected minutes. Bind this evidence to the current club and
its next match. A match-specific SorareInside input still takes precedence.
Cards identify the preliminary estimate. In the 2025/26 RPL winter replay
57 of 74 qualifying players started the first match back across 16 clubs.

Rank eligible candidates by the existing forecast score multiplied by:

- Current ownership: up to +2% for Sports.ru and +3% for FPL and estimated
  prices. The bonus applies below 22% ownership and scales with forecast confidence.
- Historical ownership: Sports.ru uses a neutral factor of 1. FPL and estimated
  prices use up to +2% for a median ownership of 25% or more.
  The input comes from the last four completed provider rounds of the same contest and season
  from the existing pre-kickoff Squad archive. Require at least two valid readings
  for the same provider player ID. Count a kickoff and a player only once.
- Matchup: ±20% for Sports.ru and ±8% for FPL and estimated prices across the
  position-adjusted fixture difficulty scale from 1 to 5. When using more than
  one round, the first has 75% of the weight and the remaining rounds share
  25%. A missing round rating is neutral.

Missing ownership inputs are neutral. For Sports.ru, weight each player's
forecast contribution by the fixture factor and compare the total adjustment
for the legal XIs before and after the package. Average incoming ownership
factors separately. FPL and estimated-price packages use the mean of their
incoming players' combined factors. The weights affect recommendation order
and leave raw FO, Alt, FFO, point gains, transfer costs and squad legality
checks intact. Transfer cards show the selected round's fixture difficulty.
The history read is scoped by contest, shared across pool batches and bounded
to four archived rounds. It creates no additional snapshots.

Global ranking applies the same incoming-player eligibility. Its existing
ownership term remains the sole current ownership factor, and its non-neutral
transfer score can use the historical-ownership and matchup factors within
its expected-points loss budget. The neutral EP objective stays intact.

#### Fantasy H2H check {#transfer-calibration}

The franchise archive contains 631,314 deduplicated and graded packages of
one to three changes for rated managers in 21 competitions through November
26, 2026. A top manager was in the top 10% by round percentiles over the
preceding 12 complete months, with at least 20 known results. Grade a package
by the sum of incoming base points minus outgoing base points. The medians
among positive top-manager packages were +4, +5 and +8 points for one, two
and three changes. Keep captaincy out of the comparison and sum every match
in a double round.

The published Sports.ru forecast snapshots matched 85 H2H round records by
competition, round ordinal and kickoff within 60 seconds. Use only snapshots
and forecasts recorded before the deadline. The replay compares observed
packages selling the same players at purchase costs in the same 0.5-price
bucket. Require a pre-round roster starter flag or fresh rotation history
and at least 50 forecast minutes for incoming players. The replay uses the
package's projected player-point gain as a ranking approximation. It does
not reconstruct each manager's legal XI, available bank or club limit.

Fit on 110 comparable decisions up to October 19. The grid retained a 2%
current-ownership cap and neutral historical and matchup factors. The earlier
Sports.ru configuration used a 2% matchup cap for close forecasts. The current
20% cap expresses the product preference to give fixture difficulty more
influence in the selected round. For the October 23 to November 24 holdout,
the earlier configuration compared with the original
3% / 2% / ±8% caps:

| Replay slice | Decisions | Original mean gain | Revised mean gain |
|---|---:|---:|---:|
| Complete packages, next round | 224 | 8.337 | 8.353 |
| Unambiguous same-position swaps, next round | 967 | 3.122 | 3.076 |
| Complete packages held for three rounds | 78 | 17.779 | 17.779 |

Means weight leagues equally. The full-package next-round comparison
changed one choice. With historical ownership alone at +2%, the holdout
means were 8.313 for packages and 3.175 for same-position swaps, versus 8.348
and 3.038 without modifiers. The conflicting results are sufficient to
keep Sports.ru historical ownership neutral. The holdout does not show a
reliable increase in points from the revised weights.
[Replay script](../../../scripts/franchise-analytics/calibrate_transfer_ranking.py).

<a name="ffo-current-round"></a>

### Foontasy forecast for the displayed tour {#ffo-current-round}

Record scheduled scope outcomes under `FOOTBALL_SOURCE_CHECK` per source, league and season. Distinguish no open round, current data, a successful import, an incomplete source and a failed check. Retain the latest usable observation independently of the last attempt. A failed diagnostic write must never block the import.

Sports.ru Squad uses the latest imported Sports.ru Foontasy batch for the tour in its first projected round. The contest, season, Sports.ru phase and provider tour identify the batch. A player missing from that batch has an unavailable forecast. A published zero is a numeric forecast.

The saved roster and the player-pool detail batches read FFO from the imported forecasts at request time, including when the other projections come from a retained pool snapshot. The default open pool's existing visible-tab status check sends a compact FFO update when the import changes. An FFO-only update leaves the pool snapshot and the user's selections intact.

After startup and every 30 minutes, the worker checks the configured Foontasy sources for active Sports.ru leagues. It finds each contest's open tour in the current Sports.ru phase and verifies the returned phase and tour before importing. A missing forecast can be imported as soon as the source publishes it for an open tour. A batch captured early gets a final refresh once the first match is within ten hours. The worker stops importing that tour at its deadline or first kickoff, whichever comes first.

Each pass uses one sign-in for the leagues that need data. A failure, an unpublished forecast or a different tour preserves the existing batch and allows the remaining leagues to be checked. The manual import continues to support the configured Sports.ru and UEFA variants.

<a name="sportlab-fun"></a>

### SportLab forecast for the displayed tour {#sportlab-fun}

Sports.ru Squad shows `FUN` as a sortable, filterable and exportable player-pool column. It shows SportLab's expected points with playing probability included for the selected tour. Numeric scores display to two decimals. Missing players or tours show a dash. The default layout shows `FUN`, and existing layouts gain it once and can subsequently hide it.

The worker signs in to SportLab once per morning pass and reads the Sports.ru builder for each active supported competition: RPL, Premier League, Championship, LaLiga, Bundesliga, Serie A, Ligue 1, Eredivisie, Liga Portugal, Süper Lig, Champions League and Europa League. It binds the feed to the exact Sports.ru contest season and published tour IDs, takes `pts` at the matching tour index, and uses the Sports.ru player ID from the price-backed pool. Partial horizons can contain unpublished tours. An invalid scope, unavailable tour or failed request preserves its latest published forecast. Each contest season and tour keeps one versioned snapshot, and an older observation cannot replace a newer one. Keep the account credentials in the worker's protected configuration.

The authenticated Squad read route serves the selected tour independently of the materialized player pool. An open visible pool refreshes the selected forecast without replacing the user's selected squad or refreshing projections. `FUN` is a comparison in the player pool. Existing optimizer inputs and suggestions keep using their selected forecast source.

<a name="research-forecasts"></a>

### Forecasts selected by historical replay {#research-forecasts}

Sports.ru's standard FO and Alt publish calibrated expected points per fixture.
Use the component score at hundredth precision and prematch position, XI flag,
venue, recent form, matches, minutes and event rates. Fit a numeric points or
points-residual regression on earlier rounds and choose the blend before
evaluating later rounds. A positive component estimate with player history is
eligible. Preserve the raw formula when history is unavailable, the rounded
base is nonpositive, or the user supplied their own Alt or global FO formula.
FPL and the legacy fallback retain their scoring. The displayed breakdown,
round totals, horizons, opponent comparison and value calculations use the same
per-fixture result. Evaluate a 5+ signal at five rounded points, on identical
player–round pairs, reporting precision, recall, MAE and RMSE.

Sports.ru Squad offers up to five separate forecast columns selected by a
reproducible current-season comparison. These are additional expected-point
estimates for the displayed provider round. Each fixture is scored once and a
double round sums the unrounded fixture estimates before rounding to hundredths.
Known blanks are zero and incomplete calendar or component inputs are unavailable.
Default layouts expose the selected forecasts; existing saved layouts can enable
them in Columns. The same numeric values drive desktop and touch sorting,
filtering and export. The existing optimizer and personal Alt formula are unchanged.

The models use the same three-letter labels in both languages and in XLSX.
FIT is the Ridge model, MIX blends form and projected events, GAS smooths xG and
xA, REF follows the scoring thresholds, and TIK averages playing-time scenarios.
Column IDs remain stable for saved table settings and filters.

The same five columns can show the estimated chance of at least five official
Sports.ru points in the selected round. The player pool switches between points
and chance. Chance filters use 0–100, and Excel exports numeric percentages
with distinct headers. Each model exposes its replay-selected threshold for
flagging a player. Points filters and chance filters keep separate keys.

Use timestamped player history, club and opponent statistics, venue, playing
time, days of rest, match load and available pre-match odds. Fit and calibrate
with earlier results, select thresholds on a later block, and report precision
and recall on the final replay. Show zero for a scheduled blank. For doubles or
missing inputs, show the chance as unavailable until that scenario has a
validated model.

Use archived inputs recorded before each Sports.ru deadline and the provider's
final match points; describe exclusions, the shared sample for each baseline and
the chronological training, selection and holdout split. Do not assume FPL
shares Sports.ru rules or that missing historical forecasts were zero. Keep
published model parameters fixed and documented until another version is validated.

Publish the compact round values in the existing Sports.ru player-pool revisions.
Use the existing projection-version upgrade and retention path. There is no
inference service, additional scheduler, request to an external data source on
the live forecast path, or independent per-user model cache.

<a name="retired-projections"></a>

### Retired forecasts {#retired-projections}

Squad reads FFO, FO, Alt and the current comparisons. Older snapshot rows and table settings may carry
Position-calibrated or Joint fields. Drop those fields at the existing read
boundaries. Authenticated requests from an older tab to
`/api/machete/squads/formula-adaptations` receive `410 FORMULA_RETIRED` with
`Cache-Control: private, no-store`.

<a name="player-identity"></a>

### Player identity and availability {#player-identity}

An unclaimed FPL record may use a historical same-season EPL membership only for a globally unique full name, a unique bootstrap name, matching club and compatible position, with no active membership or protected mapping. Reviewed Sports.ru spellings require the same season, statistical identity, canonical player, club and birth date. A confirmed match appearance does not activate a roster entry.

Provider/core player-name comparison folds non-decomposing Latin letters using
their CLDR Latin-ASCII equivalents (including ø/o, ł/l, æ/ae and ß/ss), before
the existing accent and punctuation normalization. Display names and source
identities are preserved. Name folding never relaxes uniqueness, birth-date,
club or existing manual mapping conflict checks.

The existing player-name search checks both the provider display name and
canonical FotMob name, including public nicknames such as Oso. Accent/Latin
letter folding applies to search while preserving Cyrillic letters and the
display names. The search field, filters and export selection retain their flow.

Shared canonical player imports preserve an established birthday when a roster
or match payload does not contain one. A supplied non-null birthday remains an
explicit observation; a newly created player may still have an unknown birthday.

An ID-only FotMob observation may create a referenced player but preserves an
existing name. Football exports select a real name from the same player's
available sources, including when reading an older pool. Sports.ru pool exports,
saved squads and club starting lineups use the Sports.ru Fantasy display name
when available. The full table preserves its spelling, while the XI keeps its
compact format. FPL uses its own provider names. The pool export resolves a
season-player ID within the requested provider, league and season. Older
clients can supply a known name and club or an ID-only label. Ambiguous names
cannot authorize a substitution. When all names are missing, the name cell
stays empty and the player remains in the export.

Football player Excel downloads (pool, player table, saved squad and starting
XI) begin with the compact FotMob name in column A and the full FotMob display
name in column B. Both refer to the same linked FotMob player. The compact form
uses the initial and surname, including surname particles, and preserves
single-word names. Both cells stay empty when the link or the name is missing
or ambiguous. Provider names, selected metrics, row order and numeric cells
follow these fixed columns. The starting XI workbook also retains the compact
club matrix on a second sheet. CSV keeps its existing column order.

If Sports.ru omits a statistics profile for a season player, the current-season
import retains that player's fantasy name, price and club, any previously
verified identity metadata, and the complete records of the other players.

An unmapped Sports price observed within 48 hours may resolve against the
canonical FotMob catalog when its current club resolves uniquely, its source
stat identity supplies a canonical Latin name with at least two tokens, and
both the complete birthday and a strong name comparison agree. Existing
uniqueness and competing-price checks still apply. Missing or contradictory
birthdays and stale observations cannot authorize this fallback. Availability
comes from the current provider price; no shared roster is activated and no
statistics or starter status are invented. Reviewed European club aliases are
explicit pairs, never a fuzzy cross-club match.

A bounded operator repair may add reviewed price identities after exact Sports.ru fantasy ID, active club, FotMob ID and an independent fresh profile birthday check. The current price and unique provider mapping must agree within the same serializable transaction. Skip existing links, preserve exclusions and fail on conflicting claims. The repair does not activate memberships or trigger recalculation.

An explicitly reviewed `EXCLUDED` price identity remains excluded during
automatic mapping and normal price refresh, regardless of the recorded
exclusion reason. An exact catalog or roster candidate cannot undo that
decision; returning the card to mapping requires an explicit admin action.

FPL automatic identity matching still requires one exact normalized full name
inside the mapped current club. Compare FotMob position codes using the existing
fantasy position groups; LW/RW may be FPL MID, while a goalkeeper/outfield
contradiction and unknown roles remain rejected. Successful mapping changes
invalidate the price import's format-based idempotency key.

Every fresh FPL price with an agreeing MATCHED provider player map, canonical
player and club may supply a virtual current roster row to the planner, including
when the shared FotMob membership is inactive or absent. Price foreign keys
alone cannot authorize an override. Apply provider positions and current clubs
for that pool without activating shared memberships or replacing their starter
flags. Existing provider rules, saved selections and source-limited forecasts
retain their behavior.

<a name="transfer-rules"></a>

### Provider transfer rules {#transfer-rules}

Every squad-planning strategy uses three Sports.ru transfers per round, except
Championship 2026/2027 provider tour `2391` (11th tour, deadline
2026-10-16T19:00:00Z) and Champions League 2026/2027 provider tour `2755`
(third tour, deadline 2026-10-20T16:45:00Z), which each allow six. Match these
exceptions by provider tour identity and deadline, independently of the local ordinal. Other tours retain
three; unused exceptional transfers do not carry forward. Round counters,
suggestions, save validation, saved-plan rollover and legacy opening allowances
use the allowance of the corresponding tour. Reading an older Sports.ru pool
snapshot applies the current transfer rule immediately without rebuilding its
player data or mutating its stored metadata. Russian and English descriptions
state the active tour allowance without claiming accumulation.

FPL retains its separate provider rules: one new free transfer per round,
unused free transfers bank up to five, and extra transfers cost four points.

<a name="club-limits"></a>

### Provider club limits {#club-limits}

The user's corrected requirement is authoritative: club limits and transfer
quotas are separate rules.

Sports.ru Championship (48), Netherlands (57), Portugal (61) and Turkey (71)
allow two players from one club; the third is rejected by manual selection,
validation and automatic selection. Import defaults use the explicit league-ID
matrix. Correct the erroneously raised default-three contests only for Sports.ru 2026/2027 in
these four leagues, preserving other competitions and historical seasons.
The Squad snapshot shell reads the current contest's club limit without
rewriting cached player payloads or saved squads; stale snapshot metadata cannot
restore the former limit. Explicit operator contest limits and FPL rules retain
their existing behavior.

<a name="errors"></a>

## 8. Errors and validation {#errors}

INVALID_INPUT, INSUFFICIENT_SCORE_HISTORY, INCOMPLETE_CALENDAR, UNAVAILABLE, NEUTRAL, FINISHED. Do not substitute T=38, ER=70 or ownership=0 if data is missing.

<a name="traceability"></a>

## 9. Implementation traceability {#traceability}

Points of responsibility with `@spec`: `src/server/global-strategy-providers.ts`, `src/server/global-strategy-context.ts`, `src/server/global-strategy-cache.ts`, `src/server/fpl-price-sync.ts`, `src/machete/global-strategy-planner.ts`, `src/machete/squad_logic.ts`, worker contract/handler, `src/components/machete/GlobalStrategyPanel.tsx`, API global-strategy and migration `20260907000000_global_strategy`. Direct contract tests are located next to owning modules.

<a name="acceptance"></a>

## 10. Acceptance criteria {#acceptance}

- Numerical examples from FEAT-002 pass to tolerance 1e-6.
- 0 ≤ K ≤ Kmax; the leader gives neutral mode.
- Plan with negative EP delta only in GLOBAL_AUTO with positive strategic delta and budget B.
- Old modes do not change when the function is disabled.
- The user with suitable data receives K and squad with EP comparison.

<a name="relationships"></a>

## 11. Related specifications {#relationships}

- Related: `spec://modules/machete/FEAT-002-global-strategy-formula#root`

<a name="changelog"></a>

## 12. Changelog {#changelog}

- 2026-12-19: Home shows the latest successful full lineup refresh (WI-039).

- 2026-12-17: Separate verified match reconciliation from calendar and roster discovery.

- 2026-11-20: WI-106 — calibrate standard Sports.ru FO and Alt points from earlier rounds and report paired five-point signal coverage and point errors.

- 2026-11-13: Name the five Squad forecast columns FIT, MIX, GAS, REF and TIK.
- 2026-11-13: Add a calibrated chance of 5+ to the five Squad models, with separate filters and model-specific thresholds.
- 2026-11-13: WI-104 — add five Sports.ru Squad forecast comparisons selected on archived pre-deadline inputs.
- 2026-11-06: WI-103 — match Squad FFO to the displayed Sports.ru tour and read new imports independently of the pool calculation.
- 2026-11-06: WI-101 and WI-102 — show hundredths in Sports.ru Squad and apply the historical opponent comparison to Alt.
- 2026-11-06: WI-099 records the retired forecast compatibility contract and removes the unused tooltip and model implementation.
- 2026-11-05: WI-093 — add the Sports.ru historical opponent comparison in the Squad pool.
- 2026-11-05: WI-092 — share feeder-division translation factors across archive priors and internal horizon forecasts, with destination-league evidence first.
- 2026-11-05: WI-091 — calibrate per-90 event exposure for field players marked in the nearest XI in Sports.ru FO.
- 2026-11-04: WI-089 — expose player-column sorting and direction on touch screens with the same arithmetic/state as desktop and pagination after sorting.

- 2026-10-20: WI-078 — allow six transfers only in Champions League provider tour 2755; subsequent tours retain three without banking.
- 2026-10-16: WI-077 — allow six transfers only in Championship provider tour 2391, including cached readers, UI and save validation; retain three in all other Sports.ru tours.

- 2026-10-09: WI-063 — preserve verified birth dates and explicitly reviewed exclusions, require unique fresh name/date evidence for catalog identities, resolve reviewed European club aliases, search provider and canonical names, reconcile FPL position codes and include verified FPL price-backed virtual rosters without shared starter mutations.
- 2026-10-09: WI-059 — preserve the user's corrected two-player club cap in Championship, Netherlands, Portugal and Turkey, with current contest rules over stale snapshot metadata.
- 2026-10-08: WI-055 — correct Sports.ru to three transfers per round without accumulation, including older snapshot readers.
- 2026-10-04: WI-046 — terminating full-pool refresh processes preserve serialized publication and release native working memory.

- 2026-09-28: English documentation, repaired document references, and GitHub navigation anchors (WI-039).

- [2026-09-07] Canon activated on behalf of the user; Responsibility points, client forecast audit, bench policy and updating of old pool snapshots are recorded.
- [2026-09-06] Imported the current canon from `docs/archive/planning/GLOBAL_STRATEGY_SPEC.md`.

## Source document

Historical text as of import date; The execution status is checked against WI-001.

# Specification: Automatic global ranking strategy

Date: 2026-09-06. Status: ready for implementation; The function code and migrations have not yet been created.

Related rationale and formulas: [GLOBAL_STRATEGY_FORMULA_RECOMMENDATIONS.md](../../../docs/archive/planning/GLOBAL_STRATEGY_FORMULA_RECOMMENDATIONS.md).

## 1. Result for the user

The “By Global Rating” mode appears in the scheduler. The user links the Sports.ru profile or FPL entry, selects an existing tournament/season and turns on the mode. Field size, place, points, gap, possession and remaining rounds are loaded automatically. Manual entry of these indicators and mini-leagues are not needed.

When selecting, the following are shown:

- global place and field size;
- team points and gap from the leader;
- remaining available rounds;
- strategy intensity K/Kmax, separate from probabilities;
- base and proposed forecasts, expected loss, allowed limit;
- date of data and brief reason for recommendation.

Example: “250 from 500 · backlog of 100 · remaining 3 of the round. squad forecast: 69.4; basic version: 70.0; inferior to 0.6 points. A less popular squad was chosen within the acceptable loss.”

When K=0 display “Neutral strategy”. Do not promise protection of first place or probability of victory. The mode is chosen instead of balanced/reliable/upside, rather than being added on top of their heuristics. Existing modes retain their behavior when the function is disabled.

## 2. Limits of the first version

Included: two providers; automatic global context; individual configurations; pure functions K and strategyScore; uniform application in the selection of the squad, starting lineup, captain and transfers; limiting EP loss; explanation; saving settings; data quality check.

Not included: simulation of all opponents, probability of final victory, mini-leagues, new EP engine, automatic sending of transfers to the provider’s website, independent change of available bonuses, full-fledged effective ownership model. The current squad export/save transport is not extended by this feature.

The main mathematical mode is a limited deviation from the global pattern, taking into account the lag from the leader. The title and analytics should not replace it with maximizing the expected rank.

## 3. Data sources

### Sports.ru

Use existing client `src/lib/providers/sports-ru-fantasy.ts`, extending DTO and read queries:

1. User profile → `fantasyQueries.squads(input: {userID, isActiveTournament:true})`. Select a squad strictly according to the linked providerSquadId and seasonID. If there are several suitable commands without an explicit link, ask to select a command, do not choose arbitrarily.
2. `squads(input:{squadID,seasonID}) → seasonScoreInfo {place score totalPlaces}` - personal position. The request has been verified by a live response.
3. `tournament(...).currentSeason {id totalSquadsCount tours {...}}` - season and calendar.
4. `rating.squads(input:{entityID:seasonID,entityType:SEASON,sortOrder:DESC,pageSize:2,pageNum:1})` → `scoreInfo {place score totalPlaces}` - leader and second. Don't pass leagueID. Save timestamp; do not save the names of opponents if they are not needed.
5. Ownership - existing `seasonPlayer.status.selectedBy`, binding by providerPlayerId. Use the same tournament and season, not Foontasy as the primary source of strategy.
6. Official points of completed rounds - `squadTourInfo(input:{squadID,tourID}).scoreInfo.score`. The presence of the field is confirmed by the schema; Before implementing ER, check the live values ​​for completed rounds and their semantics. Do not take `seasonScoreInfo.averageScore=0` as a reliable average.

`totalSquadsCount` and `totalPlaces` may have different semantics for including commands before the first result. N must correspond to the rating: totalPlaces from the agreed rating slice takes precedence. The second number is diagnostic; do not replace N with it without checking.

### FPL

1. `/api/bootstrap-static/`: total_players, items with selected_by_percent, events and average_entry_score.
2. `/api/entry/{entryId}/`: summary_overall_rank, summary_overall_points, current_event; The global league is determined by the Overall system record. ID 314 is confirmed as of the research date, do not consider it a universal eternal constant.
3. `/api/leagues-classic/{overallLeagueId}/standings/`: first page, rank=1 and total leader, last_updated_data. Do not download the entire multimillion-dollar rating.
4. `/api/entry/{entryId}/history/`: completed team rounds for score scale. Expand client and exact allowlist `scripts/fpl-vpn-relay.mjs` for standings/history. Do not weaken the verification of origin and arbitrary paths. Standings confirmed by web request; the server path through relay is checked during implementation after adding the allowed route.
5. Fix create and update prices in `src/server/fpl-price-sync.ts` by writing selectedByPercent. Update sync format version if snapshot/hash deduplication will otherwise skip recovery. Existing data can be restored by normal successful synchronization; check 653/653 or the current pool size, do not include 653 in the code.

### General rules

We need explicit provider, contestId, season, entry/squad ID, source and time of each component. Only finite percentages are allowed in [0,100]; 0 is acceptable. FPL ownership cannot be taken from Sports.ru EPL. Normal ownership and captain exposure are different metrics.

Leader, team points and rank refer to the same stage of recalculation. Official completed round preferred. During the recalculation, do not mix the old rank with live points. If consistency cannot be confirmed, K is not calculated; standard selection remains available. For each adapter, define a contract test for temporal consistency on the stored anonymized response.

## 4. ER and calendar

ER - the average of official points of the linked team for the last no more than 6 completed rounds of participation. Use the same policy for two providers; store sampleCount and usedRoundIds. The round in which the team scored 0 is an observation, not a pass. Do not throw out negative values ​​for the sake of a positive average. No observations or average ≤0 - `INSUFFICIENT_SCORE_HISTORY`; do not substitute 70 silently. For 1–2 observations, show a small sample, but allow calculation; the early-season u itself severely limits K. This estimate is a scale, not a prediction of future points, nor is it the average variance of the field.

FPL average_entry_score to store for later verification/calibration; do not change the ER source unnoticed mid-season. Own played bonuses can affect ER; in the first version this is a reflected limitation. Later, the source of the scale or the exclusion of bonus rounds is changed only by the new version of the profile.

T — the total number of rounds of the current global standings, including those not yet played; R is the number of rounds of this competition with a still available solution deadline. Exactly at deadlineAt the round is no longer available. FPL double round - one gameweek, not two matches. An empty round exists in the calendar and does not disappear due to the lack of matches for the selected player. If the deadline has passed, the current unfinished round is not included in R.

For future planning, all subsequent R are considered relative to the corresponding deadline, but the current K in the first version is fixed at the time of the request: do not invent a future rank/G. Show that this is a strategy for the current situation.

Sports.ru cannot consider the last known 8 rounds of the Champions League a full tournament until it is confirmed that the standings are limited to them. The calendar policy is set by tournament and phase. For unknown T - `INCOMPLETE_CALENDAR`; this tournament does not receive an automatic K until a valid policy is added. No default T=38 for everyone.

## 5. Compute Core Contract

Suggested new files: `src/machete/global-strategy.ts`, `src/machete/global-strategy-config.ts`. Pure functions without Prisma, fetch, global cache, Date.now and modification of input objects.

```ts
type Provider = "SPORTS_RU" | "FPL";

type GlobalStrategyConfig = {
  version: string;
  provider: Provider;
  tournamentKey: string;
  kMax: number;               // старт 0.8, (0, 1]
  rankWeight: number;         // 0.4
  gapWeight: number;          // 0.6; сумма весов = 1
  gapScaleRounds: number;    // 3, >0
  urgencyExponent: number;   // 2, >0
  ownershipBonusScale: number; // 0.15, >=0
  maxExpectedPointsLossFraction: number; // 0.03, [0,1)
};

type GlobalStrategyContext = {
  provider: Provider;
  contestId: string;
  season: string;
  providerSquadId: string;
  revision: string;
  fieldSize: number;
  rank: number;
  managerPoints: number;
  leaderPoints: number;
  totalRounds: number;
  remainingRounds: number;
  roundScoreScale: number;
  scoreSampleCount: number;
  standingsRoundId: string;
  observedAt: string;
  expiresAt: string;
};

type GlobalStrategyEvaluation = {
  status: "READY" | "NEUTRAL" | "UNAVAILABLE" | "FINISHED";
  k: number | null;
  configVersion: string;
  contextRevision: string | null;
  rankRisk: number | null;
  gapRisk: number | null;
  urgency: number | null;
  maxLossFraction: number;
  reasonCodes: string[];
};

evaluateGlobalStrategy(context, config, now): GlobalStrategyEvaluation;
scoreGlobalStrategyPlayer({ expectedPoints, ownershipPercent }, evaluation, config);
evaluateGlobalStrategyPlan({ baseline, candidate }, evaluation, config);
```

The signatures of the last three functions should be specified by types during implementation; required semantics:

- `now` is transmitted externally; freshness is checked deterministically.
- INVALID_INPUT: fractional/unsafe rank/N/R/T, rank out [1,N], R out [0,T], NaN/Infinity, non-positive ER, non-matching profile/provider/tournament, negative G, rank=1 at positive G. Unusable inputs cannot be “corrected” with an arbitrary clamp.
- N≤1 with agreed rank and points - NEUTRAL; R=0 - FINISHED; leader/G=0 - NEUTRAL. For a correct one-day T=1,R=1 without played rounds - NEUTRAL, since there is no season position for adaptation yet.
- READY: formulas q/g/u/K from recommendations. The configuration is validated once, but the kernel does not trust invalid numbers.
- UNAVAILABLE returns k=null and a specific reason; it is not a numerical zero risk. The default selection runs the existing balanced.
- scoreGlobalStrategyPlayer returns `{expectedPoints, strategyBonus, strategyScore}`; the original expectedPoints is not changed.
- evaluateGlobalStrategyPlan returns `{eligible, expectedPointsLoss, maxExpectedPointsLoss, strategyScoreDelta, reasonCodes}`.
- Calculations do not round before display; budget comparison error ≤1e-6 points, do not use rounded UI numbers.

## 6. Optimization and transfers

1. Fix source EP and horizon H: use one selected formula/consensus in both passes. For FFO H=1 if there are no subsequent forecasts. K does not change the forecast engine.
2. Get a basic solution for the total expected points with the same budget, positions, team limits, fixations, exceptions, rules and available transfers. Remove old ownership/upside/form bonuses from this new basic pass; Leave some old regimes as they are.
3. Get strategic candidates by strategyScore. The bonus is considered at the player-round level and receives the same start/captainship multiplier as the corresponding EP. The bench accounting is the same as the base estimator and is documented; do not count all 15 players as starting ones. If there is no autocorrect model, do not promise the exact bench EP.
4. Evaluate the real EPs of each final decision again after selecting the XI/captain. Check budget B from recommendations. The captain of the next round uses the EP of the next round, not the amount for H rounds. For multi-round plans, captaincy and start are taken into account for each round; if no future plan is specified, apply the same explicit policy in both passes.
5. The basic solution is to always include the final candidates in the set. Select the allowed maximum strategyScore; in case of equality - more EP, less transfer penalty, fewer moves, stable ID order. The strategic delta must be strictly positive beyond the error, otherwise the basic solution.
6. For transfers B is considered relative to the best available plan, including “change nothing”, based on the full EP of the roster after penalties. Count the difference between incoming and outgoing bonuses, and not the bonus of only purchased ones. This removes the motivation for meaninglessly trading two equally rare players.
7. Non-positive netHorizonDelta is only allowed in the new mode if the plan passes B and improves the strategic assessment. Change early eliminations near the lines 1987 and 2016 `squad_logic.ts`; in old modes they are preserved. The Lost Points warning must remain visible.
8. Use one current ownership term, including in the transfer ranking. The new mode uses a single context for the captain and XI as well.
9. Early selection of eight candidates for the position now may lose the necessary options. Form a limited pool of candidates based on EP and strategyScore, including the basic solution and fixed players. Do not increase the search space without a limit; for v1, limit the list to 16 per position and maintain the overall limit of 120 000 transfer combination evaluations. When the limit is reached, specify searchTruncated=true.
10. The current search is heuristic. Base EP is the best found in a limited search, not a proven global maximum. Among the final candidate union, redefine the base as the maximum of the true EP and retest B; otherwise, the stronger basic option found by the strategic passage will remain unaccounted for. Any termination of the search returns the best valid option, including the base one.

A common possession for a captain is an approximation of a global template. Don't call it effective ownership. The rarity bonus does not override user-set minute/availability restrictions or the shared incoming transfer eligibility.

## 7. Integration into an existing project

| File/layer | Change |
|---|---|
| `src/lib/providers/sports-ru-fantasy.ts` | DTO and limited global ranking/point requests |
| `src/lib/providers/fpl.ts` | DTO profile/history/standings, analysis of total_players and completed rounds |
| `src/server/fpl-price-sync.ts` | Saving selectedByPercent, restoring via sync |
| `scripts/fpl-vpn-relay.mjs` | Exact allowed paths standings/history |
| new server/global-strategy-context.ts | Loading, reconciliation, freshness and context normalization |
| `src/machete/squad_logic.ts` | K and evaluation of plans at all listed selection points |
| `fantasy-squad-worker-contract.ts` and handler | Passing compact context and version, single result |
| `FantasySquadPlanner.tsx` | New mode, position data, explanation and comparison EP |
| API squads and saving filters | Explicit allowed mode setting, reading/saving without losing other filters |

Suggested read endpoint: `GET /api/machete/squads/global-strategy?squadId=...`. Authorization is the same as for squads; checking the owner of the local squad; provider/contest/entry is determined by the saved binding. Do not trust the rank, points or arbitrary entry sent by the client when requesting personal settings. The response contains only normalized data, status/reasons and configVersion, not the raw profile with name/contacts.

Include contextRevision, configVersion, poolRevision, forecastSource and H in the Worker state. When changing squad/provider/pool or a new request, ignore the old response; override obsolete work with existing machinery. Recalculating K does not by itself trigger a reload of the entire player pool.

## 8. Storage, cache, duplicates and memory

Separate the general and personal parts:

- GlobalContestStrategyState: one current entry per provider/contestId/season, N fields, leader points, rating stage, T/R/calendarRevision, timestamps and sourceRevision. Local freshness logic does not change the provider's calendar.
- UserGlobalStrategyState: one current entry per userId/contestId/providerSquadId/season, rank/points, history of no more than 6 values ​​for ER, link to the agreed general revision and timestamps. The new binding does not reuse the previous context.
- User setting: GLOBAL_AUTO mode in existing JSON filters; not retain K as the primary source of truth. The update merges keys and does not erase roundPlans and custom formulas.

These are proposed new Prisma models, not existing tables. Add unique keys and migration. Do not duplicate price, ownership and player pool in these entries. Reloading one slice - upsert; updates to the general/personal parts are published only after consistency has been checked. If the source does not provide a general revision, use its available timestamps/round IDs and sequential reading check; the absence of an agreed cut is clearly indicated.

In-memory cache via ExpiringPromiseCache:

- general context: up to 32 records / 1 MiB, TTL 15 minutes outside of live recalculation, 5 minutes when updating the round;
- personal: up to 256 records / 2 MiB, TTL 5 minutes;
- total limit of concurrent new rating requests - 2 per provider; combine identical keys into one promise;
- retry: no more than one per temporary network error, with delay and without an infinite loop; 429 process by Retry-After and show the available state;
- old data can be shown with a date, but after expiresAt a new strategic result cannot be built. Deadline rollover invalidates the corresponding key regardless of TTL;
- ownershipRevision, forecastRevision, contextRevision and configVersion are included in the selection result key. Personal K results are not added to the player’s general cache;
- existing shared pool restrictions 96 MiB and overlay 32 MiB, as well as retention 3 revisions are preserved.

For future verification, save a compact snapshot of the actually implemented recommendation with source revisions, player IDs/multipliers, baseline/candidate EP, K and loss budget. Deduplication by user/squad/decisionRound/inputHash/configVersion; store the last 60 days. Export complete historical data for the study separately by explicit task; Do not accumulate daily copies of all players for each user.

When implementing, measure memory before/after repeated requests and check stabilization after eviction/TTL. One RSS snapshot cannot confirm the absence of a leak. Do not clear operational user data for this feature.

## 9. Tests and acceptance criteria

Mathematics:

- Check all five numerical examples from the recommendations with tolerance 1e-6.
- All other things being equal, deterioration of rank, increase in G, decrease in R do not reduce K; 0≤K≤Kmax for N=500 and N=10 506 303.
- Leader/tied on points, N=1, R=0, start of season, T=1, tied rank, wrong numbers, negative G, no ER.
- O=0/100 are valid; null and out-of-range values ​​do not give a premium and block GLOBAL_AUTO for a particular set of candidates. The usual EP selection is available.
- EP=0/negative does not receive a positive bonus. Formulas do not mutate inputs; repeated calls give the same result.

Integration and optimization:

- The same football player in FPL and Sports.ru receives its own provider context, EP and ownership. The provider mismatch is not corrected by fallback to another.
- FPL selectedByPercent is saved in both create and update; repeated sync does not create duplicates, and restoration is not skipped due to an old hash.
- Transfer penalty, no-op, identical players for several moves, team/positional limits, captain and bench do not break B’s budget.
- Regression example: a rare player with a noticeably lower EP does not displace a strong one if the solution exceeds B.
- A plan with a small negative EP delta can only appear in GLOBAL_AUTO if the strategic delta is positive and B is met. The loss is visible in the UI.
- The search does not lose the base squad due to the cutting off of candidates. If all strategic options are rejected, the base is returned; lack of a valid base returns an error from the normal optimizer.
- No re-ownership bonus. K=0 in the new mode gives neutral EP selection; turning off the function preserves the old strategies.
- API checks owner; saving the new mode does not erase the remaining filters. Worker uses fresh context, the outdated answer does not replace the current squad.
- Deadline crossing, rating update, 429/503, unknown tournament length, stale ownership and incomplete player mapping have distinct causes, without made-up meanings.

Performance: compare the current and new implementation on the same fixed Sports.ru/FPL pools; minimum 20 measurements after warming up. p95 of a complete new selection ≤2.5× basic, the UI remains responsive due to the Worker. The cache fits within the listed limits, there is no increase in the number of requests for each player and there is no endless background polling. If the limit is exceeded, optimize the search instead of silently turning off the EP loss check.

## 10. Utility testing and release

Functional tests prove compliance with restrictions, not improvement in athletic performance. The available data currently does not provide a complete, honest backtest of the global rank: the history of the images is short, the history of the entire field is not collected.

Before product inclusion, check the quality of the EP, the correctness of the sources and the actual loss relative to the database using the available images before the deadline. Candidate α/c/η/weights/εmax should be selected separately from FPL and Sports.ru separated by time, not from future results of the same round. If there is not enough data for the provider, the profile is marked uncalibrated and is available as an experimental opt-in.

Implementation procedure:

1. Sources, FPL ownership fix, calendar policy, checking ER on live completed rounds.
2. Prisma-context, freshness, bounded cache and pure math with tests.
3. Unified assessment and search with B, worker, integration tests.
4. UI/API/saving, explanation of the actual price of the strategy.
5. Local check, performance profile, duplicate/memory check; Existing mandatory repository checks on affected layers.
6. Experimental opt-in separately per provider/tournament. Expand inclusion after accumulating data, do not claim proven rank gains without relevant history.

The Sports.ru planner shows the last applied tour, the selected round’s used and available transfers, and publication or retry status while waiting. The same information is visible on narrow and wide screens. Round buttons expose the selected state to keyboard users. After reopening, restore edits by provider round ID against the latest saved team and retain the latest transfer baseline.

First version completion criterion: user with associated command and valid data receives reproducible global K and valid squad with explicit EP comparison; If there are problems with the source, it continues to use the usual selection. There is no work with mini-leagues or manual entry of rating numbers.
