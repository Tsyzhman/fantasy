/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
import { playerStatFields, type KhlPlayer, type Observation } from "./contracts";

export const historyWindows = [5, 10, 20] as const;
export type HistoryWindow = typeof historyWindows[number];
export const rollingFields = [...playerStatFields, "officialFp", "ixg"] as const;
type Meta = Omit<Observation<number>, "value">;
type Cell = [value: number | null, metadata: number] | null;
export type RollingRows = Record<HistoryWindow, KhlPlayer[]>;

export type WindowChanges = {
  contestId: string;
  revision: number;
  ids: string[];
  metadata: Meta[];
  windows: Partial<Record<HistoryWindow, Cell[][]>>;
};

// A window changes averages only. Never copy fixtures, projections, prices or
// seasonal archives into the other two windows. Intern coverage separately
// from the numeric value, since identical means need not have identical sources.
export function packWindowChanges(base: KhlPlayer[], selected: HistoryWindow, alternate: RollingRows,
  contestId: string, revision: number): WindowChanges {
  return packAverages(base, historyWindows.filter(n => n !== selected), alternate, contestId, revision);
}

export function packSelectedWindow(base: KhlPlayer[], size: HistoryWindow, contestId: string, revision: number) {
  return packAverages(base, [size], { [size]: base }, contestId, revision);
}

function packAverages(base: KhlPlayer[], sizes: HistoryWindow[], alternate: Partial<RollingRows>,
  contestId: string, revision: number): WindowChanges {
  const metadata: Meta[] = [];
  const keys = new Map<string, number>();
  const windows: WindowChanges["windows"] = {};
  for (const size of sizes) {
    const rows = alternate[size];
    if (!rows || rows.length !== base.length) throw Error("KHL_WINDOW_SIZE");
    windows[size] = rows.map((row, i) => {
      if (row.id !== base[i].id || row.contestId !== contestId) throw Error("KHL_WINDOW_SCOPE");
      return rollingFields.map(key => {
        const observation = row[key];
        if (!observation) return null;
        const { value, ...meta } = observation;
        const signature = JSON.stringify(meta);
        let index = keys.get(signature);
        if (index === undefined) {
          index = metadata.push(meta) - 1;
          keys.set(signature, index);
        }
        return [value, index] as Cell;
      });
    });
  }
  return { contestId, revision, ids: base.map(p => p.id), metadata, windows };
}

export function expandWindow(base: KhlPlayer[], size: HistoryWindow, changes: WindowChanges,
  contestId: string, revision: number): KhlPlayer[] {
  const rows = changes.windows[size];
  if (changes.contestId !== contestId || changes.revision !== revision || changes.ids.length !== base.length ||
    rows?.length !== base.length || base.length > 1000) throw Error("KHL_WINDOW_INVALID");
  return rows.map((cells, i) => {
    const row = { ...base[i] };
    if (row.contestId !== contestId || row.id !== changes.ids[i] || cells.length !== rollingFields.length) throw Error("KHL_WINDOW_SCOPE");
    for (const [j, key] of rollingFields.entries()) {
      const cell = cells[j];
      if (cell === null) {
        if (row[key] !== undefined) throw Error("KHL_WINDOW_FIELD");
        continue;
      }
      const [value, index] = cell;
      if (!Number.isInteger(index) || !changes.metadata[index] || value !== null && !Number.isFinite(value)) throw Error("KHL_WINDOW_REFERENCE");
      row[key] = { ...changes.metadata[index], value };
    }
    return row;
  });
}
