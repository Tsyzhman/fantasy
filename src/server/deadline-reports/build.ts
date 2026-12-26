import { applySquadXi } from "@/machete/squad-xi";
import { loadSquadXi } from "@/machete/squad-xi-read";
import type { Prisma, PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import {
  loadFantasyPlayerPoolSnapshotPlayers,
  parseFantasyPlayerPoolSnapshotMetadata,
  userCanUseCurrentXiFantasyPlayerPoolSnapshot
} from "@/machete/fantasy-player-pool-snapshots";
import { defaultFantasyHistorySettings, fantasyHistorySettingsKey } from "@/machete/squad-history-settings";
import { fantasyProviderRoundKey } from "@/machete/squad_planner";
import { classifyDeadlinePlayers, type DeadlinePlayerSignalInput } from "./classifier";
import { DEADLINE_DELIVERY_HOUR, deadlineClock, moscowDateKey, moscowDateTimeToUtc } from "./config";
import { renderDeadlineReport, type DeadlineFixtureLine, type DeadlinePopularitySection } from "./renderer";
import { fplDeadlineInputs } from "./fpl";
import { deadlineTag } from "./tags";
import { deadlineXiSignal, type DeadlineXiFixture } from "./xi";
import { lockDeadlinePublication, type ClaimedStageJob } from "./publication";

/**
 * @spec spec://modules/telegram/INFRA-005-deadline-pipeline#pipeline
 * @spec spec://modules/telegram/FEAT-007-deadline-assistant#squad-source
 * @spec spec://modules/telegram/FEAT-007-deadline-assistant#signals
 */
export interface BuildReportsResult {
  built: number;
  skipped: number;
  degraded: number;
  outboxParts: number;
}

interface SquadBasePlayer {
  playerId: string;
  isStarter: boolean;
  isCaptain: boolean;
  isViceCaptain: boolean;
  sourceName: string | null;
}

function numericPlayerId(value: string): bigint | null {
  if (!/^\d+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

/**
 * @spec spec://modules/telegram/INFRA-005-deadline-pipeline#pipeline
 * @spec spec://modules/telegram/FEAT-007-deadline-assistant#message
 */
export async function buildCampaignReports(
  prisma: PrismaClient,
  input: { campaignId: string; now?: Date; maxSubscriptions?: number; stageJob?: ClaimedStageJob; clock?: () => Date }
): Promise<BuildReportsResult> {
  const clock = input.clock ?? deadlineClock(input.now);
  const now = clock();
  const result: BuildReportsResult = { built: 0, skipped: 0, degraded: 0, outboxParts: 0 };
  const campaign = await prisma.deadlineCampaign.findUnique({ where: { id: input.campaignId } });
  if (!campaign || !["PLANNED", "ACTIVE", "BUILT", "DELIVERING"].includes(campaign.status)
    || (input.stageJob && campaign.inputVersion !== input.stageJob.inputVersion)) return result;
  const contest = await prisma.fantasyContest.findUnique({
    where: { id: campaign.contestId },
    select: { id: true, name: true, leagueId: true, season: true, provider: true }
  });
  if (!contest || contest.provider !== campaign.provider || contest.season !== campaign.season ||
    !["FPL", "SPORTS_RU"].includes(contest.provider)) return result;
  const round = await prisma.fantasyProviderRound.findFirst({
    where: { contestId: contest.id, provider: contest.provider, providerRoundId: campaign.providerRoundId },
    select: { id: true, providerRoundId: true, ordinal: true, name: true }
  });
  const roundKey = round ? fantasyProviderRoundKey(contest.provider, round.ordinal, round.providerRoundId) : null;
  const numberedRound = /^(?:(\d+)\s+тур|тур\s+(\d+))$/i.exec(round?.name.trim() ?? "");
  const sportsRoundNumber = numberedRound?.[1] ?? numberedRound?.[2];
  const tag = contest.provider === "FPL" ? `#FPL${round?.ordinal ?? ""}` : deadlineTag(contest.name, sportsRoundNumber ? Number(sportsRoundNumber) : round?.ordinal ?? null, contest.leagueId);
  if (!tag) return result;

  const fixtures = round
    ? await prisma.fantasyProviderFixture.findMany({
        where: { contestId: contest.id, provider: contest.provider, roundId: round.id },
        orderBy: [{ kickoffAt: "asc" }, { providerFixtureId: "asc" }],
        select: {
          id: true,
          homeTeamId: true,
          awayTeamId: true,
          providerHomeTeamName: true,
          providerAwayTeamName: true,
          kickoffAt: true,
          status: true,
          mappingStatus: true,
          matchId: true,
          homeTeam: { select: { name: true } },
          awayTeam: { select: { name: true } }
        }
      })
    : [];
  const scheduleKnown = fixtures.length > 0 && fixtures.every((fixture) => fixture.kickoffAt != null);
  const scheduleComplete = scheduleKnown && fixtures.every((fixture) => fixture.homeTeamId != null && fixture.awayTeamId != null && fixture.mappingStatus !== "UNMATCHED");
  const fixtureLines: DeadlineFixtureLine[] = fixtures.map((fixture) => ({
    home: fixture.homeTeam?.name ?? fixture.providerHomeTeamName ?? "?",
    away: fixture.awayTeam?.name ?? fixture.providerAwayTeamName ?? "?",
    kickoffAt: fixture.kickoffAt,
    status: fixture.status
  }));
  const fixturesByTeam = new Map<string, number>();
  for (const fixture of fixtures) {
    if (fixture.homeTeamId != null) fixturesByTeam.set(String(fixture.homeTeamId), (fixturesByTeam.get(String(fixture.homeTeamId)) ?? 0) + 1);
    if (fixture.awayTeamId != null) fixturesByTeam.set(String(fixture.awayTeamId), (fixturesByTeam.get(String(fixture.awayTeamId)) ?? 0) + 1);
  }

  const popularitySnapshots = await prisma.sportsTrendSnapshot.findMany({
    where: {
      contestId: contest.id,
      category: { in: ["BUYS", "SELLS"] },
      status: "READY",
      ...(round ? { OR: [{ providerRoundId: round.providerRoundId }, { providerRoundId: null }] } : { providerRoundId: null })
    },
    orderBy: { observedAt: "desc" },
    take: 12,
    select: {
      category: true,
      sectionKey: true,
      providerRoundId: true,
      sourcePublishedAt: true,
      source: { select: { canonicalUrl: true } },
      entries: {
        orderBy: { sourceRank: "asc" },
        take: 10,
        select: { sourceRank: true, sourceName: true, sourceTeam: true, valueText: true }
      }
    }
  });
  const bestByKey = new Map<string, (typeof popularitySnapshots)[number]>();
  for (const snapshot of popularitySnapshots) {
    const key = `${snapshot.category}:${snapshot.sectionKey}`;
    const current = bestByKey.get(key);
    const matchesTargetRound = snapshot.providerRoundId != null && snapshot.providerRoundId === round?.providerRoundId;
    const currentMatchesTargetRound = current?.providerRoundId != null && current.providerRoundId === round?.providerRoundId;
    if (!current || (matchesTargetRound && !currentMatchesTargetRound)) bestByKey.set(key, snapshot);
  }
  const toPopularitySection = (snapshot: (typeof popularitySnapshots)[number], kind: DeadlinePopularitySection["kind"]): DeadlinePopularitySection => ({
    kind,
    entries: snapshot.entries.map((entry) => ({ rank: entry.sourceRank, name: entry.sourceName, team: entry.sourceTeam, valueText: entry.valueText })),
    sourceUrl: snapshot.source?.canonicalUrl ?? null,
    sourcePublishedAt: snapshot.sourcePublishedAt?.toISOString() ?? null
  });
  const popularitySections: DeadlinePopularitySection[] = [];
  // The message shows the official Sports transfer list only; ownership-delta sections stay in the database.
  const official = bestByKey.get("BUYS:TRANSFERS_OFFICIAL") ?? bestByKey.get("SELLS:TRANSFERS_OFFICIAL");
  if (official && official.entries.length > 0) popularitySections.push(toPopularitySection(official, "TRANSFERS_OFFICIAL"));
  for (const [key, snapshot] of bestByKey) {
    if (key.endsWith(":TRANSFERS_OFFICIAL") || key.endsWith(":TRANSFERS_GAIN") || key.endsWith(":TRANSFERS_DROP")) continue;
    if (snapshot.entries.length === 0) continue;
    popularitySections.push(toPopularitySection(snapshot, snapshot.category === "SELLS" ? "SELLS" : "BUYS"));
  }

  const subscriptions = await prisma.telegramSubscription.findMany({
    where: { contestId: contest.id, season: campaign.season, enabled: true, link: { state: "ACTIVE", consentAt: { not: null } } },
    include: { link: true },
    take: input.maxSubscriptions ?? 500
  });
  const deliveryOpen = moscowDateTimeToUtc({
    ...datePartsFromKey(campaign.reportDate ?? moscowDateKey(now)),
    hour: DEADLINE_DELIVERY_HOUR,
    minute: 0
  });

  const fpl = contest.provider === "FPL" ? await fplDeadlineInputs(prisma, contest.id, now) : null;
  for (const subscription of subscriptions) {
    try {
      const built = await buildOneReport(prisma, {
        campaign,
        contest,
        roundKey,
        roundLabel: round?.name ?? (round ? `Тур ${round.ordinal}` : null),
        tag,
        fixturesByTeam,
        fixtureLines,
        xiFixtures: fixtures.map((fixture) => ({
          homeTeamId: fixture.homeTeamId == null ? null : String(fixture.homeTeamId),
          awayTeamId: fixture.awayTeamId == null ? null : String(fixture.awayTeamId),
          kickoffAt: fixture.kickoffAt
        })),
        scheduleKnown,
        scheduleComplete,
        popularitySections,
        subscription,
        fplSnapshot: fpl?.ready.get(subscription.id),
        deliveryOpen,
        now,
        stageJob: input.stageJob,
        clock
      });
      if (built) {
        result.built += 1;
        result.outboxParts += built.parts;
        if (built.degraded) result.degraded += 1;
      } else {
        result.skipped += 1;
      }
    } catch {
      result.skipped += 1;
    }
  }
  return result;
}

function datePartsFromKey(dateKey: string): { year: number; month: number; day: number } {
  const [year, month, day] = dateKey.split("-").map(Number);
  return { year: year ?? 2000, month: month ?? 1, day: day ?? 1 };
}

/** @spec spec://modules/telegram/FEAT-007-deadline-assistant#message */
async function buildOneReport(
  prisma: PrismaClient,
  input: {
    campaign: { id: string; contestId: string; season: string; providerRoundId: string; reportDate: string | null; deadlineAt: Date | null; inputVersion: number };
    contest: { id: string; name: string; leagueId: bigint; season: string; provider: string };
    roundKey: string | null;
    roundLabel: string | null;
    tag: string;
    fixturesByTeam: Map<string, number>;
    fixtureLines: DeadlineFixtureLine[];
    xiFixtures: DeadlineXiFixture[];
    scheduleKnown: boolean;
    scheduleComplete: boolean;
    popularitySections: DeadlinePopularitySection[];
    subscription: {
      id: string;
      linkId: string;
      userId: string;
      squadId: string | null;
      sourcePreference: string;
      updatedAt: Date;
      link: { linkVersion: number };
    };
    fplSnapshot?: { entry: string; gameweek: number; players: Omit<SquadBasePlayer, "sourceName">[]; importedAt: Date };
    deliveryOpen: Date;
    now: Date;
    stageJob?: ClaimedStageJob;
    clock: () => Date;
  }
): Promise<{ parts: number; degraded: boolean } | null> {
  const degradedNotes: string[] = [];
  let sourcePlayers: SquadBasePlayer[] = [];
  const sourceKind = input.subscription.sourcePreference === "SITE_SAVED" ? "SITE_SAVED"
    : input.contest.provider === "FPL" ? "FPL_PUBLISHED" : "SPORTS_PUBLISHED";
  let tourLabel: string | null = null;

  if (sourceKind === "SITE_SAVED") {
    const squad = await prisma.userFantasySquad.findFirst({
      where: { id: input.subscription.squadId ?? undefined, userId: input.subscription.userId, contestId: input.contest.id,
        provider: input.contest.provider, season: input.contest.season, leagueId: input.contest.leagueId },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }]
    });
    if (!squad) {
      degradedNotes.push("сохранённый состав Scout не найден");
    } else {
      const rows = await prisma.userFantasySquadPlayer.findMany({ where: { squadId: squad.id }, orderBy: { slotIndex: "asc" } });
      sourcePlayers = rows.map((row) => ({
        playerId: String(row.playerId),
        isStarter: row.isStarter,
        isCaptain: row.isCaptain,
        isViceCaptain: row.isViceCaptain,
        sourceName: null
      }));
    }
  } else if (sourceKind === "FPL_PUBLISHED") {
    if (input.fplSnapshot) {
      sourcePlayers = input.fplSnapshot.players.map(player => ({ ...player, sourceName: null }));
      tourLabel = String(input.fplSnapshot.gameweek);
    } else {
      degradedNotes.push("нет подтверждённого состава FPL последнего завершённого тура");
    }
  } else {
    const snapshot = await prisma.sportsRuSquadSnapshot.findFirst({
      where: { userId: input.subscription.userId, leagueId: input.contest.leagueId, season: input.contest.season, status: "COMPLETE" },
      orderBy: [{ completedAt: "desc" }, { fetchedAt: "desc" }],
      select: { selections: true, tourName: true, providerTourId: true }
    });
    if (!snapshot) {
      degradedNotes.push("опубликованный состав Sports не найден");
    } else {
      const selections = Array.isArray(snapshot.selections) ? (snapshot.selections as Array<Record<string, unknown>>) : [];
      sourcePlayers = selections
        .filter((selection) => typeof selection.playerId === "string")
        .map((selection) => ({
          playerId: String(selection.playerId),
          isStarter: selection.isStarter !== false,
          isCaptain: selection.isCaptain === true,
          isViceCaptain: selection.isViceCaptain === true,
          sourceName: null
        }));
      tourLabel = snapshot.tourName ?? snapshot.providerTourId ?? null;
      if (snapshot.selections == null || sourcePlayers.length === 0) degradedNotes.push("опубликованный состав Sports пуст");
    }
  }

  const numericIds = sourcePlayers.map((player) => player.playerId).filter((playerId) => /^\d+$/.test(playerId));
  const unmappedCount = sourcePlayers.length - numericIds.length;
  if (unmappedCount > 0) degradedNotes.push(`не сопоставлено игроков: ${unmappedCount}`);

  const bigintIds = numericIds.map((playerId) => numericPlayerId(playerId)).filter((playerId): playerId is bigint => playerId != null);
  const [prices, pool, xiRows, teamRows, series] = await Promise.all([
    prisma.fantasyPlayerPrice.findMany({
      where: { contestId: input.contest.id, provider: input.contest.provider, playerId: { in: bigintIds } },
      select: { playerId: true, teamId: true, playerName: true, teamName: true }
    }),
    loadFantasyPlayerPoolSnapshotPlayers(prisma, { contestId: input.contest.id, playerIds: numericIds }),
    prisma.teamPlayerSeason.findMany({
      where: { leagueId: input.contest.leagueId, season: input.contest.season, playerId: { in: bigintIds } },
      select: { playerId: true, teamId: true, isStarter: true }
    }),
    prisma.leagueSeasonTeam.findMany({
      where: { leagueId: input.contest.leagueId, season: input.contest.season },
      select: { teamId: true, metadata: true }
    }),
    prisma.fantasyPlayerPoolSnapshot.findFirst({
      where: { contestId: input.contest.id, status: "READY" },
      orderBy: { calculatedAt: "desc" },
      select: { id: true, calculatedAt: true }
    })
  ]);

  const altAllowed = series
    ? await userCanUseCurrentXiFantasyPlayerPoolSnapshot(prisma, input.subscription.userId, fantasyHistorySettingsKey(defaultFantasyHistorySettings))
    : false;
  const poolMetadata = series ? parseFantasyPlayerPoolSnapshotMetadata((pool.snapshot?.metadata ?? null) as unknown) : null;
  const roundIndex = input.roundKey && poolMetadata?.rounds ? poolMetadata.rounds.findIndex((entry) => entry.id === input.roundKey) : -1;
  if (series && !altAllowed) degradedNotes.push("личная формула ALT: показан только календарь и XI");

  const priceByPlayer = new Map(prices.map((row) => [String(row.playerId), row]));
  const visiblePool = applySquadXi(pool.players, await loadSquadXi(prisma, input.contest));
  const poolByPlayer = new Map(visiblePool.map((player) => [player.playerId, player]));
  const xiByPlayer = new Map(xiRows.map((row) => [String(row.playerId), row]));
  const metadataByTeam = new Map(teamRows.map((row) => [String(row.teamId), row.metadata]));

  const signals: DeadlinePlayerSignalInput[] = sourcePlayers.map((player) => {
    const price = priceByPlayer.get(player.playerId);
    const poolPlayer = poolByPlayer.get(player.playerId);
    const xi = xiByPlayer.get(player.playerId);
    const teamId = price?.teamId != null ? String(price.teamId) : poolPlayer?.teamId ?? null;
    const fixtureCount = teamId != null ? input.fixturesByTeam.get(teamId) ?? 0 : null;
    const rawAlt = altAllowed && poolPlayer && roundIndex >= 0 ? poolPlayer.alternativeRoundPoints?.[roundIndex] ?? null : null;
    const alt = rawAlt == null ? null : Math.round(rawAlt * 10) / 10;
    return {
      playerId: player.playerId,
      name: player.playerId.startsWith("provider-placeholder:SPORTS_RU:")
        ? "затычка"
        : poolPlayer?.name ?? price?.playerName ?? player.sourceName ?? player.playerId,
      teamId,
      teamName: poolPlayer?.teamName ?? price?.teamName ?? null,
      isStarter: player.isStarter,
      isCaptain: player.isCaptain,
      isViceCaptain: player.isViceCaptain,
      alt,
      altIsRoundedZero: rawAlt != null && rawAlt !== 0 && Math.round(rawAlt * 10) / 10 === 0,
      fixtureCount,
      predictedXi: deadlineXiSignal({
        metadata: teamId == null ? null : metadataByTeam.get(teamId),
        teamId, fixtures: input.xiFixtures, now: input.now, inXi: xi?.isStarter === true
      }),
      mappingComplete: teamId != null && poolPlayer != null
    };
  });

  const classified = classifyDeadlinePlayers({ players: signals, scheduleKnown: input.scheduleKnown, scheduleComplete: input.scheduleComplete });
  const degraded = [...degradedNotes, ...classified.degraded];
  const rendered = renderDeadlineReport({
    tag: input.tag,
    deadlineAt: input.campaign.deadlineAt,
    today: input.campaign.reportDate === moscowDateKey(input.now),
    squadSource: {
      kind: sourceKind,
      provider: input.contest.provider,
      tourLabel,
      note:
        sourceKind === "SPORTS_PUBLISHED" && input.roundLabel
          ? /тур/i.test(input.roundLabel)
            ? `Последние замены на ${input.roundLabel} могут отсутствовать.`
            : `Последние замены на тур ${input.roundLabel} могут отсутствовать.`
          : null
    },
    findings: classified.findings,
    fixtures: input.fixtureLines,
    popularitySections: input.popularitySections,
    squadUrl: `${process.env.TELEGRAM_PUBLIC_BASE_URL?.trim() || "https://fantasy.tsyzhman.ru"}/machete/squad`,
    degraded
  });
  const renderHash = createHash("sha256").update(rendered.parts.join("\n--part--\n")).digest("hex");

  const published = await prisma.$transaction(async (tx) => {
    if (!await lockDeadlinePublication(tx, {
      campaignId: input.campaign.id, inputVersion: input.campaign.inputVersion, job: input.stageJob,
      linkId: input.subscription.linkId, userId: input.subscription.userId
    }, input.clock)) return false;
    // Serializes publication with pause/unlink/subscription replacement. No HTTP
    // or report computation occurs while these short-lived locks are held.
    const subscription = await tx.telegramSubscription.findFirst({ where: {
      id: input.subscription.id, userId: input.subscription.userId, enabled: true,
      updatedAt: input.subscription.updatedAt,
      link: { id: input.subscription.linkId, state: "ACTIVE", consentAt: { not: null }, linkVersion: input.subscription.link.linkVersion }
    }, select: { id: true } });
    if (!subscription) return false;
    if (sourceKind === "FPL_PUBLISHED" && input.fplSnapshot) {
      const current = await tx.userExternalProfile.findFirst({
        where: { userId: input.subscription.userId, provider: "FPL", providerUserId: input.fplSnapshot.entry },
        select: { id: true }
      });
      if (!current) return false;
    }
    const started = await tx.telegramOutbox.findFirst({ where: {
      userId: input.subscription.userId, campaignId: input.campaign.id, reportKind: "DEADLINE_REPORT",
      state: { in: ["SENT", "SENDING", "DELIVERY_UNKNOWN"] }
    }, select: { id: true } });
    if (started) return false;
    const inputRefs = {
      contestId: input.contest.id, providerRoundId: input.campaign.providerRoundId,
      season: input.contest.season, inputVersion: input.campaign.inputVersion,
      provider: input.contest.provider, source: sourceKind,
      ...(sourceKind === "FPL_PUBLISHED" && input.fplSnapshot ? {
        gameweek: input.fplSnapshot.gameweek, importedAt: input.fplSnapshot.importedAt.toISOString()
      } : {})
    };
    const report = await tx.deadlineUserReport.upsert({
      where: { userId_campaignId_reportVersion: { userId: input.subscription.userId, campaignId: input.campaign.id, reportVersion: input.campaign.inputVersion } },
      create: {
        userId: input.subscription.userId,
        campaignId: input.campaign.id,
        reportVersion: input.campaign.inputVersion,
        status: degraded.length > 0 ? "DEGRADED" : "READY",
        renderHash,
        partsCount: rendered.partsCount,
        findings: classified.findings as unknown as Prisma.InputJsonValue,
        inputRefs
      },
      update: {
        status: degraded.length > 0 ? "DEGRADED" : "READY",
        renderHash,
        partsCount: rendered.partsCount,
        findings: classified.findings as unknown as Prisma.InputJsonValue,
        inputRefs
      }
    });
    for (let index = 0; index < rendered.parts.length; index += 1) {
      const partNumber = index + 1;
      const text = rendered.parts[index]!;
      const existing = await tx.telegramOutbox.findUnique({
        where: { userId_campaignId_reportKind_partNumber: { userId: input.subscription.userId, campaignId: input.campaign.id, reportKind: "DEADLINE_REPORT", partNumber } }
      });
      if (existing) {
        await tx.telegramOutbox.updateMany({
          where: { id: existing.id, state: { in: ["PENDING", "FAILED", "STALE"] } },
          data: { text, reportVersion: report.reportVersion, partsCount: rendered.partsCount, linkVersion: input.subscription.link.linkVersion, nextAttemptAt: input.deliveryOpen,
            ...(existing.state === "STALE" ? { state: "PENDING", attempts: 0, lastError: null } : {}) }
        });
      } else {
        await tx.telegramOutbox.create({
          data: {
            userId: input.subscription.userId,
            campaignId: input.campaign.id,
            reportKind: "DEADLINE_REPORT",
            partNumber,
            partsCount: rendered.partsCount,
            reportVersion: report.reportVersion,
            state: "PENDING",
            nextAttemptAt: input.deliveryOpen,
            linkVersion: input.subscription.link.linkVersion,
            text
          }
        });
      }
    }
    await tx.telegramOutbox.updateMany({ where: {
      userId: input.subscription.userId, campaignId: input.campaign.id, reportKind: "DEADLINE_REPORT",
      partNumber: { gt: rendered.partsCount }, state: { in: ["PENDING", "FAILED", "STALE"] }
    }, data: { state: "CANCELLED", leaseToken: null, leaseUntil: null } });
    return true;
  });

  return published ? { parts: rendered.partsCount, degraded: degraded.length > 0 } : null;
}
