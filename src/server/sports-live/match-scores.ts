// @spec spec://modules/machete/FEAT-011-sports-live#data
import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import { multiplier, roundPoints, type RoundSquad } from "./impact";
import { query } from "./provider";

type MatchScore = { closed: boolean; players: Record<string, { points: number; played: number }> };
export type MatchScores = Record<string, MatchScore>;
type Match = { id: string; matchStatus: string; scheduledAt: string };
type Side = { players: { player: { id: string }; gameStat: { points: number | null; fieldMinutes: number | null } }[] };
type MatchPlayers = { home: Side; away: Side };

export async function collectMatchScores(db: PrismaClient, seasonId: string, tourId: string, now: Date) {
  const key = { seasonId, tourId };
  const existing = await db.sportsLiveRoundScore.findUnique({ where: { seasonId_tourId: key } });
  if (existing && +now - +existing.observedAt < 60_000) return;
  if (!existing) await db.sportsLiveRoundScore.createMany({ data: [{ ...key, matches: {}, observedAt: new Date(0) }], skipDuplicates: true });
  const leaseUntil = new Date(+now + 120_000);
  const claimed = await db.sportsLiveRoundScore.updateMany({ where: { ...key, observedAt: { lte: new Date(+now - 60_000) },
    OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }, data: { leaseUntil } });
  if (!claimed.count) return;
  const matches = { ...((existing?.matches ?? {}) as MatchScores) };
  const calendar = await query<{ tour: { id: string; season: { id: string }; matches: Match[] } }>(
    `tour(id:${JSON.stringify(tourId)}){id season{id} matches{id scheduledAt matchStatus}}`);
  if (calendar.tour?.season.id !== seasonId || calendar.tour.id !== tourId) throw new Error("Unmatched Sports Live tour");
  const currentIds = new Set(calendar.tour.matches.map(m => m.id));
  for (const id of Object.keys(matches)) if (!currentIds.has(id)) delete matches[id];
  const due = calendar.tour.matches.filter(m => Date.parse(m.scheduledAt) <= +now && !["CANCELLED","POSTPONED","NOT_STARTED"].includes(m.matchStatus)
    && !(matches[m.id]?.closed && m.matchStatus === "CLOSED"));
  for (let i = 0; i < due.length; i += 4) {
    const group = due.slice(i, i + 4);
    const select = "players{player{id} gameStat{points fieldMinutes}}";
    const fields = group.map((m, n) => `m${n}:matchPlayers(matchID:${JSON.stringify(m.id)}){home{${select}} away{${select}}}`).join(" ");
    const { season } = await query<{ season: Record<string, MatchPlayers | null> }>(
      `season(input:{seasonID:${JSON.stringify(seasonId)}}){${fields}}`);
    for (const [n, match] of group.entries()) {
      const row = season[`m${n}`];
      if (!row?.home.players.length || !row.away.players.length) continue;
      const players: MatchScore["players"] = {};
      for (const { player, gameStat } of [...row.home.players, ...row.away.players]) {
        if (typeof gameStat?.points !== "number" || !player?.id) continue;
        players[player.id] = { points: gameStat.points, played: Number((gameStat.fieldMinutes ?? 0) > 0 || gameStat.points !== 0) };
      }
      if (Object.values(players).some(p => p.played)) matches[match.id] = { closed: match.matchStatus === "CLOSED", players };
    }
  }
  await db.sportsLiveRoundScore.updateMany({ where: { ...key, leaseUntil }, data: {
    ...(isDeepStrictEqual(existing?.matches, matches) ? {} : { matches }), observedAt: now, leaseUntil: null
  } });
}

export function sumMatchScores(matches: MatchScores) {
  const totals = new Map<string, { points: number; played: number }>();
  for (const match of Object.values(matches)) for (const [id, player] of Object.entries(match.players)) {
    const total = totals.get(id) ?? { points: 0, played: 0 };
    total.points += player.points;
    total.played += player.played;
    totals.set(id, total);
  }
  return totals;
}

export function applyMatchScores(squad: RoundSquad, totals: ReturnType<typeof sumMatchScores>): RoundSquad {
  const picks = squad.picks.map(p => {
    const stat = p.statId && totals.get(p.statId);
    if (!stat || !stat.played || stat.played < p.played) return p;
    const weight = multiplier(p, squad, false);
    return { ...p, base: stat.points, played: stat.played, counted: weight > 0, score: weight > 0 ? stat.points * weight : stat.points };
  });
  return { ...squad, picks, points: roundPoints(picks, squad.points, false) };
}
