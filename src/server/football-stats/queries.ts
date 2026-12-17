/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
import type { Prisma } from "@prisma/client";
import { FOTMOB_SOURCE } from "@/core_data/models";
import type { PlayerDetail } from "@/core_data/player-detail";
import { apiError } from "@/lib/api-handler";
import { prisma } from "@/lib/db";
import { restoreDetail } from "./history";
import { playerMetrics, sheetTeamValues } from "./metrics";

const maxId = BigInt(Number.MAX_SAFE_INTEGER);
const visible = {
  source: FOTMOB_SOURCE, id: { gt: 0n, lte: maxId },
  OR: [{ status: null }, { status: { not: "DUPLICATE_FIXTURE" } }]
} satisfies Prisma.CoreMatchWhereInput;
const clubs = { select: { id: true, name: true } };
const goalFields = { teamId: true, isGoal: true, isOwnGoal: true };
const fixture = {
  id: true, leagueId: true, season: true, round: true, status: true, utcTime: true, matchDate: true,
  started: true, finished: true, cancelled: true, updatedAt: true, homeScore: true, awayScore: true,
  homeTeamId: true, awayTeamId: true, homeTeam: clubs, awayTeam: clubs,
  teamStats: { select: { teamId: true, goals: true } },
  events: { where: { isGoal: true }, select: goalFields },
  playerDetail: { select: { finished: true, round: true, fetchedAt: true } },
  _count: { select: { playerStats: true } }
} satisfies Prisma.CoreMatchSelect;
const participant = {
  playerId: { gt: 0n, lte: maxId }, player: { source: FOTMOB_SOURCE }
} satisfies Prisma.MatchPlayerStatWhereInput;

function protocol(playerId?: bigint) {
  return {
    ...fixture,
    playerDetail: true,
    rawPayload: { select: { source: true, payloadHash: true } },
    playerStats: {
      where: { ...participant, ...(playerId ? { playerId } : {}) },
      orderBy: [{ teamId: "asc" }, { playerId: "asc" }],
      include: { player: { select: { name: true, rawRef: true } } }
    },
    teamStats: { select: { teamId: true, goals: true, xg: true, xa: true } },
    events: {
      where: { OR: [{ isCard: true }, { isGoal: true }] },
      select: { ...goalFields, isCard: true, playerId: true, eventSubtype: true }
    },
    shots: {
      where: { playerId }, orderBy: [{ minute: "asc" }, { addedTime: "asc" }, { id: "asc" }],
      select: {
        playerId: true, minute: true, addedTime: true, x: true, y: true, normalizedX: true, normalizedY: true,
        eventType: true, shotType: true, bodyPart: true, situation: true, isGoal: true, isOnTarget: true,
        isBlocked: true, isBigChance: true, xg: true, xgot: true
      }
    }
  } satisfies Prisma.CoreMatchSelect;
}

type CalendarRow = Prisma.CoreMatchGetPayload<{ select: typeof fixture }>;
type Match = Prisma.CoreMatchGetPayload<{ select: ReturnType<typeof protocol> }>;
type Input = Record<string, unknown>;

function id(value: unknown) {
  if (typeof value !== "string" || !/^[1-9]\d{0,15}$/.test(value) || BigInt(value) > maxId) {
    throw apiError("INVALID_ARGUMENTS", "Expected a positive FotMob ID.", 400);
  }
  return BigInt(value);
}

function missing(what: string): never {
  throw apiError("NOT_FOUND", what + " not found.", 404);
}

function club(row: CalendarRow["homeTeam"], score: number | null) {
  return row ? { teamId: row.id > 0n && row.id <= maxId ? Number(row.id) : null, name: row.name, score } : null;
}

// Some archived fixtures only retain the final score on their two team
// records. Both the calendar and protocol verification use the same result.
/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
function fixtureScore(row: CalendarRow) {
  const saved = { homeScore: row.homeScore, awayScore: row.awayScore };
  if (!row.finished || (row.homeScore !== null && row.awayScore !== null)) return saved;
  const home = row.teamStats.find(s => s.teamId === row.homeTeamId)?.goals;
  const away = row.teamStats.find(s => s.teamId === row.awayTeamId)?.goals;
  if (home == null || away == null) return saved;
  const goals = row.events.filter(event => event.isGoal);
  const atHome = goals.filter(event => event.teamId === row.homeTeamId);
  const atAway = goals.filter(event => event.teamId === row.awayTeamId);
  if (goals.length && (home !== atHome.length || away !== atAway.length)) {
    // Older shot-based totals credit an own goal to the shooter's club.
    // Use the awarded sides only if this explains the exact discrepancy.
    const change = atHome.filter(e => e.isOwnGoal).length - atAway.filter(e => e.isOwnGoal).length;
    if (atHome.length + atAway.length !== goals.length ||
        home + change !== atHome.length || away - change !== atAway.length) return saved;
    return { homeScore: saved.homeScore ?? atHome.length, awayScore: saved.awayScore ?? atAway.length };
  }
  return { homeScore: saved.homeScore ?? home, awayScore: saved.awayScore ?? away };
}

function calendarEntry(row: CalendarRow) {
  const detail = row.playerDetail?.finished === row.finished ? row.playerDetail : null;
  const { homeScore, awayScore } = fixtureScore(row);
  const round = row.round || detail?.round || null;
  return {
    matchId: Number(row.id), leagueId: row.leagueId === null ? null : Number(row.leagueId), season: row.season,
    round, roundNumber: round && /^\d{1,8}$/.test(round) ? Number(round) : null,
    kickoffUtc: (row.utcTime ?? row.matchDate)?.toISOString() ?? null,
    homeTeam: club(row.homeTeam, homeScore), awayTeam: club(row.awayTeam, awayScore),
    status: row.status || (row.cancelled ? "CANCELLED" : row.finished ? "FINISHED" : row.started ? "LIVE" : "SCHEDULED"),
    started: row.started, finished: row.finished, cancelled: row.cancelled,
    hasPlayerStats: row._count.playerStats > 0, hasDetailedStats: Boolean(detail),
    updatedAt: row.updatedAt.toISOString(), detailFetchedAt: detail?.fetchedAt.toISOString() ?? null
  };
}

