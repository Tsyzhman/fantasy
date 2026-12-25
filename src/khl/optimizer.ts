/** @spec spec://modules/khl/FEAT-013-khl-projections-and-optimizer#optimizer */
import type { KhlPlayer, KhlPosition } from "./contracts";
import { KHL_RULES, transferAvailability, validateRoster } from "./rules";
export interface OptimizeInput {
  players: KhlPlayer[]; capital: number; keep: string[]; exclude: string[];
  owned: string[]; maxTransfers: number; now: number; timeoutMs?: number;
}

const positions = ["G", "D", "F"] as const;

// At most 1,000 players and 9 slots per position. Keep the candidate order
// when taking a suffix so tied solutions and floating-point sums are stable.
function positionSuffix(players: KhlPlayer[], position: KhlPosition, owned: Set<string>) {
  const size = KHL_RULES.positions[position] + 1;
  const order: number[] = [];
  const start = new Uint16Array(players.length + 1);
  for (let i = 0; i < players.length; i++) {
    if (players[i].position === position) order.push(i);
    start[i + 1] = order.length;
  }
  const prices = new Float64Array((order.length + 1) * size).fill(Infinity);
  const holdings = new Uint16Array(order.length + 1);
  prices[order.length * size] = 0;
  for (let i = order.length - 1; i >= 0; i--) {
    const p = players[order[i]];
    holdings[i] = holdings[i + 1] + Number(owned.has(p.id));
    const offset = i * size;
    prices[offset] = 0;
    for (let slots = 1; slots < size; slots++) {
      const next = offset + size + slots;
      prices[offset + slots] = Math.min(prices[next], prices[next - 1] + p.price.value!);
    }
  }
  return { order, start, prices, holdings, size };
}

