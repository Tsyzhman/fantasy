/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import type { Prisma } from "@prisma/client";
import { setTimeout as pause } from "node:timers/promises";
import {
  fetchSportsCalendar, parseSportsCalendar, sportsCalendarSlugs, sportsCalendarUrl,
  upcomingSportsGame, type SportsGame
} from "@/lib/providers/sports-ru-calendar";
import { enabledLeagueIngestionConfigs } from "./league-season-policy";

const namespace = { source: "SPORTS_RU_PUBLIC", jobType: "CALENDAR" };
const dayMs = 86_400_000;
const maxObservations = 600;
const issues = ["DENIED", "RESPONSE", "SIZE", "SEASON", "FORMAT", "TIMEOUT", "EMPTY", "INCOMPLETE", "UNAVAILABLE"] as const;
type Issue = typeof issues[number];
type Scope = { leagueId: bigint; season: string };
type Observation = SportsGame & { change?: "added" | "changed"; previousAt?: string | null };
type Cursor = { observations: Observation[]; issue: Issue | null };
type Snapshot = Scope & Cursor & { checked: Date; success: Date | null };
type Reference = Scope & { id: string; home: string; away: string; kickoff: Date };
const key = (scope: Scope) => String(scope.leagueId) + "/" + scope.season;
const identity = (g: SportsGame) => g.id ?? g.homeSlug + "/" + g.awaySlug;

function byIdentity<T extends SportsGame>(rows: T[]) {
  const values = new Map<string, T | null>();
  for (const row of rows) {
    const k = identity(row);
    values.set(k, values.has(k) ? null : row);
  }
  return values;
}

// Adjacent months can repeat a match. Keep conflicting observations visible,
// but never infer a move from a non-unique legacy pair or a reused article id.
export function calendarChanges(games: SportsGame[], prior: SportsGame[] | undefined): Observation[] {
  const unique = [...new Map(games.map(g => [JSON.stringify(g), g])).values()];
  if (unique.length > maxObservations) throw new Error("FORMAT");
  const current = byIdentity(unique);
  const former = byIdentity(prior ?? []);
  return unique.map(game => {
    const k = identity(game);
    if (!prior || !current.get(k)) return game;
    if (!former.has(k)) return { ...game, change: "added" };
    const previous = former.get(k);
    if (previous && previous.homeSlug === game.homeSlug && previous.awaySlug === game.awaySlug && previous.at !== game.at)
      return { ...game, change: "changed", previousAt: previous.at };
    return game;
  });
}

function readCursor(value: unknown): Cursor {
  const data = value as Partial<Cursor> | null;
  if (!Array.isArray(data?.observations) || data.observations.length > maxObservations)
    return { observations: [], issue: "FORMAT" };
  const observations = data.observations.filter(g => g && typeof g.home === "string" && typeof g.away === "string" &&
    typeof g.homeSlug === "string" && typeof g.awaySlug === "string" && (g.id === null || typeof g.id === "string") &&
    (g.at === null || typeof g.at === "string") && /^\/football\/match\/[a-z0-9_-]{1,200}\/$/.test(g.path));
  return { observations, issue: data.issue === null ? null : data.issue && issues.includes(data.issue) ? data.issue : "FORMAT" };
}

async function currentCalendars(db: Prisma.TransactionClient) {
  const ids = enabledLeagueIngestionConfigs().map(c => BigInt(c.league_id));
  const [leagues, rows] = await Promise.all([
    db.leagueSeason.findMany({ where: { source: "fotmob", isCurrent: true, leagueId: { in: ids } },
      select: { leagueId: true, season: true }, orderBy: { leagueId: "asc" } }),
    db.ingestionCheckpoint.findMany({ where: namespace,
      select: { leagueId: true, season: true, cursor: true, lastProcessedDate: true, updatedAt: true } })
  ]);
  const saved = new Map(rows.map(row => [key(row), row]));
  return leagues.flatMap(scope => {
    const slug = sportsCalendarSlugs[Number(scope.leagueId)];
    if (!slug) return [];
    const row = saved.get(key(scope));
    const previous: Snapshot | null = row ? {
      ...scope, ...readCursor(row.cursor), checked: row.updatedAt, success: row.lastProcessedDate
    } : null;
    return [{ ...scope, slug, previous }];
  });
}

function classify(error: unknown): Issue {
  if (error instanceof Error && issues.includes(error.message as Issue)) return error.message as Issue;
  if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) return "TIMEOUT";
  return "UNAVAILABLE";
}

export async function collectSportsPage(slug: string, season: string, now: Date, load: (url: string) => Promise<string>) {
  const page = parseSportsCalendar(await load(sportsCalendarUrl(slug)), slug, season, now);
  let issue: Issue | null = page.rejected ? "INCOMPLETE" : null;
  if (page.next) {
    try {
      const more = parseSportsCalendar(await load(page.next), slug, season, now);
      page.games.push(...more.games);
      if (more.rejected) issue = "INCOMPLETE";
    } catch (error) {
      issue = classify(error);
    }
  }
  return { games: page.games, issue: issue ?? (page.games.length ? null : "EMPTY" as const) };
}

