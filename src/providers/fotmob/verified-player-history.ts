/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import { Prisma, type PrismaClient } from "@prisma/client";
import { parse_match_metadata, parse_player_stats } from "@/core_data/parsers";
import { createFotMobClient, FotMobAccessError, FotMobFixtureDetailsUnavailableError, RateLimitedError } from "./client";
import { PlayerPageNotFound, PlayerPageUnavailable, readPublicPlayerPage, type PublicProfile } from "./public-player-page";

const day = 86_400_000;
const maxMatches = 10;
const maxMemberships = 1000;
const maxProfiles = 48;
const budgetMs = 120_000;
type Scope = { leagueId: bigint; season: string };
type Gap = { leagueId: bigint; playerId: bigint; verifiedHistory: Prisma.JsonValue };
type Observation = {
  id: number; teamId: number; opponentTeamId: number; isHome: boolean; date: string;
  minutes: number; goals: number | null; assists: number | null; rating: number | null;
  yellowCards: number | null; redCards: number | null; bench: boolean;
  source: "profile" | "protocol";
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}
function id(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function count(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}
function valid(value: unknown, now: Date): value is Observation {
  const m = record(value);
  const time = typeof m.date === "string" ? Date.parse(m.date) : NaN;
  return id(m.id) && id(m.teamId) && id(m.opponentTeamId) && m.teamId !== m.opponentTeamId
    && typeof m.isHome === "boolean" && (m.source === "profile" || m.source === "protocol")
    && time <= +now - 3 * 3600_000 && time >= +now - 730 * day
    && typeof m.minutes === "number" && count(m.minutes) !== null && m.minutes <= 130
    && m.bench === (m.minutes === 0)
    && [m.goals, m.assists, m.yellowCards, m.redCards].every(n => n === null || count(n) !== null)
    && (m.rating === null || (typeof m.rating === "number" && m.rating > 0 && m.rating <= 10))
    && (m.bench ? !m.goals && !m.assists && !m.rating : m.goals !== null || m.assists !== null || m.rating !== null);
}

function bounded(rows: unknown[], now: Date) {
  const games = new Map<number, Observation>();
  for (const row of rows) {
    if (!valid(row, now)) continue;
    if (games.has(row.id) && JSON.stringify(games.get(row.id)) !== JSON.stringify(row))
      throw new Error("Conflicting player match observations");
    games.set(row.id, row);
  }
  return [...games.values()].sort((a,b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, maxMatches);
}

export function profileHistory(profile: PublicProfile, now: Date) {
  if (!Array.isArray(profile.recentMatches)) return [];
  return bounded(profile.recentMatches.slice(0, 60).flatMap(value => {
    const m = record(value);
    if (!id(m.leagueId) || m.leagueId === 114 || m.cancelled || m.finished === false) return [];
    const bench = m.onBench === true && m.playedInMatch === false && m.minutesPlayed === 0;
    if (!bench && !(m.playedInMatch === true && id(m.minutesPlayed))) return [];
    const rating = record(m.ratingProps).rating;
    return [{ id: m.id, teamId: m.teamId, opponentTeamId: m.opponentTeamId, isHome: m.isHomeTeam,
      date: record(m.matchDate).utcTime, minutes: m.minutesPlayed, bench, source: "profile",
      goals: count(m.goals), assists: count(m.assists), yellowCards: count(m.yellowCards), redCards: count(m.redCards),
      rating: typeof rating === "number" && rating > 0 ? rating : null }];
  }), now);
}

// A shot references a match. Only a separate, finished protocol supplies statistics.
export async function confirmedHistory(profile: PublicProfile, now: Date, readMatch?: (matchId: string) => Promise<unknown>) {
  const recent = profileHistory(profile, now);
  if (recent.length || !readMatch || !Array.isArray(profile.firstSeasonStats?.shotmap)) return recent;
  const shot = profile.firstSeasonStats.shotmap.map(record)
    .filter(s => s.playerId === profile.id && id(s.matchId) && id(s.teamId) && typeof s.matchDate === "string"
      && Date.parse(s.matchDate) >= +now - 730 * day && Date.parse(s.matchDate) <= +now - 3 * 3600_000)
    .sort((a,b) => Date.parse(String(b.matchDate)) - Date.parse(String(a.matchDate)))[0];
  if (!shot) return [];
  const page = await readMatch(String(shot.matchId));
  const game = parse_match_metadata(page);
  if (!game.finished || game.cancelled || Number(game.id) !== shot.matchId || !game.matchDate ||
      Number(game.homeTeamId) !== shot.homeTeamId || Number(game.awayTeamId) !== shot.awayTeamId ||
      game.matchDate.toISOString().slice(0,10) !== String(shot.matchDate).slice(0,10)) return [];
  const rows = parse_player_stats(page).filter(r => Number(r.playerId) === profile.id);
  if (rows.length !== 1 || Number(rows[0].teamId) !== shot.teamId || !rows[0].minutes) return [];
  const r = rows[0];
  return bounded([{ id: Number(game.id), teamId: Number(r.teamId), opponentTeamId: Number(r.opponentTeamId),
    isHome: r.isHome, date: game.matchDate.toISOString(), minutes: r.minutes, bench: false, source: "protocol",
    goals: r.goals, assists: r.assists, yellowCards: r.yellowCards, redCards: r.redCards, rating: r.rating }], now);
}

export function historyRows(playerId: bigint, payload: unknown, now: Date) {
  const stored = record(payload);
  if (stored.player !== String(playerId) || !Array.isArray(stored.games) || stored.games.length > maxMatches) return [];
  const observed = new Date(String(stored.checkedAt));
  if (!Number.isFinite(+observed) || observed > now) return [];
  return bounded(stored.games, now).map(m => ({
    playerId, matchId: BigInt(m.id), teamId: BigInt(m.teamId), opponentTeamId: BigInt(m.opponentTeamId),
    isHome: m.isHome, minutes: m.minutes, goals: m.goals, assists: m.assists, yellowCards: m.yellowCards,
    redCards: m.redCards, rating: m.rating, started: m.bench ? false : null, substitutedIn: m.bench ? false : null,
    substitutedOut: null, position: null, shirtNumber: null, saves: null, goalsConceded: null,
    cleanSheet: null, xg: null, xgot: null, xa: null, shots: null, shotsOnTarget: null, keyPasses: null,
    chancesCreated: null, tacklesWon: null, interceptions: null, clearances: null, duelsWon: null, aerialsWon: null,
    recoveries: null, touchesInOppBox: null, foulsWon: null, penaltiesWon: null,
    createdAt: observed, updatedAt: observed, match: { matchDate: new Date(m.date), status: "FINISHED" }
  }));
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
export async function missingPlayerHistory(db: PrismaClient, scopes: Scope[], spareRows?: number) {
  const limit = Math.min(maxMemberships, spareRows ?? maxMemberships);
  if (!scopes.length || limit <= 0) return [];
  // Prisma 5 translates stats.none to NOT IN over the entire match history.
  // Keep the 1,000 membership limit before any deduplication or freshness checks.
  const keys = scopes.map(s => Prisma.sql`(${s.leagueId}, ${s.season})`);
  return db.$queryRaw<Gap[]>`
    SELECT gaps.league_id AS "leagueId", gaps.player_id AS "playerId", a.verified_history AS "verifiedHistory"
    FROM (
      SELECT t.league_id, t.player_id
      FROM team_player_seasons t JOIN players p ON p.id = t.player_id
      WHERE t.active AND (t.league_id, t.season) IN (${Prisma.join(keys)}) AND p.source = 'fotmob'
        ${spareRows === undefined ? Prisma.empty : Prisma.sql`AND EXISTS (
          SELECT 1 FROM league_seasons s WHERE s.league_id=t.league_id AND s.season=t.season AND s.is_current
        )`}
        AND NOT EXISTS (SELECT 1 FROM match_player_stats m WHERE m.player_id = t.player_id)
      ORDER BY t.league_id, t.player_id LIMIT ${limit}
    ) gaps
    LEFT JOIN player_archive_fetch_states a ON a.player_id = gaps.player_id
    ORDER BY gaps.league_id, gaps.player_id`;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
export async function verifiedHistoryWithoutStats(db: PrismaClient, playerIds: bigint[]) {
  if (!playerIds.length) return [];
  // Players outside the selected window may still have detailed history in another league.
  return db.$queryRaw<{ playerId: bigint; verifiedHistory: Prisma.JsonValue }[]>`
    SELECT a.player_id AS "playerId", a.verified_history AS "verifiedHistory"
    FROM player_archive_fetch_states a
    WHERE a.player_id IN (${Prisma.join(playerIds)}) AND a.verified_history IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM match_player_stats m WHERE m.player_id = a.player_id)`;
}

function dueProfiles(gaps: Gap[], seen: Set<bigint>, now: Date, spare: boolean) {
  const pending: Gap[] = [];
  const size = new Map<bigint, number>();
  for (const row of gaps) {
    if (seen.has(row.playerId)) continue;
    seen.add(row.playerId);
    if (spare && row.verifiedHistory !== null) continue;
    const previous = record(row.verifiedHistory);
    if ([previous.checkedAt, previous.lastAttemptAt].some(at => Date.parse(String(at)) >= +now - 7 * day)) continue;
    pending.push(row);
    size.set(row.leagueId, (size.get(row.leagueId) ?? 0) + 1);
  }
  return pending.sort((a,b) => size.get(b.leagueId)! - size.get(a.leagueId)!);
}

// Null means a direct profile 404, never an empty set of confirmed games.
// Keep the retry receipt separate from the timestamp used by the projection.
async function saveHistory(db: PrismaClient, row: Gap, games: Observation[] | null, now: Date) {
  const { playerId, verifiedHistory: previous } = row;
  const player = String(playerId);
  const prior = previous && typeof previous === "object" && !Array.isArray(previous)
    && previous.player === player ? previous : {};
  const verifiedHistory: Prisma.InputJsonValue = !games || (!games.length && historyRows(playerId, prior, now).length)
    ? { ...prior, player, lastAttemptAt: now.toISOString(), lastResult: games ? "EMPTY" : "NOT_FOUND" }
    : { player, checkedAt: now.toISOString(), games };
  // A concurrent profile sync wins. An existing season archive with no history
  // gets the same payload as a first insert, without changing its own receipt.
  const updated = await db.playerArchiveFetchState.updateMany({
    where: { playerId, verifiedHistory: { equals: previous ?? Prisma.AnyNull } }, data: { verifiedHistory }
  });
  if (updated.count || previous !== null) return updated.count === 1;
  const created = await db.playerArchiveFetchState.createMany({
    data: [{ playerId, providerPlayerId: player, lastAttemptAt: now, verifiedHistory }], skipDuplicates: true
  });
  return created.count === 1;
}

/** @spec spec://common/INFRA-006-continuous-deployment#heavy-jobs */
export async function recoverMissingPlayerHistory(db: PrismaClient, scopes: Scope[], apply: boolean,
  { spareScopes = [] }: { spareScopes?: Scope[] } = {}) {
  const summary = { checked: 0, spareChecked: 0, recovered: 0, matches: 0, errors: 0, stopped: false };
  if (!scopes.length) return summary;
  const now = new Date();
  const deadline = AbortSignal.timeout(budgetMs);
  const client = createFotMobClient({ pageSignal: deadline });
  if (!client.getKnownMatchPage) return summary;
  const expired = () => deadline.aborted || Date.now() >= +now + budgetMs;
  const gaps = await missingPlayerHistory(db, scopes);
  const seen = new Set<bigint>();
  const queue = dueProfiles(gaps, seen, now, false).slice(0, maxProfiles);
  const primaryCount = queue.length;
  // Spare leagues never displace an in-window profile, even at the SQL row cap.
  if (primaryCount < maxProfiles && gaps.length < maxMemberships && spareScopes.length && !expired()) {
    const seasons = new Set(scopes.map(s => s.season));
    const primary = new Set(scopes.map(s => s.leagueId));
    const spare = spareScopes.filter(s => seasons.has(s.season) && !primary.has(s.leagueId));
    const other = await missingPlayerHistory(db, spare, maxMemberships - gaps.length);
    queue.push(...dueProfiles(other, seen, now, true).slice(0, maxProfiles - primaryCount));
  }
  for (const [index, row] of queue.entries()) {
    if (expired()) break;
    const playerId = row.playerId;
    try {
      if (summary.checked > 0) await new Promise(resolve => setTimeout(resolve, 450));
      if (expired()) break;
      summary.checked++;
      if (index >= primaryCount) summary.spareChecked++;
      const profile = await readPublicPlayerPage(playerId, fetch, deadline).catch(error => {
        if (error instanceof PlayerPageNotFound) return null;
        throw error;
      });
      if (expired()) break;
      const games = profile ? await confirmedHistory(profile, now, key => client.getKnownMatchPage!(key)) : null;
      if (expired()) break;
      const saved = !apply || await saveHistory(db, row, games, now);
      if (!games) summary.errors++;
      else if (saved && games.length) { summary.recovered++; summary.matches += games.length; }
    } catch (error) {
      summary.errors++;
      if (error instanceof PlayerPageUnavailable || error instanceof FotMobAccessError ||
          error instanceof FotMobFixtureDetailsUnavailableError || error instanceof RateLimitedError || expired()) {
        summary.stopped = true;
        break;
      }
    }
    if (summary.errors >= 3) { summary.stopped = true; break; }
  }
  if (expired()) summary.stopped = true;
  return summary;
}
