/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import type { FantasyPlayerPoolListItem } from "./squad-player-dto";

// One key vector per distinct row shape. Missing fields remain absent, explicit
// nulls remain null. The default API still returns ordinary player objects.
export function encodePool(players: FantasyPlayerPoolListItem[]) {
  const columns: string[][] = [];
  const shapes = new Map<string, number>();
  const rows = players.map(player => {
    const keys = Object.keys(player).filter(key => player[key as keyof typeof player] !== undefined);
    const shape = JSON.stringify(keys);
    let id = shapes.get(shape);
    if (id === undefined) {
      id = columns.length;
      columns.push(keys);
      shapes.set(shape, id);
    }
    return [id, ...keys.map(key => player[key as keyof typeof player])];
  });
  return { columns, rows };
}

export function decodePool(value: ReturnType<typeof encodePool>): FantasyPlayerPoolListItem[] {
  return value.rows.map(row => {
    const names = value.columns[Number(row[0])];
    if (!Array.isArray(names) || row.length !== names.length + 1) throw new Error("INVALID_POOL_ROW");
    const player = Object.fromEntries(names.map((name, i) => [name, row[i + 1]]));
    if (typeof player.playerId !== "string") throw new Error("INVALID_POOL_ID");
    return player as FantasyPlayerPoolListItem;
  });
}
