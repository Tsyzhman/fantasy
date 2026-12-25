/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#protocols */
import { Prisma, type PrismaClient } from "@prisma/client";
import { lockValidLease, type KhlLease } from "./lease";
import { appendRevision, appendRevisions } from "@/khl/repositories/revisions";

const statFields = ["toiSeconds", "ppToiSeconds", "pkToiSeconds", "saves", "goalsAgainst", "goals", "assists", "pimMinutes", "shotsOnGoal", "shifts", "blockedShots"] as const;
export type ProtocolInput = { playerId: string; matchId: string; clubAtMatchId: string; participationStatus: "PLAYED" | "DNP" | "UNKNOWN"; plusMinus: number | null; started: boolean | null; fullGame: boolean | null; attackZoneSeconds?: number | null } & Record<typeof statFields[number], number | null>;
async function loadSeasonMatches(tx: Prisma.TransactionClient, seasonId: string, rows: { matchId: string }[]) {
  const matches = await tx.khlMatch.findMany({
    where: { id: { in: [...new Set(rows.map(row => row.matchId))] }, seasonId },
    select: { id: true, homeId: true, awayId: true }
  });
  return new Map(matches.map(m => [m.id, m]));
}

export async function importProtocols(db: PrismaClient, input: { seasonId: string; source: string; batchId: string; observedAt: Date; availableAt: Date; rows: ProtocolInput[]; lease?: KhlLease }) {
  if (!input.rows.length || input.rows.length > 2000 || input.availableAt > input.observedAt || new Set(input.rows.map(r => `${r.matchId}:${r.playerId}`)).size !== input.rows.length) throw new Error("PROTOCOL_BATCH_INVALID");
  for (const row of input.rows) {
    if (row.attackZoneSeconds != null && (!Number.isSafeInteger(row.attackZoneSeconds) || row.attackZoneSeconds < 0 || row.toiSeconds != null && row.attackZoneSeconds > row.toiSeconds)) throw new Error("PROTOCOL_ATTACK_TIME_INVALID");
    if (statFields.some(f => row[f] !== null && (!Number.isSafeInteger(row[f]) || row[f]! < 0)) || row.plusMinus !== null && !Number.isSafeInteger(row.plusMinus) || row.toiSeconds !== null && ((row.ppToiSeconds ?? 0) + (row.pkToiSeconds ?? 0) > row.toiSeconds)) throw new Error("PROTOCOL_VALUES_INVALID");
    if (row.participationStatus === "DNP" && ((row.attackZoneSeconds ?? 0) !== 0 || statFields.some(f => row[f] !== null && row[f] !== 0))) throw new Error("DNP_STATS_CONFLICT");
  }
  return db.$transaction(async tx => {
    await lockValidLease(tx, input.lease);
    // History/calendar writers acquire contest before player facts. Use the same lock order.
    await tx.$queryRaw`SELECT id FROM khl_contests WHERE "seasonId" = ${input.seasonId} ORDER BY id FOR UPDATE`;
    const byId = await loadSeasonMatches(tx, input.seasonId, input.rows);
    for (const row of input.rows) {
      const match = byId.get(row.matchId);
      if (!match || ![match.homeId, match.awayId].includes(row.clubAtMatchId)) throw new Error("PROTOCOL_TEAM_SCOPE_INVALID");
    }
    const revisions = await appendRevisions(tx, { transitionKey: input.batchId, observedAt: input.observedAt },
      input.rows.map(row => ({
        streamId: `stats:${row.matchId}:${row.playerId}`,
        value: { ...row, source: input.source }, availableAt: input.availableAt
      })));
    let changed = 0;
    for (const [index, row] of input.rows.entries()) {
      const revision = revisions[index];
      if (revision.replayed) continue;
      const data = { ...row, observedAt: input.observedAt, availableAt: input.availableAt, sources: Object.fromEntries([...statFields, "attackZoneSeconds", "plusMinus", "started", "fullGame", "participationStatus"].map(f => [f, input.source])), revision: revision.sequence };
      await tx.khlPlayerMatchStat.upsert({ where: { matchId_playerId: { matchId: row.matchId, playerId: row.playerId } }, create: data, update: data });
      changed += Number(revision.changed);
    }
    if (changed) await tx.khlContest.updateMany({ where: { seasonId: input.seasonId }, data: { revision: { increment: 1 } } });
    return { changed };
  }, { timeout: 60000 });
}

