/** @spec spec://modules/khl/FEAT-012-khl-squad#table
 * @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
import { useEffect, useMemo, useRef, useState } from "react";
import type { KhlPlayer } from "@/khl/contracts";
import { parseInitialPool, unpackKhlPool } from "@/khl/player-pool-wire";
import { expandWindow, type HistoryWindow, type WindowChanges } from "@/khl/player-windows";

type Read = { source: KhlPlayer[]; size: HistoryWindow; generation: number };
type Pool = { players: KhlPlayer[]; revision: number; changes?: WindowChanges };
const maxAge = 30_000;

async function readPool(contestId: string, size: HistoryWindow, signal: AbortSignal): Promise<Pool> {
  const players: KhlPlayer[] = [];
  let cursor: string | null = null, revision: number | null = null;
  // A draining server can answer an older layout during a rollout.
  for (let page = 0; page < 11; page++) {
    const params = new URLSearchParams({ contestId, historyWindow: String(size) });
    if (cursor) {
      params.set("cursor", cursor);
      params.set("limit", "100");
    } else {
      params.set("layout", "pool-v1");
      params.set("explain", "on-open");
      params.set("averages", "columns-v1");
      if (size !== 10) params.set("windows", "all");
    }
    const response = await fetch(`/api/machete/khl/players?${params}`, { signal, cache: "no-store" });
    const result = await response.json();
    signal.throwIfAborted();
    if (!response.ok) throw Error(result.error?.message ?? "Ошибка загрузки игроков");
    const { data } = result;
    if (revision !== null && revision !== data.poolRevision) throw Error("Каталог изменился во время загрузки. Повторите выбор окна.");
    if (data.packed) {
      const expected = { size, revision: data.poolRevision };
      return { players: unpackKhlPool(data.packed, contestId, expected), revision: data.poolRevision, changes: data.changes };
    }
    revision = data.poolRevision;
    players.push(...data.players);
    cursor = data.nextCursor;
    if (players.length > 1000 || players.some(row => row.contestId !== contestId) ||
      new Set(players.map(player => player.id)).size !== players.length) throw Error("Список игроков изменился. Обновите статистику.");
    if (!cursor) return { players, revision: data.poolRevision };
  }
  throw Error("Каталог превышает 1000 игроков");
}

// One mounted view owns at most one base pool and two sets of observation
// changes. Neither preferences nor lineups can leak into another view.
export function useKhlPlayerWindow(input: string, contestId: string, calendarEntry: boolean,
  active: boolean, needDetails: boolean) {
  const source = useMemo(() => parseInitialPool(input, contestId), [input, contestId]);
  const [size, setSize] = useState<HistoryWindow>(10);
  const [generation, setGeneration] = useState(0);
  const [loaded, setLoaded] = useState<(Read & Pool) | null>(null);
  const [pending, setPending] = useState<Read | null>(null);
  const [message, setMessage] = useState("");
  const lastReadAt = useRef(0);
  useEffect(() => {
    lastReadAt.current = calendarEntry ? 0 : Date.now();
  }, [source, calendarEntry]);
  const current = loaded?.source === source ? loaded : null;
  const usable = current?.generation === generation &&
    (current.size === size || current.changes?.windows[size] !== undefined);
  const initial = !current && !calendarEntry && size === 10 && !generation && !needDetails;
  const busy = pending?.source === source && pending.size === size && pending.generation === generation;
  useEffect(() => {
    if (!active || usable || initial) return;
    const controller = new AbortController();
    const read = { source, size, generation };
    const signal = controller.signal;
    async function refresh() {
      setPending(read);
      try {
        const data = await readPool(contestId, size, signal);
        if (signal.aborted) return;
        // Validate the scope before the browser may reuse this snapshot.
        const changes = data.changes;
        if (changes && (changes.revision !== data.revision || changes.contestId !== contestId ||
            changes.ids.length !== data.players.length || changes.ids.some((id, i) => data.players[i].id !== id))) {
          throw Error("Каталог изменился. Обновите статистику.");
        }
        lastReadAt.current = Date.now();
        setLoaded({ ...read, ...data });
        setMessage("Статистика обновлена.");
      } catch (e) {
        if (!signal.aborted) {
          lastReadAt.current = 0;
          setMessage(e instanceof Error ? e.message : "Ошибка загрузки игроков");
        }
      } finally {
        if (!signal.aborted) setPending(null);
      }
    }
    void refresh();
    return () => controller.abort();
  }, [active, usable, initial, source, size, generation, contestId]);

  const players = useMemo(() => {
    if (!current) return source;
    if (usable && current.size !== size && current.changes) {
      return expandWindow(current.players, size, current.changes, contestId, current.revision);
    }
    return current.players;
  }, [current, size, usable, contestId, source]);
  const reload = () => setGeneration(n => n + 1);
  function refreshIfStale() {
    if (Date.now() - lastReadAt.current >= maxAge) reload();
  }
  function select(next: HistoryWindow) {
    if (next !== size) refreshIfStale();
    setSize(next);
  }
  return { players, busy: active && !usable && !initial && busy, message, reload, refreshIfStale,
    select, size, displayedSize: usable ? size : current?.size ?? 10, detailed: Boolean(current) };
}
