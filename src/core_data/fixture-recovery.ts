/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import type { CoreMatch, PrismaClient } from "@prisma/client";

import type { IngestionScope } from "./ingestion-scope";
import { canonicalLeagueIdForIdentity, numericLeagueId, scopeCanonicalLeagueId } from "./league-aliases";
import { asRecord, FOTMOB_SOURCE, SPORTS_RU_MATCH_SOURCE, type ParsedMatchPayload } from "./models";
import { assertCupSeasonDate, ScopeTooBroadError } from "./scope-validation";

const day = 86_400_000;

export type KnownFixture = Pick<CoreMatch, "id" | "leagueId" | "season" | "homeTeamId" | "awayTeamId"
  | "homeScore" | "awayScore" | "finished" | "round" | "updatedAt" | "utcTime"> & {
  rawPayload: { source: string; payloadHash: string } | null;
  fromSubscription?: true;
  historicalGap?: true;
};

export type RecoveryEvidence = {
  expected: string[];
  verified: string[];
  detailed: string[];
  promoted_sports: string[];
  // Counts advertised in the original protocol, for reconciliation against
  // normalized rows after the raw final payload has been retired.
  protocol_counts: Record<string, ReturnType<typeof protocolCounts>>;
  fixture_only: string[];
  provisional: string[];
  unresolved: string[];
  failed: { id: string; reason: string }[];
};

// A team sheet without playerStats is evidence of a lineup, not of minutes,
// a season roster or a complete performance. Never use an Opta key as an ID.
export function reportedLineup(page: unknown) {
  const data = asRecord(page);
  const general = asRecord(data.general);
  const lineup = asRecord(asRecord(data.content).lineup);
  if (asRecord(asRecord(data.header).status).finished !== true ||
      (lineup.lineupType !== "standard" && lineup.lineupType !== "simple") ||
      !general.matchId || String(lineup.matchId) !== String(general.matchId)) return null;
  const seen = new Set<number>();
  const ids = (players: unknown[]) => players.map(entry => {
    const raw = asRecord(entry).id;
    const id = typeof raw === "number" || (typeof raw === "string" && /^[1-9]\d*$/.test(raw)) ? Number(raw) : 0;
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    seen.add(id);
    return id;
  });
  const sides = [];
  for (const key of ["homeTeam", "awayTeam"]) {
    const side = asRecord(lineup[key]);
    if (!side.id || String(side.id) !== String(asRecord(general[key]).id) ||
        !Array.isArray(side.starters) || side.starters.length !== 11 ||
        !Array.isArray(side.subs) || side.subs.length > 40) return null;
    sides.push({ team: String(side.id), starters: ids(side.starters), substitutes: ids(side.subs) });
  }
  const linked = sides.flatMap(side => [...side.starters, ...side.substitutes]).filter(id => id !== null);
  return seen.size === linked.length ? sides : null;
}

export function protocolCounts(page: unknown) {
  const content = asRecord(asRecord(page).content);
  const shots = asRecord(content.shotmap).shots;
  const events = asRecord(asRecord(content.matchFacts).events).events;
  const players = Object.keys(asRecord(content.playerStats)).length;
  return {
    players,
    lineup_without_stats: players === 0 ? reportedLineup(page) : null,
    shots: Array.isArray(shots) ? shots.length : null,
    events: Array.isArray(events) ? events.length : null
  };
}

function sameUtcDay(left: Date, right: Date) {
  return Math.floor(+left / day) === Math.floor(+right / day);
}

// A recent linked calendar can identify a discrepancy, never authorize
// a write. Midnight in Sports.ru can confirm a different day, not the hour.
export function disputedKickoff(fixture: {
  kickoffAt: Date | null; homeTeamId: bigint | null; awayTeamId: bigint | null;
  match: Pick<CoreMatch, "homeTeamId" | "awayTeamId" | "utcTime"> | null;
}) {
  const { match, kickoffAt } = fixture;
  if (!match?.utcTime || !kickoffAt || !Number.isFinite(+kickoffAt) || !Number.isFinite(+match.utcTime)
    || fixture.homeTeamId !== match.homeTeamId || fixture.awayTeamId !== match.awayTeamId) return false;
  return +kickoffAt % day === 0 ? !sameUtcDay(kickoffAt, match.utcTime) : +match.utcTime !== +kickoffAt;
}

