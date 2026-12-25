/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
import { rollingFields, packSelectedWindow, expandWindow, type WindowChanges, type HistoryWindow } from "./player-windows";
import { playerStatFields, type KhlFixture, type KhlPlayer, type Observation } from "./contracts";

const fields = [...playerStatFields, "price", "providerLock", "injury", "officialFp", "ep", "ixg"] as const;
type Key = typeof fields[number];
type Row = Omit<KhlPlayer, Key | "fixtures"> & {
  [K in Key]?: KhlPlayer[K] | number;
} & { fixtures: (KhlFixture | number)[] };
type Fact = Observation<string | number | boolean>;

type SelectedWindow = { size: HistoryWindow; contestId: string; revision: number };

export interface KhlPool {
  format: "pool-v1";
  facts: Fact[];
  fixtures: KhlFixture[];
  rows: Row[];
  history?: { size: HistoryWindow; changes: WindowChanges };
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

export function packKhlPool(players: KhlPlayer[], window?: SelectedWindow): KhlPool {
  const facts: Fact[] = [], fixtures: KhlFixture[] = [];
  const fact = dictionary(facts), fixture = dictionary(fixtures);
  const rows = players.map(player => {
    const row: Row = { ...player, fixtures: player.fixtures.map(f => f.forecast ? f : fixture(f)) };
    if (window) for (const key of rollingFields) delete row[key];
    for (const key of fields) {
      const value = row[key];
      if (value && typeof value !== "number") Object.assign(row, { [key]: fact(value) });
    }
    return row;
  });
  const pool: KhlPool = { format: "pool-v1", facts, fixtures, rows };
  if (window) pool.history = { size: window.size, changes: packSelectedWindow(players, window.size, window.contestId, window.revision) };
  return pool;
}

function resolve<T>(index: T | number, values: T[]): T {
  if (typeof index !== "number") return index;
  if (!Number.isInteger(index) || !values[index]) throw new Error("KHL_POOL_REFERENCE_INVALID");
  return values[index];
}

/** Resolved records are read-only, just like planner input from React. */
export function unpackKhlPool(data: KhlPool, contestId: string, expected?: Pick<SelectedWindow, "size" | "revision">): KhlPlayer[] {
  if (data.format !== "pool-v1" || data.rows.length > 1000) throw new Error("KHL_POOL_INVALID");
  const seen = new Set<string>();
  const players = data.rows.map(row => {
    if (row.contestId !== contestId || !row.id || seen.has(row.id)) throw new Error("KHL_POOL_SCOPE_INVALID");
    seen.add(row.id);
    const player = { ...row, fixtures: row.fixtures.map(f => resolve(f, data.fixtures)) };
    for (const key of fields) {
      const value = row[key];
      if (typeof value === "number") Object.assign(player, { [key]: resolve(value, data.facts) });
    }
    return player as KhlPlayer;
  });
  const history = data.history;
  if (!history) return players;
  if (expected && expected.size !== history.size) throw Error("KHL_WINDOW_INVALID");
  return expandWindow(players, history.size, history.changes, contestId, expected?.revision ?? history.changes.revision);
}

// Initial HTML embeds a JSON string inside the React payload. Store column
// names once per row shape. Unlike a null sentinel this preserves the
// distinction between a missing statistic and an explicitly unknown value.
type Table = { columns: string[][]; rows: unknown[][] };

function table(records: object[]): Table {
  const columns: string[][] = [], index = new Map<string, number>();
  const rows = records.map(record => {
    const keys = Object.keys(record).filter(k => Reflect.get(record, k) !== undefined);
    const signature = JSON.stringify(keys);
    let id = index.get(signature);
    if (id === undefined) {
      id = columns.push(keys) - 1;
      index.set(signature, id);
    }
    return [id, ...keys.map(k => Reflect.get(record, k))];
  });
  return { columns, rows };
}

function records<T>(table: Table): T[] {
  return table.rows.map(values => {
    const keys = table.columns[values[0] as number];
    if (!keys || values.length !== keys.length + 1) throw Error("KHL_POOL_COLUMNS");
    return Object.fromEntries(keys.map((key, i) => [key, values[i + 1]])) as T;
  });
}

type Season = NonNullable<Row["seasonStats"]>;
type Compact = Omit<Row, "seasonStats"> & { season?: [number, string | null, ...Array<number | null>] };

export function serializeInitialPool(players: KhlPlayer[]): string {
  const { rows, facts, fixtures } = packKhlPool(players);
  const items = rows.map(({ seasonStats: stats, ...row }): Compact => {
    if (!stats) return row;
    return { ...row, season: [stats.games, stats.asOf, ...playerStatFields.flatMap(k =>
      [stats.totals[k].value, stats.totals[k].knownGames])] };
  });
  return JSON.stringify({ rows: table(items), facts: table(facts), fixtures: table(fixtures) });
}

export function parseInitialPool(input: string, contestId: string): KhlPlayer[] {
  const data = JSON.parse(input) as Record<"rows" | "facts" | "fixtures", Table>;
  const rows = records<Compact>(data.rows).map(({ season, ...row }): Row => {
    if (!season) return row;
    const [games, asOf, ...cells] = season;
    if (cells.length !== 2 * playerStatFields.length) throw Error("KHL_POOL_TOTALS");
    const totals = Object.fromEntries(playerStatFields.map((key, i) =>
      [key, { value: cells[i * 2], knownGames: cells[i * 2 + 1] }])) as Season["totals"];
    return { ...row, seasonStats: { games, asOf, totals } };
  });
  return unpackKhlPool({ format: "pool-v1", rows, facts: records(data.facts), fixtures: records(data.fixtures) }, contestId);
}