export async function importXg(db: PrismaClient, input: { seasonId: string; source: string; definitionVersion: string; batchId: string; observedAt: Date; availableAt: Date; rows: { matchId: string; playerId: string | null; teamId: string | null; metric: string; strength: string; value: number | null }[] }) {
  if (!input.rows.length || input.rows.length > 2000 || !input.definitionVersion || input.availableAt > input.observedAt) throw new Error("XG_BATCH_INVALID");
  return db.$transaction(async tx => {
    const keys = new Set<string>();
    const matches = await loadSeasonMatches(tx, input.seasonId, input.rows);
    const observations = input.rows.map(row => {
      if (Number(!!row.playerId) + Number(!!row.teamId) !== 1 || row.value !== null && (!Number.isFinite(row.value) || row.value < 0) || !["ixG", "xGF", "xGA"].includes(row.metric) || !["ALL", "EV", "PP", "PK"].includes(row.strength)) throw new Error("XG_ROW_INVALID");
      const key = `xg:${input.source}:${input.definitionVersion}:${row.matchId}:${row.playerId ?? row.teamId}:${row.metric}:${row.strength}`;
      if (keys.has(key)) throw new Error("XG_DUPLICATE");
      keys.add(key);
      const match = matches.get(row.matchId);
      if (!match || (row.teamId && ![match.homeId, match.awayId].includes(row.teamId))) throw new Error("XG_TEAM_SCOPE_INVALID");
      return { streamId: key, value: row, availableAt: input.availableAt };
    });
    const revisions = await appendRevisions(tx, { transitionKey: input.batchId, observedAt: input.observedAt }, observations);
    const data = input.rows.flatMap((row, i) => revisions[i].changed ? [{
      ...row, source: input.source, definitionVersion: input.definitionVersion,
      revision: revisions[i].sequence, observedAt: input.observedAt, availableAt: input.availableAt
    }] : []);
    if (data.length) {
      await tx.khlXgObservation.createMany({ data });
      await tx.khlContest.updateMany({ where: { seasonId: input.seasonId }, data: { revision: { increment: 1 } } });
    }
    return { changed: data.length };
  }, { timeout: 60000 });
}

export async function recordAvailability(db: PrismaClient, input: { playerId: string; field: "injury" | "ppRole" | "pkRole" | "line" | "starter"; value: Prisma.InputJsonValue; quality: "FACT" | "ESTIMATE" | "UNKNOWN"; source: string; observedAt: Date; expiresAt: Date; transitionKey: string }) {
  if (input.expiresAt <= input.observedAt) throw new Error("AVAILABILITY_EXPIRY_INVALID");
  return db.$transaction(async tx => {
    const revision = await appendRevision(tx, { streamId: `availability:${input.playerId}:${input.field}:${input.source}`, transitionKey: input.transitionKey, value: { value: input.value, quality: input.quality, expiresAt: input.expiresAt.toISOString() }, observedAt: input.observedAt });
    if (!revision.changed) return revision;
    const { transitionKey: _key, ...data } = input;
    await tx.khlAvailabilityObservation.create({ data: { ...data, revision: revision.sequence } });
    await tx.khlContest.updateMany({ where: { players: { some: { playerId: input.playerId } } }, data: { revision: { increment: 1 } } });
    return revision;
  });
}

export async function setMembership(db: PrismaClient, input: { seasonId: string; playerId: string; teamId: string; startsAt: Date; source: string; observedAt: Date }) {
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM khl_players WHERE id = ${input.playerId} FOR UPDATE`;
    const existing = await tx.khlRosterMembership.findUnique({ where: { seasonId_playerId_startsAt: { seasonId: input.seasonId, playerId: input.playerId, startsAt: input.startsAt } } });
    if (existing) { if (existing.teamId !== input.teamId) throw new Error("MEMBERSHIP_CONFLICT"); return existing; }
    const next = await tx.khlRosterMembership.findFirst({ where: { seasonId: input.seasonId, playerId: input.playerId, startsAt: { gt: input.startsAt } }, orderBy: { startsAt: "asc" } });
    await tx.khlRosterMembership.updateMany({ where: { seasonId: input.seasonId, playerId: input.playerId, startsAt: { lt: input.startsAt }, OR: [{ endsAt: null }, { endsAt: { gt: input.startsAt } }] }, data: { endsAt: input.startsAt } });
    const membership = await tx.khlRosterMembership.create({ data: { ...input, endsAt: next?.startsAt ?? null } });
    await tx.khlContest.updateMany({ where: { seasonId: input.seasonId }, data: { revision: { increment: 1 } } });
    return membership;
  });
}