function matchResult(row: Match) {
  const match = calendarEntry(row);
  const details = match.hasDetailedStats ? row.playerDetail?.players as Record<string, PlayerDetail> : undefined;
  const teamValues = sheetTeamValues(details);
  const cards = row.events.filter(event => event.isCard);
  const players = row.playerStats.flatMap(stat => {
    const key = String(stat.playerId);
    if (stat.player.rawRef !== null && stat.player.rawRef !== key) return [];
    const isHome = stat.teamId !== null && stat.teamId === row.homeTeamId;
    const isAway = stat.teamId !== null && stat.teamId === row.awayTeamId;
    if (stat.teamId !== null && !isHome && !isAway) return [];
    const team = isHome ? match.homeTeam : isAway ? match.awayTeam : null;
    const detail = details?.[key]?.teamId === String(stat.teamId) ? details[key] : undefined;
    const teamStats = teamValues.get(String(stat.teamId));
    return [{
      matchId: match.matchId, playerId: Number(stat.playerId), optaId: detail?.optaId ?? null,
      name: stat.player.name, teamId: team?.teamId ?? null, team: team?.name ?? null,
      isHome: team ? isHome : null, started: stat.started, position: stat.position, shirtNumber: stat.shirtNumber,
      isGoalkeeper: detail?.isGoalkeeper ?? null, substitutedIn: stat.substitutedIn, substitutedOut: stat.substitutedOut,
      stats: playerMetrics(stat, detail, teamStats, cards),
      rawStats: detail?.stats ?? null,
      shots: row.shots.filter(shot => shot.playerId === stat.playerId).map(({ playerId: _id, ...shot }) => shot)
    }];
  });
  const coverage = !players.length ? "none" : !details ? "basic"
    : players.every(player => player.rawStats !== null) ? "detailed" : "partial";
  const teamStats = row.teamStats.flatMap(team =>
    team.teamId > 0n && team.teamId <= maxId ? [{ teamId: Number(team.teamId), xg: team.xg, xa: team.xa }] : []);
  return { match, coverage, teamStats, players };
}

/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
export async function listLeagues() {
  const rows = await prisma.coreLeague.findMany({
    where: { source: FOTMOB_SOURCE, id: { gt: 0n, lte: maxId }, seasons: { some: { source: FOTMOB_SOURCE } } },
    orderBy: { id: "asc" },
    select: { id: true, name: true, country: true, seasons: {
      where: { source: FOTMOB_SOURCE }, select: { season: true, isCurrent: true }, orderBy: { season: "desc" }
    } }
  });
  return { leagues: rows.map(({ id, ...league }) => ({ leagueId: Number(id), ...league })) };
}

async function scope(input: Input) {
  const leagueId = id(input.leagueId);
  const seasons = await prisma.leagueSeason.findMany({
    where: { leagueId, source: FOTMOB_SOURCE, ...(input.season ? { season: String(input.season) } : { isCurrent: true }) },
    select: { season: true, league: { select: { name: true, country: true } } }, take: 2
  });
  if (!seasons.length) missing("League season");
  if (seasons.length !== 1) throw apiError("AMBIGUOUS_SEASON", "Specify a season.", 400);
  const [{ season, league }] = seasons;
  const where: Prisma.CoreMatchWhereInput = { ...visible, season, leagueId };
  if (input.round) {
    const round = String(input.round);
    where.AND = { OR: [{ round }, { round: null, playerDetail: { is: { round } } }] };
  }
  return { where, meta: { leagueId: Number(leagueId), ...league, season } };
}

/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
export async function calendar(input: Input) {
  const { where, meta } = await scope(input);
  const rows = await prisma.coreMatch.findMany({
    where, select: fixture, orderBy: [{ utcTime: "asc" }, { id: "asc" }], take: 2001
  });
  if (rows.length > 2000) throw apiError("TOO_MANY_MATCHES", "Select a single round.", 400);
  return { ...meta, matches: rows.map(calendarEntry) };
}

/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
export async function singleMatch(input: Input) {
  const row = await prisma.coreMatch.findFirst({ where: { ...visible, id: id(input.matchId) }, select: protocol() });
  if (!row) missing("Match");
  if (!row.playerDetail?.finished && row.finished && !row.cancelled) {
    row.playerDetail = await restoreDetail({ ...row, ...fixtureScore(row) });
  }
  return matchResult(row);
}

/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
export async function statsPage(input: Input) {
  const { where, meta } = await scope(input);
  const playerId = input.playerId === undefined ? undefined : id(input.playerId);
  const cursor = input.cursor === undefined ? 0n : id(input.cursor);
  const limit = Number(input.limit ?? 20);
  const rows = await prisma.coreMatch.findMany({
    where: { ...where, id: { gt: cursor, lte: maxId },
      playerStats: { some: playerId ? { ...participant, playerId } : participant } },
    orderBy: { id: "asc" }, select: protocol(playerId), take: limit + 1
  });
  const nextCursor = rows.length > limit ? String(rows[limit - 1].id) : null;
  return { ...meta, nextCursor, matches: rows.slice(0, limit).map(matchResult) };
}
