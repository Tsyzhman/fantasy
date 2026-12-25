// @spec spec://modules/machete/FEAT-011-sports-live#source
import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient, type SportsLiveCohort } from "@prisma/client";
import { SportsRuGraphqlHttpError } from "@/lib/providers/sports-ru-fantasy";
import { createLogger } from "@/lib/logger";
import { neighbourTarget, neighbours, query, readBatch, readTeams, selectRounds, type Team } from "./provider";
import { collectMatchScores } from "./match-scores";
import type { RoundSquad } from "./impact";

const log = createLogger("sports-live");
const minute = 60_000;

async function freezeNeighbours(db: PrismaClient, team: Team, profileId: string, rounds: NonNullable<ReturnType<typeof selectRounds>>) {
  const { tour, previous } = rounds;
  const key = { squadId: team.id, seasonId: team.season.id, tourId: tour.id };
  const existing = await db.sportsLiveCohort.findUnique({ where: { seasonId_tourId_squadId: key } });
  const info = team.seasonScoreInfo;
  const hasRank = info && info.place >= 1 && info.place <= info.totalPlaces;
  const frozen = existing?.windowTotal != null;
  if (frozen && (existing.settled || existing.peers.length === existing.target)) return;
  if (!hasRank && existing) return;
  const windowTotal = existing?.windowTotal ?? (hasRank ? info.totalPlaces : null);
  const rank = (frozen && existing.rank) || (hasRank ? info.place : null);
  const target = neighbourTarget(windowTotal ?? 0);
  const found = rank && windowTotal ? await neighbours(team, rank, windowTotal) : [];
  if (target && !found.length && existing) return;
  const peers = [...new Set([...(frozen ? existing.peers : []), ...found])].slice(0, target);
  const values = { peers, target, windowTotal, rank, delta: info?.placeDiff ?? null };
  if (!existing) {
    await db.sportsLiveCohort.createMany({ data: [{ ...key, ...values, profileId, startsAt: new Date(tour.startedAt),
      previousId: previous?.id ?? null, tourName: tour.name, squadSize: team.season.info.constraints.totalPlayersCount }], skipDuplicates: true });
  } else if (!frozen || peers.length > existing.peers.length) {
    await db.sportsLiveCohort.updateMany({ where: { ...key, peers: { equals: existing.peers }, windowTotal: existing.windowTotal },
      data: { ...values, settled: false, retryAt: null, lineupCursor: 0 } });
  }
}

async function collectLineups(db: PrismaClient, cohort: SportsLiveCohort, finished: boolean, now: Date) {
  const { seasonId, tourId, squadId, squadSize, previousId } = cohort;
  const scope = { seasonId, tourId };
  const ids = [squadId, ...cohort.peers];
  const saved = await db.sportsLiveLineup.findMany({ where: { ...scope, squadId: { in: ids } },
    select: { squadId: true, final: true, observedAt: true } });
  const fresh = new Set(saved.filter(s => s.final || (!finished && +now - +s.observedAt < 10 * minute)).map(s => s.squadId));
  const observed = new Map(saved.map(row => [row.squadId, +row.observedAt]));
  const start = cohort.lineupCursor % ids.length;
  const rotated = ids.slice(start).concat(ids.slice(0, start));
  const stale = rotated.filter(id => !fresh.has(id)).sort((a,b) => (observed.get(a) ?? 0) - (observed.get(b) ?? 0));
  const due = stale.slice(0, 50);
  if (stale.length > due.length) {
    // Advance before the network call so an unavailable batch cannot starve the rest.
    const lineupCursor = (ids.indexOf(due[due.length - 1]) + 1) % ids.length;
    await db.sportsLiveCohort.updateMany({ where: { ...scope, squadId, lineupCursor: cohort.lineupCursor }, data: { lineupCursor } });
  }
  for (let offset = 0; offset < due.length; offset += 5) {
    const batch = await readBatch(seasonId, squadSize, { id: tourId, status: finished ? "FINISHED" : "IN_PROGRESS" }, previousId, due.slice(offset, offset + 5));
    const rows = batch.filter((s): s is RoundSquad => !!s).map(data => ({
      ...scope, squadId: data.id, observedAt: now, final: finished && data.officialPoints != null, data
    }));
    if (!rows.length) continue;
    await saveLiveLineups(db, rows);
  }
  if (!finished) return;
  const count = await db.sportsLiveLineup.count({ where: { ...scope, squadId: { in: ids }, final: true } });
  if (count === ids.length && cohort.peers.length === cohort.target && cohort.rank !== null) {
    const own = await db.sportsLiveLineup.findUniqueOrThrow({ where: { seasonId_tourId_squadId: { ...scope, squadId } } });
    const data = own.data as unknown as RoundSquad;
    await db.sportsLiveCohort.update({ where: { seasonId_tourId_squadId: { ...scope, squadId } },
      data: { settled: true, retryAt: null, rank: data.finalRank ?? cohort.rank, delta: data.finalDelta ?? cohort.delta } });
  } else {
    await db.sportsLiveCohort.updateMany({ where: { ...scope, squadId, settled: false }, data: { retryAt: new Date(+now + (stale.length > due.length ? minute : 60 * minute)) } });
  }
}

// A newly linked profile is also discovered here when linked by an older client.
export async function registerLinkedProfiles(db: PrismaClient) {
  await db.$executeRaw`INSERT INTO sports_live_profiles (id, "dueAt")
    SELECT DISTINCT p.provider_user_id, TIMESTAMP '1970-01-01' FROM user_external_profiles p
    JOIN "User" u ON u.id = p.user_id WHERE p.provider = 'SPORTS_RU' AND u."isActive"
    ON CONFLICT DO NOTHING`;
}