// Exact branch-and-bound with an explicit time budget. No truncated candidate pool.
export function optimizeKhl(input: OptimizeInput, cancelled: () => boolean = () => false) {
  const started = performance.now();
  const limit = input.timeoutMs ?? 5000;
  const timeout = Number.isFinite(limit) ? Math.min(5000, Math.max(0, limit)) : 5000;
  const owned = new Set(input.owned), keep = new Set(input.keep), exclude = new Set(input.exclude);
  let best: KhlPlayer[] | null = null, bestScore = -Infinity, stopped = false, aborted = false;
  const finish = (status: string) => ({ status, players: best, score: best ? bestScore : null, optimality: stopped || aborted ? "not_proven" : "proven", elapsedMs: performance.now() - started });
  if (
    input.players.length > 1000 ||
    input.players.some(p => !positions.includes(p.position)) ||
    new Set(input.players.map(p => p.id)).size !== input.players.length ||
    new Set(input.players.map(p => p.contestId)).size > 1 ||
    !Number.isSafeInteger(input.capital) || input.capital < 0 ||
    !Number.isInteger(input.maxTransfers) || input.maxTransfers < 0 || input.maxTransfers > KHL_RULES.size ||
    input.keep.some(id => exclude.has(id) || !owned.has(id))
  ) return finish("INVALID_INPUT");
  const pool = input.players.filter(p =>
    !exclude.has(p.id) && p.playerId &&
    p.price.value !== null && Number.isSafeInteger(p.price.value) && p.price.value >= 0 &&
    p.ep.value !== null && Number.isFinite(p.ep.value) && (owned.has(p.id) || !transferAvailability(p, input.now)))
    .sort((a, b) => b.ep.value! - a.ep.value! || a.id.localeCompare(b.id));
  // Locked holdings cannot be removed, independently of the user's keep choice.
  input.players.filter(p => owned.has(p.id) && transferAvailability(p, input.now)).forEach(p => keep.add(p.id));
  if ([...keep].some(id => !pool.some(p => p.id === id))) return finish("KEEP_CONFLICT");
  const fixed = pool.filter(p => keep.has(p.id));
  if (validateRoster(fixed, input.capital, false).length) return finish("KEEP_CONFLICT");
  const candidates = pool.filter(p => !keep.has(p.id));
  const suffix = {
    G: positionSuffix(candidates, "G", owned),
    D: positionSuffix(candidates, "D", owned),
    F: positionSuffix(candidates, "F", owned)
  };
  const nextOwned = new Uint16Array(candidates.length + 1);
  nextOwned[candidates.length] = candidates.length;
  for (let i = candidates.length - 1; i >= 0; i--) {
    nextOwned[i] = owned.has(candidates[i].id) ? i : nextOwned[i + 1];
  }
  const counts: Record<KhlPosition, number> = { G: 0, D: 0, F: 0 };
  const clubs = new Map<string, number>();
  fixed.forEach(p => { counts[p.position]++; clubs.set(p.clubId, (clubs.get(p.clubId) ?? 0) + 1); });
  const chosen = [...fixed];
  function visit(index: number, cost: number, score: number, bought: number) {
    if (cancelled()) { aborted = true; return; }
    if (performance.now() - started >= timeout) { stopped = true; return; }
    if (cost > input.capital || bought > input.maxTransfers) return;
    const needed = KHL_RULES.size - chosen.length;
    if (needed === 0) {
      if (score > bestScore) { bestScore = score; best = [...chosen]; }
      return;
    }
    if (candidates.length - index < needed) return;
    // Each lower bound relaxes club restrictions independently. A finite
    // price also proves that the suffix has enough players in every position.
    let minCost = cost, minMoves = bought;
    for (const pos of positions) {
      const slots = KHL_RULES.positions[pos] - counts[pos];
      const data = suffix[pos];
      const first = data.start[index];
      minCost += data.prices[first * data.size + slots];
      minMoves += Math.max(0, slots - data.holdings[first]);
    }
    if (minCost > input.capital || minMoves > input.maxTransfers) return;

    // An independent upper bound allows any position while respecting
    // the number of transfers. After the last purchase jump to owned players.
    if (bought + needed > input.maxTransfers) {
      let moves = bought, transferBound = score, next = index;
      for (let k = 0; k < needed; k++) {
        if (moves === input.maxTransfers) next = nextOwned[next];
        if (next >= candidates.length) return;
        if (nextOwned[next] !== next) moves++;
        transferBound += candidates[next++].ep.value!;
      }
      if (transferBound <= bestScore) return;
    }

    // Merge the best remaining G/D/F in original EP order. This optimistic
    // roster ignores prices, clubs and transfers. No legal one can beat it.
    let g = suffix.G.start[index], d = suffix.D.start[index], f = suffix.F.start[index];
    const gEnd = g + KHL_RULES.positions.G - counts.G;
    const dEnd = d + KHL_RULES.positions.D - counts.D;
    const fEnd = f + KHL_RULES.positions.F - counts.F;
    let bound = score;
    for (let k = 0; k < needed; k++) {
      const gi = g < gEnd ? suffix.G.order[g] : Infinity;
      const di = d < dEnd ? suffix.D.order[d] : Infinity;
      const fi = f < fEnd ? suffix.F.order[f] : Infinity;
      const next = Math.min(gi, di, fi);
      if (k === 0) index = next;
      if (next === gi) g++;
      else if (next === di) d++;
      else f++;
      bound += candidates[next].ep.value!;
    }
    if (bound <= bestScore) return;
    const p = candidates[index];
    const clubCount = clubs.get(p.clubId) ?? 0;
    const purchases = bought + Number(nextOwned[index] !== index);
    if (clubCount < KHL_RULES.clubLimit && purchases <= input.maxTransfers) {
      counts[p.position]++; clubs.set(p.clubId, clubCount + 1); chosen.push(p);
      visit(index + 1, cost + p.price.value!, score + p.ep.value!, purchases);
      chosen.pop(); counts[p.position]--; clubs.set(p.clubId, clubCount);
    }
    if (!stopped && !aborted) visit(index + 1, cost, score, bought);
  }
  visit(0, fixed.reduce((n, p) => n + p.price.value!, 0), fixed.reduce((n, p) => n + p.ep.value!, 0), 0);
  return finish(aborted ? "CANCELLED" : stopped ? best ? "TIME_LIMIT" : "TIME_LIMIT_NO_SOLUTION" : best ? "OK" : "INFEASIBLE");
}
