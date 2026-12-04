// @spec spec://modules/machete/FEAT-011-sports-live#outlook
import { defaultFantasySquadRules } from "@/machete/squad_logic";
import type { Pick as SportsPick } from "@/server/sports-live/impact";

type Slot = Pick<SportsPick, "id" | "role" | "starting" | "captain" | "vice" | "priority">;
export type OutlookLineup = { bench: string[]; captain: string | null; vice: string | null };
const roleGroup = { GOALKEEPER: "GK", DEFENDER: "DEF", MIDFIELDER: "MID", FORWARD: "FWD" } as const;

export function initialLineup(own: Slot[]): OutlookLineup {
  return {
    bench: own.filter(p => !p.starting).sort((a,b) => (a.priority ?? 99) - (b.priority ?? 99)).map(p => p.id),
    captain: own.find(p => p.starting && p.captain)?.id ?? null,
    vice: own.find(p => p.starting && p.vice)?.id ?? null
  };
}

export function canSwap(own: Slot[], lineup: OutlookLineup, from: Slot, to: Slot) {
  const fromBench = lineup.bench.includes(from.id);
  if (fromBench === lineup.bench.includes(to.id)) return false;
  if (from.role === to.role) return true;
  const incoming = fromBench ? from : to;
  const outgoing = fromBench ? to : from;
  const limits = defaultFantasySquadRules.starterPositionLimits;
  const starters = own.filter(p => !lineup.bench.includes(p.id));
  const min = limits[roleGroup[outgoing.role as keyof typeof roleGroup]]?.min;
  const max = limits[roleGroup[incoming.role as keyof typeof roleGroup]]?.max;
  return min != null && max != null && starters.filter(p => p.role === outgoing.role).length > min
    && starters.filter(p => p.role === incoming.role).length < max;
}

export function swapLineup(lineup: OutlookLineup, incoming: string, outgoing: string): OutlookLineup {
  return { bench: lineup.bench.map(id => id === incoming ? outgoing : id),
    captain: lineup.captain === outgoing ? incoming : lineup.captain,
    vice: lineup.vice === outgoing ? incoming : lineup.vice };
}

export function appointCaptain(lineup: OutlookLineup, id: string): OutlookLineup {
  return { ...lineup, captain: id, vice: lineup.vice === id ? lineup.captain : lineup.vice };
}

export function readLineup(storageKey: string, basis: string, own: Slot[]): OutlookLineup | null {
  try {
    const data = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
    if (data?.basis !== basis) return null;
    const draft: OutlookLineup = data.lineup;
    const ids = new Set(own.map(p => p.id));
    if (!Array.isArray(draft.bench) || draft.bench.length !== own.filter(p => !p.starting).length ||
        new Set(draft.bench).size !== draft.bench.length || draft.bench.some(id => !ids.has(id))) return null;
    for (const id of [draft.captain, draft.vice]) if (id !== null && (!ids.has(id) || draft.bench.includes(id))) return null;
    return draft.captain !== null && draft.captain === draft.vice ? null : draft;
  } catch { return null; }
}