export async function collectNextProfile(db: PrismaClient, now = new Date()) {
  const lease = randomUUID();
  const claimed = await db.$queryRaw<{ id: string }[]>`WITH due AS (
    SELECT l.id FROM sports_live_profiles l WHERE l."dueAt" <= (${now}::timestamptz AT TIME ZONE 'UTC') AND EXISTS (
      SELECT 1 FROM user_external_profiles p JOIN "User" u ON u.id = p.user_id
      WHERE p.provider = 'SPORTS_RU' AND p.provider_user_id = l.id AND u."isActive")
    ORDER BY l."dueAt", l.id LIMIT 1 FOR UPDATE SKIP LOCKED)
    UPDATE sports_live_profiles l SET lease = ${lease}, "dueAt" = (${new Date(+now + 5 * minute)}::timestamptz AT TIME ZONE 'UTC')
    FROM due WHERE l.id = due.id RETURNING l.id`;
  if (!claimed.length) return false;
  const id = claimed[0].id;
  let delay = minute;
  let failed = false;
  try {
    const teams = await readTeams(id);
    const savedProfile = await db.sportsLiveProfile.findUniqueOrThrow({ where: { id } });
    const activeIds = new Set(teams.map(team => team.id));
    const previousTeams = (savedProfile.teams ?? []) as unknown as Team[];
    const retired = previousTeams.filter(team => !activeIds.has(team.id));
    const history = retired.length ? await db.sportsLiveCohort.findMany({
      where: { profileId: id, squadId: { in: retired.map(team => team.id) } }, distinct: ["squadId"], select: { squadId: true }
    }) : [];
    const retained = new Set(history.map(row => row.squadId));
    const archived = retired.filter(team => retained.has(team.id)).map(team => ({
      ...team, archived: true, season: { ...team.season, tours: [] }
    }));
    const published = await db.sportsLiveProfile.updateMany({ where: { id, lease }, data: { teams: [...teams, ...archived], checkedAt: now } });
    if (!published.count) return true;
    const knownStatus = new Map<string,string>();
    let live = false;
    for (const team of teams) {
      for (const t of team.season.tours) knownStatus.set(team.season.id + ":" + t.id, t.status);
      const rounds = selectRounds(team.season.tours, +now);
      if (!rounds) continue;
      live ||= rounds.tour.status === "IN_PROGRESS";
      try {
        await freezeNeighbours(db, team, id, rounds);
      } catch (error) {
        if (error instanceof SportsRuGraphqlHttpError && error.status === 429) throw error;
        failed = true;
        log.warn("Sports Live neighbour discovery failed.", { error });
      }
    }
    const pending = await db.sportsLiveCohort.findMany({ where: { profileId: id, settled: false, OR: [{ retryAt: null }, { retryAt: { lte: now } }] }, orderBy: { startsAt: "desc" } });
    for (const cohort of pending) {
      const owned = await db.sportsLiveProfile.updateMany({ where: { id, lease }, data: { dueAt: new Date(Date.now() + 5 * minute) } });
      if (!owned.count) return true;
      try {
        const status = knownStatus.get(cohort.seasonId + ":" + cohort.tourId) ??
          (await query<{ tour: { status: string } }>(`tour(id:${JSON.stringify(cohort.tourId)}){status}`)).tour.status;
        if (status !== "IN_PROGRESS" && status !== "FINISHED") continue;
        await collectLineups(db, cohort, status === "FINISHED", now);
        if (status === "IN_PROGRESS") await collectMatchScores(db, cohort.seasonId, cohort.tourId, now);
      } catch (error) {
        if (error instanceof SportsRuGraphqlHttpError && error.status === 429) throw error;
        failed = true;
        log.warn("Sports Live round will be retried.", { error });
      }
    }
    if (!live && !failed) delay = 5 * minute;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await db.sportsLiveProfile.updateMany({ where: { id, lease }, data: { lease: null, lastErrorAt: failed ? now : null, dueAt: new Date(Date.now() + delay) } });
  }
  return true;
}

/** A single atomic statement per provider batch. A verified final row is immutable.
 * @spec spec://modules/machete/FEAT-011-sports-live#data */
export async function saveLiveLineups(db: PrismaClient, rows: {
  seasonId: string; tourId: string; squadId: string; observedAt: Date; final: boolean; data: RoundSquad
}[]) {
  // A repeated provider ID can otherwise hit the same conflict target twice.
  const unique = new Map<string, typeof rows[number]>();
  for (const row of rows) {
    const key = JSON.stringify([row.seasonId, row.tourId, row.squadId]);
    if (!unique.has(key)) unique.set(key, row);
  }
  if (!unique.size) return;
  const values = [...unique.values()].map(row => Prisma.sql`(
    ${row.seasonId}, ${row.tourId}, ${row.squadId}, ${row.observedAt.toISOString()}::timestamp, ${row.final}, ${JSON.stringify(row.data)}::jsonb
  )`);
  await db.$executeRaw`
    INSERT INTO sports_live_lineups AS current_row ("seasonId", "tourId", "squadId", "observedAt", final, data)
    VALUES ${Prisma.join(values)}
    ON CONFLICT ("seasonId", "tourId", "squadId") DO UPDATE SET
      "observedAt" = excluded."observedAt", final = excluded.final,
      data = CASE WHEN current_row.data = excluded.data THEN current_row.data ELSE excluded.data END
    WHERE NOT current_row.final AND current_row."observedAt" < excluded."observedAt"`;
}
