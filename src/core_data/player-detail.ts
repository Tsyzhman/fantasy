/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
import { reportedLineup, verifyKnownFixture, type KnownFixture } from "./fixture-recovery";
import { asRecord, type MatchData, type PlayerMatchStatsData } from "./models";

type Participant = Pick<PlayerMatchStatsData, "playerId" | "teamId">;
type Fixture = Pick<MatchData, "id" | "homeTeamId" | "awayTeamId" | "finished">;
export type Metric = { value: number | boolean | null; total?: number; type?: string; bonus?: number };
export type PlayerDetail = {
  teamId: string;
  optaId: string | null;
  isGoalkeeper: boolean | null;
  stats: Record<string, Metric>;
};

function providerId(value: unknown): string | null {
  return (typeof value === "number" || typeof value === "string") && /^[1-9]\d{0,18}$/.test(String(value))
    ? String(value) : null;
}

// Keep the provider's original keys and fractions, including metrics unknown
// to fantasy scoring. A metric can be repeated in top_stats and its own group.
function metrics(groups: unknown) {
  const values = new Map<string, Metric>();
  if (!Array.isArray(groups)) return {};
  for (const group of groups) {
    for (const [label, raw] of Object.entries(asRecord(asRecord(group).stats))) {
      const field = asRecord(raw);
      const key = typeof field.key === "string" && field.key ? field.key : label;
      const stat = asRecord(field.stat);
      if (!key || key.length > 128 || key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (!Object.hasOwn(stat, "value") && !Object.hasOwn(stat, "type") && !Object.hasOwn(stat, "total")) continue;
      const value = typeof stat.value === "number" || typeof stat.value === "boolean" ? stat.value : null;
      const prior = values.get(key);
      if (prior && prior.value !== null && (value === null || prior.total !== undefined || stat.total === undefined)) continue;
      values.set(key, {
        value,
        ...(typeof stat.type === "string" ? { type: stat.type } : {}),
        ...(typeof stat.total === "number" ? { total: stat.total } : {}),
        ...(typeof stat.bonus === "number" ? { bonus: stat.bonus } : {})
      });
    }
  }
  return Object.fromEntries(values);
}

/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
export function extractPlayerDetail(match: Fixture, participants: Participant[], page: unknown) {
  const raw = asRecord(page);
  const general = asRecord(raw.general);
  if (!match.homeTeamId || !match.awayTeamId || String(general.matchId) !== String(match.id)) return null;
  const clubs = new Set([String(match.homeTeamId), String(match.awayTeamId)]);
  const known = new Map(participants.map(row => [String(row.playerId), String(row.teamId)]));
  const sheet = new Map<string, string>();
  for (const side of reportedLineup(page) ?? []) {
    for (const id of [...side.starters, ...side.substitutes]) if (id) sheet.set(String(id), side.team);
  }
  const players: Record<string, PlayerDetail> = {};
  const stats = asRecord(raw.content).playerStats;
  if (!stats || typeof stats !== "object") return null;
  let hasMetrics = false;
  for (const item of Object.values(stats)) {
    const row = asRecord(item);
    const id = providerId(row.id ?? row.playerId);
    if (!id) continue;
    const teamId = providerId(row.teamId) ?? sheet.get(id);
    if (teamId && !clubs.has(teamId)) return null;
    if (!teamId || !known.has(id)) continue;
    if (known.get(id) !== teamId || players[id]) return null;
    const fields = metrics(row.stats);
    if (Object.keys(fields).length) hasMetrics = true;
    players[id] = {
      teamId, optaId: providerId(row.optaId),
      isGoalkeeper: typeof row.isGoalkeeper === "boolean" ? row.isGoalkeeper : null,
      stats: fields
    };
  }
  const round = general.leagueRoundName ?? general.matchRound;
  return hasMetrics ? {
    matchId: match.id, players, finished: match.finished,
    round: typeof round === "number" || typeof round === "string" ? String(round) : null
  } : null;
}

/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
export function verifiedHistoricDetail(match: KnownFixture, participants: Participant[], page: unknown) {
  const verified = verifyKnownFixture(match, page);
  if (!match.finished || !verified.finished || !match.utcTime || verified.homeScore !== match.homeScore ||
      verified.awayScore !== match.awayScore || Math.abs(+verified.utcTime - +match.utcTime) > 24 * 3600_000) {
    throw new Error("Historical fixture does not match the final result");
  }
  return extractPlayerDetail(match, participants, page);
}
