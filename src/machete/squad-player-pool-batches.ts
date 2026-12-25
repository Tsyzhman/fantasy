/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
export const progressiveFantasyPlayerPoolBatchCount = 10;
const maxAdaptiveBatch = 240;

type ProgressivePlayerPoolPlayer = {
  playerId: string;
  ownershipPercent?: number | null;
};

export type ProgressiveFantasyPlayerPoolStage = "BASE" | "DETAILS";

export type ProgressiveFantasyPlayerPoolPage<T> = {
  players: T[];
  pageInfo: {
    nextCursor: string | null;
    nextStage: ProgressiveFantasyPlayerPoolStage | null;
    visiblePlayers: number;
    enrichedPlayers: number;
    totalPlayers: number;
    complete: boolean;
    batchSize: number;
    priorityPlayers: number;
    strategy: "ACTIVE_SQUADS_THEN_POPULARITY";
    stage: ProgressiveFantasyPlayerPoolStage;
  };
};

export type PlayerPoolPageInfo = ProgressiveFantasyPlayerPoolPage<unknown>["pageInfo"] & { snapshotId: string | null };

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
export function parsePlayerPoolPageInfo(value: unknown): PlayerPoolPageInfo | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const page = value as Record<string, unknown>;
  const nextCursor = page.nextCursor;
  const nextStage = page.nextStage;
  const visiblePlayers = page.visiblePlayers;
  const enrichedPlayers = page.enrichedPlayers;
  const totalPlayers = page.totalPlayers;
  const batchSize = page.batchSize;
  const priorityPlayers = page.priorityPlayers;
  const complete = page.complete;
  const snapshotId = page.snapshotId ?? null;
  if (nextCursor !== null && (typeof nextCursor !== "string" || !/^\d+$/.test(nextCursor))) return null;
  if (nextStage !== null && nextStage !== "BASE" && nextStage !== "DETAILS") return null;
  if (!Number.isSafeInteger(totalPlayers) || Number(totalPlayers) < 0) return null;
  if (!Number.isSafeInteger(visiblePlayers) || Number(visiblePlayers) < 0 || Number(visiblePlayers) > Number(totalPlayers)) return null;
  if (!Number.isSafeInteger(enrichedPlayers) || Number(enrichedPlayers) < 0 || Number(enrichedPlayers) > Number(totalPlayers)) return null;
  if (!Number.isSafeInteger(batchSize) || Number(batchSize) < 1) return null;
  if (!Number.isSafeInteger(priorityPlayers) || Number(priorityPlayers) < 0 || Number(priorityPlayers) > Number(totalPlayers)) return null;
  if (typeof complete !== "boolean" || page.strategy !== "ACTIVE_SQUADS_THEN_POPULARITY") return null;
  if (page.stage !== "BASE" && page.stage !== "DETAILS") return null;
  if (snapshotId !== null && (typeof snapshotId !== "string" || snapshotId.length < 1 || snapshotId.length > 128)) return null;
  if (complete !== (nextCursor === null && nextStage === null)) return null;
  if (!complete && (nextCursor === null || nextStage === null)) return null;
  if (page.stage === "BASE" && (complete || Number(enrichedPlayers) !== 0)) return null;
  if (page.stage === "DETAILS" && Number(visiblePlayers) !== Number(totalPlayers)) return null;
  return {
    nextCursor,
    nextStage,
    visiblePlayers: Number(visiblePlayers),
    enrichedPlayers: Number(enrichedPlayers),
    totalPlayers: Number(totalPlayers),
    batchSize: Number(batchSize),
    priorityPlayers: Number(priorityPlayers),
    complete,
    strategy: "ACTIVE_SQUADS_THEN_POPULARITY",
    stage: page.stage,
    snapshotId
  };
}

export function orderProgressiveFantasyPlayerPool<T extends ProgressivePlayerPoolPlayer>(
  players: readonly T[],
  priorityPlayerIds: readonly string[]
) {
  const priorityRank = new Map<string, number>();
  for (const playerId of priorityPlayerIds) {
    if (!priorityRank.has(playerId)) priorityRank.set(playerId, priorityRank.size);
  }

  return players
    .map((player, index) => ({ player, index }))
    .sort((left, right) => {
      const leftPriority = priorityRank.get(left.player.playerId);
      const rightPriority = priorityRank.get(right.player.playerId);
      if (leftPriority !== undefined || rightPriority !== undefined) {
        if (leftPriority === undefined) return 1;
        if (rightPriority === undefined) return -1;
        return leftPriority - rightPriority;
      }

      const popularityDifference = fantasyPlayerPopularity(right.player) - fantasyPlayerPopularity(left.player);
      return popularityDifference || left.index - right.index;
    })
    .map(({ player }) => player);
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
export function progressiveFantasyPlayerPoolBatchSize(totalPlayers: number, cursor = 0, adaptive = false) {
  if (!Number.isSafeInteger(totalPlayers) || totalPlayers < 0) {
    throw new Error("Invalid progressive player-pool size.");
  }
  const first = Math.max(1, Math.ceil(totalPlayers / progressiveFantasyPlayerPoolBatchCount));
  // Keep the first render small. Later pages amortize authentication, SQL and network latency.
  if (!adaptive) return first;
  return Math.min(maxAdaptiveBatch, cursor === 0 ? first : Math.ceil(totalPlayers * 0.3));
}

export function parseProgressiveFantasyPlayerPoolCursor(value: string | null) {
  if (value === null || value === "") return 0;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function parseProgressiveFantasyPlayerPoolStage(value: string | null): ProgressiveFantasyPlayerPoolStage | null {
  if (value === null || value === "" || value === "BASE") return "BASE";
  return value === "DETAILS" ? "DETAILS" : null;
}

export function progressiveFantasyPlayerPoolPage<T>(
  players: readonly T[],
  cursor: number,
  stage: ProgressiveFantasyPlayerPoolStage,
  priorityPlayers: number,
  batchSize = progressiveFantasyPlayerPoolBatchSize(players.length)
): ProgressiveFantasyPlayerPoolPage<T> {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("Invalid progressive player-pool cursor.");
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error("Invalid progressive player-pool batch size.");
  if (!Number.isSafeInteger(priorityPlayers) || priorityPlayers < 0 || priorityPlayers > players.length) {
    throw new Error("Invalid progressive priority-player count.");
  }

  const start = Math.min(cursor, players.length);
  const end = Math.min(start + batchSize, players.length);
  const stageComplete = end >= players.length;
  const complete = stage === "DETAILS" && stageComplete;
  return {
    players: players.slice(start, end),
    pageInfo: {
      nextCursor: stageComplete
        ? stage === "BASE" ? "0" : null
        : String(end),
      nextStage: stageComplete
        ? stage === "BASE" ? "DETAILS" : null
        : stage,
      visiblePlayers: stage === "BASE" ? end : players.length,
      enrichedPlayers: stage === "DETAILS" ? end : 0,
      totalPlayers: players.length,
      complete,
      batchSize,
      priorityPlayers,
      strategy: "ACTIVE_SQUADS_THEN_POPULARITY",
      stage
    }
  };
}

function fantasyPlayerPopularity(player: ProgressivePlayerPoolPlayer) {
  const value = player.ownershipPercent;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : -1;
}
