/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import type { Prisma } from "@prisma/client";
import { setTimeout as pause } from "node:timers/promises";
import type { FotMobClient } from "@/providers/fotmob/client";
import { calendarTeam, CalendarSubscriptionDenied, type PublishedGame } from "@/providers/fotmob/published-calendar";
import { verifyKnownFixture, type KnownFixture } from "./fixture-recovery";
import type { IngestionScope } from "./ingestion-scope";
import { configForLeague } from "./league-season-policy";
import { asRecord, FOTMOB_SOURCE } from "./models";

export type SubscriptionEvidence = {
  status: "read" | "unavailable" | "paused" | "different-season" | "conflict";
  total: number;
  missing: string[];
  changed: string[];
  added: string[];
  corrected: string[];
};
type Batch = { evidence: SubscriptionEvidence; missing: PublishedGame[]; changed: bigint[] };
const day = 86_400_000;

function empty(status: SubscriptionEvidence["status"], total = 0): Batch {
  return { evidence: { status, total, missing: [], changed: [], added: [], corrected: [] }, missing: [], changed: [] };
}

type Existing = { id: bigint; source: string; leagueId: bigint | null; season: string | null;
  utcTime: Date | null; started: boolean; finished: boolean; cancelled: boolean };

export function comparePublished(scope: IngestionScope, games: PublishedGame[], existing: Existing[], now: Date): Batch {
  const league = BigInt(scope.league_id);
  const config = configForLeague(scope.league_id);
  const years = scope.season.split("/").map(Number);
  const times = games.map(g => +g.kickoff);
  if (!games.length || games.length > (scope.max_matches ?? config?.max_matches ?? 700) ||
      Math.max(...times) - Math.min(...times) > (config?.max_date_span_days ?? 450) * day ||
      new Set(games.map(g => g.year)).size !== 1 || new Set(games.map(g => g.id)).size !== games.length)
    return empty("conflict", games.length);
  if (games.some(g => !years.includes(g.year) || !years.includes(g.kickoff.getUTCFullYear())))
    return empty("different-season", games.length);
  // A cup can label its season by the final year. Require shared actual UIDs
  // from that exact league and season before accepting that representation.
  if ((games[0].year !== years[0] && !existing.length) ||
      existing.some(m => m.source !== FOTMOB_SOURCE || m.leagueId !== league || m.season !== scope.season))
    return empty("conflict", games.length);

  const lookup = new Map(existing.map(m => [m.id, m]));
  const skip = new Set((process.env.MACHETE_FOTMOB_SKIP_FIXTURE_IDS ?? "").split(/[\s,;]+/));
  const result = empty("read", games.length);
  for (const game of games) {
    if (skip.has(String(game.id)) || (scope.date_from && game.kickoff < scope.date_from) ||
        (scope.date_to && game.kickoff > scope.date_to)) continue;
    const match = lookup.get(game.id);
    if (!match) {
      if (game.kickoff > now ? !scope.include_upcoming : !scope.include_finished) continue;
      result.evidence.missing.push(String(game.id));
      result.missing.push(game);
    } else if (scope.include_upcoming && !match.started && !match.finished && !match.cancelled &&
               match.utcTime && game.kickoff > now && +match.utcTime !== +game.kickoff) {
      result.evidence.changed.push(String(game.id));
      result.changed.push(game.id);
    }
  }
  return result;
}

// One independent subscription reader per ingestion job. Allow a healthy
// calendar to supply leads even while the league-list resource is paused.
export class PublishedCalendarReader {
  private paused = false;
  private failures = 0;
  private nextRead = 0;
  private remaining = 800;
  private readonly visited = new Set<number>();

  async read(db: Prisma.TransactionClient, client: FotMobClient, scope: IngestionScope, now = new Date()): Promise<Batch | null> {
    if (!client.getPublishedCalendar || process.env.MACHETE_FOTMOB_CALENDAR_SYNC_ENABLED === "false") return null;
    if (this.paused || this.visited.has(scope.league_id)) return empty("paused");
    this.visited.add(scope.league_id);
    const wait = this.nextRead - Date.now();
    if (wait > 0) await pause(wait);
    this.nextRead = Date.now() + 2300;
    try {
      const games = await client.getPublishedCalendar(scope.league_id);
      const existing = await db.coreMatch.findMany({
        where: { id: { in: games.map(g => g.id) } },
        select: { id: true, source: true, leagueId: true, season: true, utcTime: true, started: true, finished: true, cancelled: true }
      });
      const result = comparePublished(scope, games, existing, now);
      this.failures = 0;
      // Preserve the full delta in the job even if a large rollover exceeds
      // the verification budget. The next run computes the remaining delta.
      result.missing = result.missing.slice(0, Math.min(256, this.remaining));
      this.remaining -= result.missing.length;
      result.changed = result.changed.slice(0, Math.min(200, this.remaining));
      this.remaining -= result.changed.length;
      return result;
    } catch (error) {
      if (error instanceof CalendarSubscriptionDenied || ++this.failures >= 3) this.paused = true;
      return empty("unavailable");
    }
  }
}

// A public event has no canonical team IDs. Require an independent, complete
// match header, plus the same ordered names and registered teams.
export async function publishedFixture(db: Prisma.TransactionClient, scope: IngestionScope, game: PublishedGame, page: unknown): Promise<KnownFixture> {
  const raw = asRecord(page);
  const header = asRecord(raw.header);
  const teams = Array.isArray(header.teams) ? header.teams.map(asRecord) : [];
  if (teams.length !== 2 || !teams.every(t => /^[1-9]\d{0,14}$/.test(String(t.id))))
    throw new Error("Missing published fixture teams");
  const [homeTeamId, awayTeamId] = teams.map(t => BigInt(String(t.id)));
  const clubs = await db.coreTeam.findMany({
    where: { id: { in: [homeTeamId, awayTeamId] }, source: FOTMOB_SOURCE }, select: { id: true, name: true }
  });
  const names = new Map(clubs.map(c => [c.id, calendarTeam(c.name)]));
  for (const [index, id] of [homeTeamId, awayTeamId].entries()) {
    const wanted = index ? game.away : game.home;
    const reported = teams[index].name;
    if (!names.has(id) || (typeof reported === "string" && reported ? calendarTeam(reported) : names.get(id)) !== wanted)
      throw new Error("Unverified published team");
  }
  const row: KnownFixture = {
    id: game.id, leagueId: BigInt(scope.league_id), season: scope.season, homeTeamId, awayTeamId,
    homeScore: null, awayScore: null, finished: false, round: null, utcTime: game.kickoff,
    updatedAt: new Date(), rawPayload: null, fromSubscription: true
  };
  const result = verifyKnownFixture(row, page);
  if (result.cancelled || (result.started && !result.finished) ||
      (result.finished ? +result.utcTime > Date.now() || result.utcTime.toISOString().slice(0, 10) !== game.kickoff.toISOString().slice(0, 10)
        : +result.utcTime !== +game.kickoff || +game.kickoff <= Date.now()))
    throw new Error("Subscription and verified header disagree");
  const start = new Date(game.kickoff);
  start.setUTCHours(0, 0, 0, 0);
  const other = await db.coreMatch.findFirst({
    where: { leagueId: row.leagueId, season: row.season, homeTeamId, awayTeamId, cancelled: false,
      utcTime: { gte: start, lt: new Date(+start + day) } }, select: { id: true }
  });
  if (other) throw new Error("Existing match for published pair");
  return row;
}
