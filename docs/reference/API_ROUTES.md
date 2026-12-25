# Internal API Routes

The app uses Next.js route handlers under `src/app/api`.

## Module contracts

| Area | Entry prefix | Contract |
|---|---|---|
| Machete football | `/api/machete` | [Squad and provider rules](../../specs/modules/machete/FEAT-001-global-ranking-strategy.md#contracts) |
| KHL | `/api/machete/khl` | [KHL storage and API](../../specs/modules/khl/INFRA-002-khl-storage-and-api.md) |
| Franchises | `/api/franchises` | [Franchise analytics](../../specs/modules/franchises/FEAT-005-franchise-analytics.md) |
| Telegram | `/api/profile/telegram`, `/api/telegram/webhook` | [Linking and subscriptions](../../specs/modules/telegram/FEAT-007-deadline-assistant.md) |
| Browser extension | `/api/browser-extension/sports-squad` | [Sports.ru squad transfer](../../extensions/sports-squad-transfer/README.md) |
| Personal agent keys and tool discovery | `/api/profile/agent-keys`, `/api/mcp`, `/api/v1/agent/tools` | [Personal access](../../specs/modules/agents/FEAT-016-personal-agent-api.md) |
| Football statistics with `stats:read` | `/api/leagues`, `/api/leagues/{leagueId}/matches`, `/api/matches/{matchId}/stats`, `/api/leagues/{leagueId}/stats`, `/api/players/{playerId}/stats` | [REST API and field mapping (RU)](FOOTBALL_STATS_API.ru.md) |
| Squad previews and personal workflow runs | `/api/v1/agent/tools/<name>` and MCP tool calls | [Drafts, publication and runs](../../specs/modules/agents/FEAT-017-squad-workflows.md) |

## Connecting an agent

An agent can study the repository without credentials. To use a live account, check whether the user already configured a connection for the intended instance. If access is missing, ask in the user's language. A first request to view their squads could read as follows.

> Please open your Fantasy Scout profile and find **Personal agent keys**. Send me the **MCP connection URL** shown there. Click **New key**, choose **Read squads** and an expiration date, then click **Create key**. Enter the key in your agent client's secret settings and tell me when it is ready. You can share the URL in this conversation. Keep the key private.

An agent given only the site address can follow **Connect an AI agent (MCP / API)** on the public sign-in page or read `/llms.txt` on that instance. [Public connection instructions](https://fantasy.tsyzhman.ru/llms.txt)

In the Russian interface the path is **Профиль → Персональные ключи агентов → Новый ключ**. The address is labelled **URL подключения MCP**, the permission **Читать составы**, and the final button **Создать ключ**. The secret appears once. Use a separate named key for each agent so the user can revoke its access independently.

Production uses `https://fantasy.tsyzhman.ru/api/mcp`. For another installation, use the full URL from that instance's profile. Set the client's transport to **Streamable HTTP** and its `Authorization` header to `Bearer <key>`, using its secret input or a local environment variable such as `FANTASY_AGENT_KEY`. An MCP client initializes the connection and then calls `tools/list`. Each tool advertises its input schema. A first read can call `squads_list` with `{"limit":1}`; an empty list is valid. [Open the production profile](https://fantasy.tsyzhman.ru/profile)

If the client offers a **Bearer token** field, the user enters the raw key there. If it offers custom headers, use the header name `Authorization` and the value `Bearer <key>` through its secret setting. If the user cannot find those fields, ask which client they use. A client that only offers an OAuth sign-in can use the HTTP API below if it can make authenticated HTTP requests.

| User's task | Permissions to request |
|---|---|
| Inspect squads, propose transfers or preview changes | `squads:read` |
| Save explicit transfers | `squads:read` and `squads:write` |
| Open, create and edit drafts, then simulate their effect | `workflows:read`, `workflows:write`, `workflows:test` and `squads:read` |
| Publish or execute a version | Add `workflows:publish` for publication or `workflows:run` and `squads:read` for execution. A step that saves a squad also needs `squads:write`. |

A response of `401` means the account or key could not be authenticated. Ask the user to check the instance, secret, expiry, and revocation status. A tool omitted from the catalog or a `FORBIDDEN` error may mean the key lacks a required permission. Explain which permission the requested action needs before asking for a replacement key.

For clients with HTTP access, use the same Bearer header. Take the origin from the supplied MCP URL (for production, `FANTASY_ORIGIN=https://fantasy.tsyzhman.ru`). These requests discover tools and find the user's saved squads using the locally configured key.

```sh
curl -H "Authorization: Bearer $FANTASY_AGENT_KEY" "$FANTASY_ORIGIN/api/v1/agent/tools"
curl -H "Authorization: Bearer $FANTASY_AGENT_KEY" -H "Content-Type: application/json" \
  -d '{}' "$FANTASY_ORIGIN/api/v1/agent/tools/squads_list"
```

To apply explicit transfers, read `squads_get`, then call `squads_preview` with the chosen replacements. Send those moves and the returned `squadVersion` to `squads_save` as `moves` and `expectedSquadVersion`, along with a new `idempotencyKey`. Reuse that key and the same arguments when retrying. Direct saving needs `squads:read` and `squads:write`.

For a reusable process, call `workflows_actions` to discover the supported steps. Create a draft with `workflows_create`, edit with `workflows_update`, and inspect its effect with `workflows_test`. Publish the selected version with `workflows_publish`, execute it with `workflows_run`, and look up the returned `runId` with `workflows_get_run`. Testing a save step leaves the live squad intact.

## Health

### `GET /api/health`

Returns `status`, `uptimeSeconds`, and the serving `release` identity for
deployment checks. The release includes its version and commit when available.
Missing database configuration or a failed connectivity check returns HTTP
503 with `status: "error"`.
[Route handler](../../src/app/api/health/route.ts)

### `POST /api/client-errors`

Public, write-only collection endpoint for critical browser failures. It accepts
only `{ "kind": "WINDOW_ERROR|UNHANDLED_REJECTION|REACT_ERROR_BOUNDARY",
"routeGroup": "root|login|setup|machete|admin|beta-test|other" }` and returns
`202` without an event identifier. Unknown or additional fields are rejected;
the 256-byte request limit and 100-event global minute limit bound ingestion.
The request deliberately contains no error message, stack, query string, user,
session, IP or user-agent field. The server does not persist request headers.
Each accepted write removes minute buckets older than 30 days, so the anonymous
aggregate does not become an indefinite activity history.

### `GET /api/health/client-errors`

Public aggregate over the recent critical-client-error window (60 minutes by
default, configurable from 5 to 1,440 with
`CLIENT_CRITICAL_ERROR_WINDOW_MINUTES`). It returns `200` only when the window
contains zero events, and otherwise returns `503`. The response exposes only the
total, counts by coarse kind and minute-coarsened latest occurrence; it never
returns a message, stack, detailed URL or browser/user identity.

### `GET /api/health/fantasy-prices`

Public freshness/completeness monitor for configured Sports.ru fantasy price
scopes. It returns `200` only when every scope has a recent snapshot, at least
the configured minimum player count, and the configured player-mapping
percentage. Missing, stale, sparse, weakly mapped, invalidly configured, or
unqueryable data returns `503`. Defaults are 7 hours, 100 players, and 98%.

### `GET /api/health/fpl`

Reports the official FPL contest snapshot age, player-mapping coverage, and
official score coverage when scores are available. An explicitly disabled FPL
provider returns `status: "disabled"`. A missing or unhealthy enabled contest
returns HTTP 503. [Route handler](../../src/app/api/health/fpl/route.ts)

## Auth

### `POST /api/auth/logout`

Clears the current session cookie. This route is public so it can run even when
`DATABASE_URL` is not configured.

## Moderated Beta Telemetry

### `POST /api/beta/telemetry`

Accepts opt-in telemetry only for a signed-in user after `/beta-test` starts a
run. The bounded JSON body is a `start` command with a client UUID, device class,
viewport width and permanent `synthetic` flag, one allowlisted `observe`
command, or an idempotent `finish` command. `finish` records server time in
`submittedAt`; the endpoint rejects all later observations for a submitted or
reviewed run. Observations are limited to journey milestones, pathname-only
page views, named Web Vitals and coarse client-error categories. Arbitrary event
names, query strings, fragments, text values, invalid JSON, and bodies over
4 KiB are rejected.

The endpoint permits at most 20 runs per account per rolling 24 hours and 250
unique observations per run. Finish and observation mutations are serialized
per run so a racing late observation cannot change a finalized result. A user
can write only to their own run. Responses
are `Cache-Control: private, no-store`. There is no public report endpoint;
moderator review and aggregate reporting use the server-side
`npm run beta:user-test` command so account identifiers never enter report JSON.

## Admin

All admin routes require a signed-in admin user.

### Ingestion

- `GET /api/admin/ingestion/status`
- `POST /api/admin/ingestion/initial-backfill/start`
- `POST /api/admin/ingestion/incremental-update/start`
- `POST /api/admin/ingestion/cancel`

The initial-backfill start body is optional JSON:

```ts
{
  mode?: "full" | "current_league_47";
}
```

## Machete

### `POST /api/machete/leagues`

Creates a Machete league shell. Admin only.

Optional JSON body:

```ts
{
  providerLeagueId?: string;
  name?: string;
  country?: string;
  season?: string;
}
```

### League jobs

Admin-only job endpoints:

- `POST /api/machete/leagues/:leagueId/calculate-scores`
- `POST /api/machete/leagues/:leagueId/run-entity-matching`
- `POST /api/machete/leagues/:leagueId/sync-fixtures`
- `POST /api/machete/leagues/:leagueId/sync-full`
- `POST /api/machete/leagues/:leagueId/sync-metadata`
- `POST /api/machete/leagues/:leagueId/sync-player-stats`
- `POST /api/machete/leagues/:leagueId/sync-teams`
- `POST /api/machete/teams/:teamId/sync`
- `POST /api/machete/sync-all`

### `GET /api/machete/sync-status`

Returns the latest ingestion status. Requires a signed-in user.

### `GET /api/machete/sync-jobs`

Returns recent sync jobs. Requires a signed-in user.

### `POST /api/machete/fantasy-prices/import-sheet`

Imports a Sports.ru fantasy price workbook. Admin only.

Request:

- multipart form data;
- `file`: `.xlsx` workbook;
- `leagueId`: numeric league id;
- `season`: season label;
- optional `sheetName`;
- optional `replace`, defaults to true unless set to `"false"`.

Oversized workbook requests are rejected before workbook bytes are parsed.

### `PATCH /api/machete/sports-ru-player-mappings`

Creates, updates, or clears a Sports.ru price-to-player mapping. Admin only.

JSON body:

```ts
{
  priceId: string;
  playerId: string | number | bigint | null;
}
```

### `GET /api/machete/squads`

Returns the authenticated user's authoritative player pool for one league and
season after the initial saved-squad HTML has loaded. Required query params are
`leagueId` and `season`; optional `squadId` must belong to the current user and
match the same league season.

The response contains `players` in the squad-planner row shape. Optional
`squadId` ownership is checked by a separate lightweight database query before
the shared pool is returned. User squads and ownership are never stored in the
pool cache.

With `progressive=1`, the default batch size is `ceil(totalPlayers / 10)` with a minimum of one.
The Squad page opts into `batch=adaptive`. Each stage begins with the same 10% target.
Subsequent requests target 30%, rounded up. Each adaptive request is capped at 240 players.
Follow the returned cursor even when the batch size changes.
The client can request `layout=columns-v1` on progressive reads. The response then
contains `packed.columns` and `packed.rows` in place of `players`. The first value in
each row selects its column list. Missing properties and explicit nulls stay distinct.
The standard JSON array remains available when this option is omitted.

Send the Sports.ru `X-Machete-Order-Revision` response header as `orderRevision`
on subsequent requests. A changed order returns HTTP 409 with `SNAPSHOT_EXPIRED`.
A changed roster invalidates an incompatible pinned snapshot. Unpinned reads
use the calculated pool and report `snapshotStatus=ROSTER_CHANGED` when membership
is inconsistent. The full read can use a compatible publication only after checking
the player IDs, provider identity, schedule revision, projection version and rotation risk.

Order is the currently opened saved squad, players from other saved squads in
the current contest, then descending Sports.ru ownership percentage. The
server-rendered page embeds saved players and their persisted forecasts first.

When a CURRENT_XI snapshot is available for default history and standard scoring,
the browser starts at `stage=DETAILS` and pins `snapshotId` for the complete
download. The membership check reads IDs once per cached revision. Each batch
loads the requested payloads and overlays current ownership and lineup data.
A compatible snapshot avoids a forecast calculation.
`pageInfo` supplies `nextCursor`, `nextStage`, `visiblePlayers`, `enrichedPlayers`,
`totalPlayers`, `batchSize`, `priorityPlayers`, `complete`, and the snapshot ID.
The browser can restart enrichment twice if a revision expires or the order changes.
The user's unsaved lineup stays visible during a restart.

Before initial publication, or for custom history/personal alternative formulas,
the fallback runs lightweight `BASE` batches followed by `DETAILS`.
The dynamic feature/overlay caches remain bounded to 20 keys/96 MiB and 60
keys/32 MiB respectively, with five-minute expiry. The small loading-order cache
is bounded to 40 keys/4 MiB, expires after 15 seconds, and includes the saved-squad
revision. No user squad or ownership authorization is taken from the shared
forecast snapshot. All responses remain `Cache-Control: private, no-store`.
Calls without `progressive=1` retain the all-at-once compatibility response.

### `GET /api/machete/squads/snapshot`

Authenticated, private/no-store revision descriptor for `leagueId` and `season`.
Returns `snapshot: { id, revision, calculatedAt, playersCount } | null` without
loading player payloads. The visible squad tab polls every 15 seconds, downloads
new DETAILS batches, and merges a complete revision once. Draft selections,
captain, search, filters, and scroll are not replaced. Hidden tabs do not poll.

### `POST /api/machete/squads`

Creates a named squad variant or updates the selected variant for the current
user and league season.

JSON body:

```ts
{
  leagueId: string | number | bigint;
  season: string;
  squadId?: string | null; // update when present; create when absent
  name?: string;
  horizonRounds?: number;
  selections?: Array<{
    playerId: string;
    isStarter?: boolean;
    isLocked?: boolean;
    isCaptain?: boolean;
    isViceCaptain?: boolean;
    slotIndex?: number;
    purchasePrice?: number | null;
  }>;
}
```

The route resolves authoritative server prices and validates budget, squad
shape, captain/vice-captain roles, team limits, ownership, and transfer limits
for the selected forecast horizon. New variants receive a unique name.

### `DELETE /api/machete/squads?squadId=...`

Deletes one squad variant owned by the current user. Players are removed by the
database cascade.

### `GET /api/machete/squads/export`

Exports the current user's saved Machete squad for a league season. Requires a
signed-in user. Supported query params:

```text
leagueId
season
squadId (optional; defaults to the most recently updated variant)
format=csv|xlsx
```

### `POST /api/machete/squads/export-table`

Creates an XLSX workbook from the signed-in user's player table. The request
supplies up to 5,000 typed rows and an ordered column list. The fixed columns
are `player`, `team`, `position`, and `price`, followed by the selected
optional columns. The workbook preserves their order and the active forecast
values supplied by the table.
[Route handler](../../src/app/api/machete/squads/export-table/route.ts)

### `PATCH /api/machete/team-player-seasons/starter`

Updates a team-player-season starter flag. Admin only.

JSON body:

```ts
{
  leagueId: string | number | bigint;
  season: string;
  teamId: string | number | bigint;
  playerId: string | number | bigint;
  isStarter: boolean;
}
```

## Franchises and Telegram

`GET /api/franchises` requires a signed-in user and reads the published
analytics snapshot using the requested date and league filters. It returns
HTTP 400 for invalid filters and 503 when the snapshot or report is
unavailable. Report responses use `Cache-Control: private, no-store`.
[Route handler](../../src/app/api/franchises/route.ts)

| Method and route | Purpose |
|---|---|
| `GET /api/profile/telegram` | Read linking and subscription status. |
| `POST /api/profile/telegram/link-session` | Open a short-lived linking session. |
| `POST /api/profile/telegram/link-code` | Issue the current short-lived challenge. |
| `POST /api/profile/telegram/confirm` | Confirm the pending Telegram link in the site session. |
| `PUT /api/profile/telegram/subscriptions` | Replace the account's contest subscriptions. |
| `PATCH /api/profile/telegram` | Pause or resume the link with the `paused` boolean. |
| `DELETE /api/profile/telegram` | Unlink the Telegram account. |
| `POST /api/telegram/webhook` | Accept an authenticated Telegram update when webhook intake is configured. |

Profile routes require the site's user session. The webhook validates the
configured Telegram secret and bounds the request body before processing.
[Linking and subscriptions](../../specs/modules/telegram/FEAT-007-deadline-assistant.md) ·
[Webhook handler](../../src/app/api/telegram/webhook/route.ts)

## User Preferences

### `GET /api/user/saved-views`
### `POST /api/user/saved-views`
### `DELETE /api/user/saved-views`

Stores up to eight saved player explorer views per user and source.

Use `source=machete` for player explorer views.

### `GET /api/user/watchlist`
### `POST /api/user/watchlist`
### `DELETE /api/user/watchlist`

Stores up to 32 watched players per user and source.

Use `source=machete` for the player watchlist.

## Shot Maps

Shot-map read routes are used by MiXerr and player/team shot-map views:

- `GET /api/players/:snapshotId/shot-map`
- `GET /api/teams/:teamId/shot-map/for`
- `GET /api/teams/:teamId/shot-map/against`
- `GET /api/shot-map/compare`

Match-window params accept the same values as the MiXerr UI.

### `POST /api/mixerr/leagues/:leagueId/sync-shots`

Syncs MiXerr shots for a league. Admin only.

## Cron

Cron endpoints are not cookie-authenticated by middleware. They validate their
own `Authorization: Bearer <CRON_SECRET>` header and return `403 FORBIDDEN`
when it is missing or invalid. After cron auth succeeds, they return
`503 DATABASE_NOT_CONFIGURED` when `DATABASE_URL` is empty.

- `GET /api/cron/ingestion/daily`
- `GET /api/cron/data-quality`
- `GET /api/cron/retention/league-seasons`

`GET /api/cron/data-quality` audits every scope in
`DATA_QUALITY_AUDIT_SCOPES`. It persists each result, returns `409` when any
quality gate fails, `503` when scopes/thresholds are not configured correctly,
and `500` when execution crashes. A scheduler or uptime monitor must alert on
all non-2xx responses.

### `GET /api/health/data-quality`

Public operational monitor for the latest persisted audit in each configured
scope. Returns `200` only when every latest run is completed, passes its gate,
and is no older than `DATA_QUALITY_AUDIT_MAXIMUM_RUN_AGE_HOURS` (26 by default).
Returns `503` for missing/stale/failed runs, invalid configuration, database
failure, or an unconfigured database.

## Error Format

Most JSON API errors use:

```ts
type ApiError = {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
};
```

Common codes:

```text
BAD_REQUEST
DATABASE_NOT_CONFIGURED
FORBIDDEN
IMPORT_FAILED
INVALID_PAYLOAD
MISSING_FILE
NOT_FOUND
PAYLOAD_TOO_LARGE
RATE_LIMITED
UNAUTHORIZED
```

Common status codes:

- `400 BAD_REQUEST` or `400 INVALID_PAYLOAD` for invalid request data.
- `401 UNAUTHORIZED` when the session is missing or expired.
- `403 FORBIDDEN` when the signed-in user is not an admin or cron auth fails.
- `404 NOT_FOUND` when the targeted row is missing.
- `503 DATABASE_NOT_CONFIGURED` when `DATABASE_URL` is empty.