// This is a work list, never a substitute for provider discovery. Fetch no
// payloads here. Recheck near kickoffs and retry incomplete final protocols.
export async function knownFixtureCandidates(db: PrismaClient, scope: IngestionScope, now: Date, changed: bigint[] = []) {
  const leagueId = BigInt(scopeCanonicalLeagueId(scope));
  const cap = scope.max_matches ?? 700;
  const scopeFilter = { leagueId, season: scope.season, source: FOTMOB_SOURCE };
  const links = await db.fantasyProviderFixture.findMany({
    where: {
      provider: { in: ["SPORTS_RU", "FPL"] }, mappingStatus: "MATCHED",
      contest: { leagueId, season: scope.season }, fetchedAt: { gte: new Date(+now - 3 * day) },
      match: { is: { ...scopeFilter, finished: false, cancelled: false, utcTime: { gt: now } } }
    },
    select: {
      matchId: true, homeTeamId: true, awayTeamId: true, kickoffAt: true,
      match: { select: { utcTime: true, homeTeamId: true, awayTeamId: true } }
    }
  });
  const disputed = links.flatMap(link => link.matchId && disputedKickoff(link) ? [link.matchId] : []);
  const rows = await db.coreMatch.findMany({
    where: {
      ...scopeFilter,
      OR: [
        { id: { in: [...disputed, ...changed] }, finished: false, cancelled: false },
        { finished: false, OR: [{ cancelled: false }, { status: "POSTPONED" }],
          utcTime: { lte: new Date(+now + 2 * day) } },
        { rawPayload: { is: { source: SPORTS_RU_MATCH_SOURCE } } },
        { finished: true, cancelled: false, rawPayload: { is: { source: FOTMOB_SOURCE, isFinal: false } } },
        ...(scope.require_detailed_payloads ? [{
          finished: true, cancelled: false, normalizedAt: null, utcTime: { gte: new Date(+now - 7 * day), lte: now }
        }] : [])
      ]
    },
    select: {
      id: true, leagueId: true, season: true, homeTeamId: true, awayTeamId: true,
      homeScore: true, awayScore: true, finished: true, round: true, updatedAt: true, utcTime: true,
      rawPayload: { select: { source: true, payloadHash: true } }
    },
    orderBy: [{ utcTime: "asc" }, { id: "asc" }],
    take: cap + 1
  });
  if (rows.length > cap) throw new ScopeTooBroadError(`Too many known matches in ${leagueId} / ${scope.season}`);
  const skip = new Set((process.env.MACHETE_FOTMOB_SKIP_FIXTURE_IDS ?? "").split(/[\s,;]+/));
  return rows.filter(row => !skip.has(String(row.id)));
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
 * A single small batch across all active pools. Reuse completed job evidence
 * for the cooldown, including rejected responses but excluding skipped IDs.
 */
export async function historicalProtocolGaps(db: PrismaClient, scopes: readonly IngestionScope[], now: Date) {
  const targets = JSON.stringify(scopes
    .filter(s => s.require_detailed_payloads && scopeCanonicalLeagueId(s) === s.league_id)
    .map(s => ({ id: s.league_id, season: s.season })));
  const before = new Date(+now - 7 * day).toISOString();
  const rows = await db.$queryRaw<KnownFixture[]>`
    WITH gaps AS MATERIALIZED (
      SELECT m.id, m.league_id AS "leagueId", m.season, m.round, m.home_team_id AS "homeTeamId",
        m.away_team_id AS "awayTeamId", m.home_score AS "homeScore", m.away_score AS "awayScore",
        m.finished, m.utc_time AS "utcTime", m.updated_at AS "updatedAt"
      FROM matches m
      JOIN jsonb_to_recordset(${targets}::jsonb) AS t(id bigint, season text)
        ON t.id = m.league_id AND t.season = m.season
      WHERE m.source = 'fotmob'
        AND m.started AND m.finished AND NOT m.cancelled AND m.normalized_at IS NULL
        AND m.home_score IS NOT NULL AND m.away_score IS NOT NULL AND m.home_team_id <> m.away_team_id
        AND m.utc_time < ${before}::timestamp AND m.updated_at < ${before}::timestamp
        AND EXISTS (SELECT 1 FROM fantasy_player_pool_snapshots s WHERE s.provider = 'SPORTS_RU'
          AND s.status = 'READY' AND s.league_id = m.league_id AND s.season = m.season)
        AND NOT EXISTS (SELECT 1 FROM raw_match_payloads r WHERE r.match_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM match_player_stats p WHERE p.match_id = m.id)
    ), recent AS MATERIALIZED (
      SELECT scope->'known_fixture_recovery' AS recovery
      FROM ingestion_jobs j, LATERAL jsonb_array_elements(j.metadata->'completed_scopes') scope
      WHERE j.job_type = 'incremental_update' AND j.finished_at >= ${before}::timestamp
        AND scope ? 'known_fixture_recovery'
    )
    SELECT g.*, TRUE AS "historicalGap", NULL::text AS "rawPayload" FROM gaps g
    WHERE NOT EXISTS (
      SELECT 1 FROM recent r WHERE (r.recovery->'verified') ? g.id::text
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(r.recovery->'failed') f WHERE f->>'id' = g.id::text)
    )
    ORDER BY g."utcTime", g.id LIMIT 10
  `;
  const skip = new Set((process.env.MACHETE_FOTMOB_SKIP_FIXTURE_IDS ?? "").split(/[\s,;]+/));
  return rows.filter(row => !skip.has(String(row.id)));
}

function validScore(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Most stages identify their parent. A standalone qualification can itself
// be the parent. Never apply a child's name to an unrelated parent ID.
function matchesCompetition(expected: bigint, general: Record<string, unknown>) {
  const parent = String(general.parentLeagueId ?? general.leagueId ?? "");
  if (parent === String(expected)) return true;
  const country = String(general.countryCode ?? "").trim().toUpperCase();
  if (!numericLeagueId(parent) || parent !== String(general.leagueId) ||
      typeof general.leagueName !== "string" || !country) return false;
  return String(canonicalLeagueIdForIdentity({
    id: parent, name: general.leagueName, country: country === "ENG" ? "England" : country
  })) === String(expected);
}

export function verifyKnownFixture(row: KnownFixture, page: unknown) {
  const raw = asRecord(page);
  const general = asRecord(raw.general);
  const header = asRecord(raw.header);
  const status = asRecord(header.status);
  const teams = Array.isArray(header.teams) ? header.teams.map(asRecord) : [];
  const [home, away] = teams;
  const kickoff = new Date(String(status.utcTime ?? general.matchTimeUTCDate));
  if (!row.leagueId || !row.season || !row.homeTeamId || !row.awayTeamId || row.homeTeamId === row.awayTeamId
    || String(general.matchId) !== String(row.id)
    || !matchesCompetition(row.leagueId, general)
    || teams.length !== 2 || String(home.id) !== String(row.homeTeamId) || String(away.id) !== String(row.awayTeamId)
    || String(asRecord(general.homeTeam).id) !== String(row.homeTeamId)
    || String(asRecord(general.awayTeam).id) !== String(row.awayTeamId)) {
    throw new Error("Unverified match, competition or teams");
  }
  if (!Number.isFinite(+kickoff) || !row.utcTime || Math.abs(+kickoff - +row.utcTime) > 366 * day
    || (general.matchTimeUTCDate != null && Date.parse(String(general.matchTimeUTCDate)) !== +kickoff)
    || (general.season != null && general.season !== row.season)) {
    throw new Error("Unverified match date or season");
  }
  assertCupSeasonDate(Number(row.leagueId), row.season, kickoff);
  if (typeof status.finished !== "boolean" || typeof status.started !== "boolean"
    || (general.finished !== undefined && general.finished !== status.finished)
    || (row.finished && !status.finished)) throw new Error("Unverified match status or attempted final regression");

  const postponed = status.postponed === true || /postpon/i.test(String(asRecord(status.reason).long ?? status.reason));
  const cancelled = status.cancelled === true || postponed;
  const finished = status.finished && !cancelled;
  const started = (finished || status.started) && !cancelled;
  if (row.finished && !finished) throw new Error("Final match cannot be cancelled by recovery");
  if (started && (!validScore(home.score) || !validScore(away.score))) throw new Error("Missing match score");
  if (row.historicalGap && (!finished || status.matchDateTbd === true || +row.utcTime !== +kickoff ||
    row.homeScore !== home.score || row.awayScore !== away.score)) {
    throw new Error("Historical result or kickoff changed");
  }
  if (row.rawPayload?.source === SPORTS_RU_MATCH_SOURCE) {
    // A closed calendar can list the scheduled time while the final protocol
    // reports a delayed kickoff. Use the same UTC day as the match calendar.
    if (!row.finished || !finished || row.homeScore !== home.score || row.awayScore !== away.score) {
      throw new Error("Sports.ru final conflicts with FotMob status or score");
    }
    if (!sameUtcDay(row.utcTime, kickoff)) {
      throw new Error("Sports.ru final conflicts with FotMob calendar date");
    }
  }
  return {
    status: postponed ? "POSTPONED" : cancelled ? "CANCELLED" : finished ? "FINISHED" : started ? "LIVE" : "SCHEDULED",
    finished, started, cancelled, matchDate: kickoff, utcTime: kickoff,
    round: row.round ?? (general.leagueRoundName == null ? null : String(general.leagueRoundName)),
    homeScore: started ? Number(home.score) : null, awayScore: started ? Number(away.score) : null,
    provisional: status.matchDateTbd === true
  };
}

export function verifyReplacement(row: KnownFixture, parsed: ParsedMatchPayload) {
  if (parsed.match.id !== row.id || parsed.match.leagueId !== row.leagueId || parsed.match.season !== row.season
    || parsed.match.homeTeamId !== row.homeTeamId || parsed.match.awayTeamId !== row.awayTeamId || !parsed.match.finished) {
    throw new Error("Normalized protocol identity mismatch");
  }
  if (!row.historicalGap && row.rawPayload?.source !== SPORTS_RU_MATCH_SOURCE) return;
  if (new Set(parsed.playerStats.map(p => p.playerId)).size !== parsed.playerStats.length || parsed.teamStats.length !== 2) {
    throw new Error("Incomplete FotMob replacement");
  }
  for (const id of [row.homeTeamId, row.awayTeamId]) {
    const players = parsed.playerStats.filter(p => p.teamId === id);
    if (!parsed.teamStats.some(t => t.teamId === id && t.xg != null)
      || !players.some(p => p.rating != null)
      || players.filter(p => p.started).length !== 11 || players.filter(p => (p.minutes ?? 0) > 0).length < 11) {
      throw new Error("Incomplete FotMob team statistics or lineup");
    }
  }
}
