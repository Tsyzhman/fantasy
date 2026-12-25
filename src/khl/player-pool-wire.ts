/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
import { playerStatFields, type KhlFixture, type KhlPlayer, type Observation } from "./contracts";

const fields = [...playerStatFields, "price", "providerLock", "injury", "officialFp", "ep", "ixg"] as const;
type Key = typeof fields[number];
type Row = Omit<KhlPlayer, Key | "fixtures"> & {
  [K in Key]?: KhlPlayer[K] | number;
} & { fixtures: (KhlFixture | number)[] };
type Fact = Observation<string | number | boolean>;

export interface KhlPool {
  format: "pool-v1";
  facts: Fact[];
  fixtures: KhlFixture[];
  rows: Row[];
}

// References are local to one response. Unique facts and large explanations
// may remain inline. A new source, timestamp or coverage changes the key.
function dictionary<T>(entries: T[]) {
  const keys = new Map<string, number>();
  return (value: T) => {
    const key = JSON.stringify(value);
    const previous = keys.get(key);
    if (previous !== undefined) return previous;
    if (keys.size >= 2048) return value;
    keys.set(key, entries.length);
    return entries.push(value) - 1;
  };
}

export function packKhlPool(players: KhlPlayer[]): KhlPool {
  const facts: Fact[] = [], fixtures: KhlFixture[] = [];
  const fact = dictionary(facts), fixture = dictionary(fixtures);
  const rows = players.map(player => {
    const row: Row = { ...player, fixtures: player.fixtures.map(f => f.forecast ? f : fixture(f)) };
    for (const key of fields) {
      const value = player[key];
      if (value) Object.assign(row, { [key]: fact(value) });
    }
    return row;
  });
  return { format: "pool-v1", facts, fixtures, rows };
}

function resolve<T>(index: T | number, values: T[]): T {
  if (typeof index !== "number") return index;
  if (!Number.isInteger(index) || !values[index]) throw new Error("KHL_POOL_REFERENCE_INVALID");
  return values[index];
}

/** Resolved records are read-only, just like planner input from React. */
export function unpackKhlPool(data: KhlPool, contestId: string): KhlPlayer[] {
  if (data.format !== "pool-v1" || data.rows.length > 1000) throw new Error("KHL_POOL_INVALID");
  const seen = new Set<string>();
  return data.rows.map(row => {
    if (row.contestId !== contestId || !row.id || seen.has(row.id)) throw new Error("KHL_POOL_SCOPE_INVALID");
    seen.add(row.id);
    const player = { ...row, fixtures: row.fixtures.map(f => resolve(f, data.fixtures)) };
    for (const key of fields) {
      const value = row[key];
      if (typeof value === "number") Object.assign(player, { [key]: resolve(value, data.facts) });
    }
    return player as KhlPlayer;
  });
}
