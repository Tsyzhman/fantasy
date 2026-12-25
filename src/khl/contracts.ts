/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
export type KhlPosition = "G" | "D" | "F";
export type Quality = "FACT" | "ESTIMATE" | "UNKNOWN";
export interface Observation<T> {
  value: T | null;
  quality: Quality;
  source: string | null;
  asOf: string | null;
  reason?: string;
  knownGames?: number;
  totalGames?: number;
}
export const unknown = <T>(reason: string): Observation<T> => ({ value: null, quality: "UNKNOWN", source: null, asOf: null, reason });
export interface KhlFixture {
  id: string; weekId: string; startsAt: string; opponent: string;
  status: "SCHEDULED" | "LIVE" | "FINAL" | "POSTPONED" | "CANCELLED";
  startProbability: Observation<number>;
  expectedPoints?: Observation<number>;
  forecast?: KhlMatchExpectation;
  isHome?: boolean;
}
export const seasonStatFields = ["toiSeconds", "ppToiSeconds", "pkToiSeconds", "attackZoneSeconds", "goals", "assists", "shotsOnGoal", "blockedShots", "pimMinutes", "plusMinus", "saves", "goalsAgainst"] as const;
export const playerStatFields = seasonStatFields;
export type SeasonStatField = typeof seasonStatFields[number];
export interface KhlSeasonStats {
  games: number; asOf: string | null;
  totals: Record<SeasonStatField, { value: number | null; knownGames: number }>;
}
export interface KhlHistoricalStats extends KhlSeasonStats {
  seasonKey: string; source: string; dnp: number;
  sourceKind?: 'KHL_PROTOCOL';
  officialFp: { sum: number; count: number };
  otherPoints: { sum: number; count: number };
  protocolStats?: KhlProtocolArchiveStats;
}
export interface KhlProtocolArchiveStats extends KhlSeasonStats {
  officialPlayerId: string; officialSeasonId: string; source: string;
  matchIds: string[]; pairedGoals: number; pairedShots: number; pairedGames: number;
}
export function historicalTableStats(stats: KhlHistoricalStats): KhlSeasonStats {
  const official = stats.protocolStats;
  if (!official) return stats;
  return { games: Math.max(stats.games, official.games), asOf: official.asOf, totals: Object.fromEntries(seasonStatFields.map(key => [key,
    official.totals[key].knownGames >= stats.totals[key].knownGames ? official.totals[key] : stats.totals[key]
  ])) as KhlSeasonStats["totals"] };
}
export const expectedStatKeys = ["goals", "assists", "shotsOnGoal", "pimMinutes", "plusMinus"] as const;
export type ExpectedStatKey = typeof expectedStatKeys[number];
export type KhlExpectedStats = Record<ExpectedStatKey, number | null>;
export interface KhlRateInput {
  currentSum: number; currentCount: number; previousSum: number; previousCount: number;
  previousWeight: number; previousSource: string | null; mean: number | null;
}
export interface KhlMatchExpectation {
  expected: KhlExpectedStats; perGame: number;
  adjustment: { factor: number; probability: number | null; source: string | null; observedAt: string | null; reason: string; snapshotIds: string[] };
}
export interface KhlForecastDetails {
  version: 1; historyWindow: 10; mode: "events" | "official-fp";
  expected: KhlExpectedStats;
  rates: Record<ExpectedStatKey | "otherPoints" | "officialFp", KhlRateInput>;
  appearance: KhlRateInput;
  conversion?: { currentGoals: number; currentShots: number; previousGoals: number; previousShots: number; previousGames: number; previousWeight: number; leagueGoals: number; leagueShots: number; leagueWeight: number; value: number };
}
/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
export type KhlForecastPreview = Pick<KhlForecastDetails, "mode" | "expected" | "conversion"> & {
  rates: Record<"goals" | "shotsOnGoal", Pick<KhlRateInput, "mean">>;
};

export interface KhlForecastExplanation {
  deferred?: { projectionId: string; preview: KhlForecastPreview };
  perGame: number; appearanceRate: number; currentGames: number; previousGames: number;
  previousSeason: string | null; priorWeight: number;
  components: Record<string, number>; warnings: string[];
  details?: KhlForecastDetails;
  match?: KhlMatchExpectation;
}
export interface KhlPlayer {
  id: string; contestId: string; playerId: string | null; name: string;
  clubId: string; clubName: string; position: KhlPosition;
  price: Observation<number>; priceRevision: number; priceDelta: number | null;
  providerLock: Observation<boolean>; injury: Observation<string>;
  toiSeconds: Observation<number>; ppToiSeconds: Observation<number>; pkToiSeconds: Observation<number>;
  officialFp: Observation<number>; ep: Observation<number>; ixg: Observation<number>;
  saves: Observation<number>; goalsAgainst: Observation<number>;
  attackZoneSeconds?: Observation<number>; seasonStats?: KhlSeasonStats; forecastHorizonEnd?: string | null;
  goals?: Observation<number>; assists?: Observation<number>; shotsOnGoal?: Observation<number>;
  blockedShots?: Observation<number>;
  pimMinutes?: Observation<number>; plusMinus?: Observation<number>;
  previousSeasonStats?: KhlHistoricalStats; forecastExplanation?: KhlForecastExplanation;
  fixtures: KhlFixture[];
}
export interface KhlWeek {
  id: string; contestId: string; label: string; providerWeekId: string;
  startsAt: string | null; endsAt: string | null; timezone: string | null;
  verified: boolean; revision: number;
}
export interface KhlEntry { id: string; keepForOptimizer: boolean }
export interface KhlSquad {
  id: string; contestId: string; revision: number; name: string;
  entries: KhlEntry[]; bankUnits: number | null; capitalUnits?: number;
}
export function formatToi(seconds: number | null) {
  if (seconds === null || !Number.isFinite(seconds)) return "—";
  seconds = Math.round(seconds);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
const numberFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
export function formatKhlNumber(value: number | null | undefined) {
  return value == null || !Number.isFinite(value) ? "—" : numberFormat.format(value);
}
export function parseToi(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{1,3}:[0-5]\d$/.test(value)) return null;
  const [minutes, seconds] = value.split(":").map(Number);
  return minutes * 60 + seconds;
}
export function compareNullable(a: number | null, b: number | null, direction: 1 | -1) {
  if (a === null) return b === null ? 0 : 1;
  if (b === null) return -1;
  return (a - b) * direction;
}