// Never write CoreMatch, fantasy mappings or their successful synchronization
// dates. A failed or partial read cannot displace the last good observations.
export async function refreshSportsCalendars(db: Prisma.TransactionClient, now = new Date(), request = fetchSportsCalendar, delayMs = 2100) {
  const scopes = await currentCalendars(db);
  const deadline = AbortSignal.timeout(210_000);
  let requests = 0, failures = 0, skipped = 0, retained = 0, published = 0, observations = 0;
  let circuit: Issue | null = null;
  async function load(url: string) {
    if (requests) await pause(delayMs, undefined, { signal: deadline });
    deadline.throwIfAborted();
    requests++;
    return request(url, AbortSignal.any([deadline, AbortSignal.timeout(9500)]));
  }
  for (const { leagueId, season, slug, previous } of scopes) {
    if (previous && +previous.checked >= +now - 20 * 3600_000) { skipped++; continue; }
    if (deadline.aborted) { circuit = "TIMEOUT"; break; }
    const scope = { ...namespace, leagueId, season };
    let issue: Issue | null = null;
    let games: Observation[] = [];
    try {
      const page = await collectSportsPage(slug, season, now, load);
      issue = page.issue;
      if (!issue) games = calendarChanges(page.games, previous?.success ? previous.observations : undefined);
    } catch (error) {
      issue = classify(error);
    }
    const cursor: Cursor = { issue, observations: issue ? previous?.observations ?? [] : games };
    const stamp = issue ? null : now;
    await db.$executeRaw`
      INSERT INTO ingestion_checkpoints AS saved (source, job_type, league_id, season, cursor, last_processed_date, updated_at)
      VALUES (${scope.source}, ${scope.jobType}, ${leagueId}, ${season}, ${JSON.stringify(cursor)}::jsonb, ${stamp?.toISOString() ?? null}::timestamp, ${now.toISOString()}::timestamp)
      ON CONFLICT (source, job_type, league_id, season) DO UPDATE SET cursor = excluded.cursor,
        last_processed_date = coalesce(excluded.last_processed_date, saved.last_processed_date),
        updated_at = excluded.updated_at WHERE excluded.updated_at > saved.updated_at`;
    if (issue) retained++;
    else { published++; observations += games.length; }
    failures = issue && !["SEASON", "EMPTY"].includes(issue) ? failures + 1 : 0;
    if (issue === "DENIED" || failures >= 3) { circuit = issue; break; }
  }
  return { scopes: scopes.length, requests, published, observations, retained, skipped, circuit };
}

export function reviewSportsGames(games: Observation[], references: Reference[], now: Date) {
  const links = new Map<string, Reference | null>();
  for (const ref of references) {
    for (const k of ["id/" + ref.id, ref.home + "\n" + ref.away]) links.set(k, links.has(k) ? null : ref);
  }
  const unique = byIdentity(games);
  return games.filter(g => upcomingSportsGame(g.at, now)).map(g => {
    const ref = links.get(g.id ? "id/" + g.id : g.home + "\n" + g.away);
    const verified = !!(unique.get(identity(g)) && ref && ref.home === g.home && ref.away === g.away);
    const before = verified && ref ? ref.kickoff.toISOString().replace(".000Z", "Z") : null;
    const result = !g.at ? "postponed" : !before ? "unlinked" : before.slice(0, 10) !== g.at.slice(0, 10) ? "day"
      : g.at.length > 10 && Date.parse(g.at) !== Date.parse(before) ? "time" : "agrees";
    return { ...g, result, before };
  });
}

// Read only from the admin page. Automatic status polling never serializes a
// full schedule. Exact fixture identities and ordered sides must agree.
export async function sportsCalendarInbox(db: Prisma.TransactionClient, now = new Date()) {
  const scopes = await currentCalendars(db);
  if (!scopes.some(s => s.previous)) return [];
  const cutoff = new Date(+now - 3 * dayMs);
  const links = await db.$queryRaw<Reference[]>`
    SELECT c.league_id AS "leagueId", c.season, f.provider_fixture_id AS id, f.provider_home_team_name AS home,
           f.provider_away_team_name AS away, m.utc_time AS kickoff
    FROM fantasy_provider_fixtures f JOIN sports_ru_fantasy_contests c ON c.id = f.contest_id
    JOIN matches m ON m.id = f.match_id AND m.league_id = c.league_id AND m.season = c.season
      AND m.home_team_id = f.home_team_id AND m.away_team_id = f.away_team_id
    WHERE c.provider = 'SPORTS_RU' AND f.provider = c.provider AND f.mapping_status = 'MATCHED'
      AND f.mapping_confidence = 1 AND f.home_team_id <> f.away_team_id
      AND f.fetched_at = c.schedule_synced_at AND f.fetched_at BETWEEN ${cutoff.toISOString()}::timestamp AND ${now.toISOString()}::timestamp
      AND f.provider_home_team_name IS NOT NULL AND f.provider_away_team_name IS NOT NULL
      AND NOT m.finished AND NOT m.cancelled AND m.utc_time IS NOT NULL`;
  const references = new Map<string, Reference[]>();
  for (const link of links) {
    const k = key(link);
    if (!references.has(k)) references.set(k, []);
    references.get(k)!.push(link);
  }
  return scopes.map(scope => {
    const { leagueId, season, slug, previous } = scope;
    const games = reviewSportsGames(previous?.observations ?? [], references.get(key(scope)) ?? [], now);
    const stale = !previous?.success || previous.success < cutoff || previous.success > now || previous.issue !== null;
    const review = games.filter(g => g.change || g.result !== "agrees");
    return { league: String(leagueId), season, slug, stale, issue: previous?.issue, url: sportsCalendarUrl(slug),
      checked: previous?.checked, success: previous?.success, total: games.length, review };
  });
}
