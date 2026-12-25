/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import type { FantasyPlayerPoolListItem } from "./squad-player-dto";

type Row = unknown[];
type PackedPool = {
  columns: string[][];
  rows: Row[];
  nested?: { columns: string[][]; arrays: unknown[][] };
};

const records = new Set(["historicalStats", "projectionListMetrics", "rotationRisk", "opponentAttackAdjustment"]);
const repeated = new Set([
  "fixtureKickoffsByRound", "fixtures", "fixtureFullNames", "fixtureDifficulties",
  "forecastFactors", "forecastRisks", "roundFixtureCounts"
]);

// One key vector per distinct row shape. Missing fields remain absent and
// explicit nulls remain null. Each dictionary lives for one response only.
function intern<T>(values: T[]) {
  const index = new Map<string, number>();
  return (value: T) => {
    const key = JSON.stringify(value);
    const existing = index.get(key);
    if (existing !== undefined) return existing;
    index.set(key, values.length);
    return values.push(value) - 1;
  };
}

function definedKeys(value: Record<string, unknown>) {
  return Object.keys(value).filter(key => value[key] !== undefined);
}

export function encodePool(players: FantasyPlayerPoolListItem[], compact = false): PackedPool {
  const columns: string[][] = [], shape = intern(columns);
  const nested = { columns: [] as string[][], arrays: [] as unknown[][] };
  const nestedShape = intern(nested.columns), arrayIndex = intern(nested.arrays);
  const rows = players.map(player => {
    const keys = definedKeys(player);
    const row: Row = [shape(keys)];
    for (const key of keys) {
      const value = player[key as keyof typeof player];
      if (compact && Array.isArray(value) && repeated.has(key)) {
        row.push(arrayIndex(value));
      } else if (compact && value && typeof value === "object" && records.has(key) && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        const fields = definedKeys(record);
        row.push([nestedShape(fields), ...fields.map(field => record[field])]);
      } else row.push(value);
    }
    return row;
  });
  return compact ? { columns, rows, nested } : { columns, rows };
}

function rowKeys(columns: string[][], row: Row) {
  const index = row[0];
  const names = typeof index === "number" && Number.isInteger(index) ? columns[index] : undefined;
  if (!Array.isArray(names) || row.length !== names.length + 1) throw new Error("INVALID_POOL_ROW");
  return names;
}

export function decodePool({ rows, columns, nested }: PackedPool): FantasyPlayerPoolListItem[] {
  return rows.map(row => {
    const names = rowKeys(columns, row);
    const player = Object.fromEntries(names.map((name, i) => {
      const value = row[i + 1];
      if (nested && typeof value === "number" && repeated.has(name)) {
        const array = nested.arrays[value];
        if (!Array.isArray(array)) throw new Error("INVALID_POOL_ARRAY");
        return [name, array];
      }
      if (nested && Array.isArray(value) && records.has(name)) {
        const fields = rowKeys(nested.columns, value);
        return [name, Object.fromEntries(fields.map((field, j) => [field, value[j + 1]]))];
      }
      return [name, value];
    }));
    if (typeof player.playerId !== "string") throw new Error("INVALID_POOL_ID");
    return player as FantasyPlayerPoolListItem;
  });
}
