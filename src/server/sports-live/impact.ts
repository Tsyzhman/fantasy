// @spec spec://modules/machete/FEAT-011-sports-live#impact
export type Pick = {
  id: string;
  name: string;
  statId?: string | null;
  role: string;
  club: string;
  starting: boolean;
  captain: boolean;
  vice: boolean;
  counted: boolean;
  played: number;
  priority: number | null;
  base: number | null;
  score: number | null;
};

export type RoundSquad = { id: string; finalRank?: number | null; finalDelta?: number | null; officialPoints?: number | null; picks: Pick[]; before: number | null; points: number | null };

export function multiplier(pick: Pick, squad: RoundSquad, finished: boolean) {
  // Sports publishes the awarded score after captaincy, even when it is negative.
  if (pick.counted && pick.base && pick.score !== null) return pick.score / pick.base;
  const pending = !finished && !pick.played;
  if (!pick.counted && !(pending && pick.starting)) return 0;
  if (pick.captain) return 2;
  if (pick.vice && !pending && !squad.picks.some(p => p.captain && (p.played || !finished))) return 2;
  return 1;
}

export function roundPoints(picks: Pick[], published: number | null, finished = true) {
  if (finished && published !== null) return published;
  const counted = picks.filter(p => p.counted);
  if (!counted.length || counted.some(p => p.played && p.score === null)) return published;
  return counted.reduce((sum, p) => sum + (p.score ?? 0), 0);
}

export function analyzeRound(own: RoundSquad, candidates: RoundSquad[], finished: boolean, leagueOwnership = new Map<string, number | null>()) {
  const seen = new Set([own.id]);
  const peers = candidates.filter(s => {
    if (seen.has(s.id) || s.picks.length !== own.picks.length) return false;
    seen.add(s.id);
    return true;
  });
  const comparable = peers.filter(p => p.before !== null && p.points !== null);
  const myTotal = own.before === null || own.points === null ? null : own.before + own.points;
  const standings = comparable.map(peer => ({ before: peer.before!, total: peer.before! + peer.points!,
    picks: new Map(peer.picks.map(p => [p.id, p])) }));
  const ahead = myTotal === null ? null : standings.filter(peer => peer.total > myTotal).length;
  const movement = own.before === null || ahead === null || !standings.length ? null :
    standings.filter(peer => peer.before > own.before!).length - ahead;

  const mine = new Map(own.picks.map(p => [p.id, p]));
  const field = new Map<string, { pick: Pick; held: number; weight: number; points: Set<number> }>();
  for (const squad of [own, ...peers]) {
    for (const p of squad.picks) {
      const row = field.get(p.id) ?? { pick: p, held: 0, weight: 0, points: new Set<number>() };
      if (p.base !== null) row.points.add(p.base);
      if (squad !== own) {
        row.held++;
        row.weight += multiplier(p, squad, finished);
      }
      field.set(p.id, row);
    }
  }
  const players = [...field.values()].map(({ pick, held, weight, points }) => {
    const myPick = mine.get(pick.id);
    const eo = peers.length ? weight / peers.length : null;
    const perPoint = eo === null ? null : (myPick ? multiplier(myPick, own, finished) : 0) - eo;
    // Two batches can straddle a Sports correction. Suppress conflicting totals for this refresh.
    const base = points.size === 1 ? [...points][0] : null;
    let places: number | null = null;
    if (myTotal !== null && ahead !== null && standings.length && base !== null) {
      const awarded = (p?: Pick) => p?.counted ? p.score ?? (p.played ? null : 0) : 0;
      const myAward = awarded(myPick);
      if (myAward !== null) {
        let without = 0;
        let complete = true;
        for (const peer of standings) {
          const theirAward = awarded(peer.picks.get(pick.id));
          if (theirAward === null) { complete = false; break; }
          if (peer.total - theirAward > myTotal - myAward) without++;
        }
        if (complete) places = without - ahead;
      }
    }
    return { ...pick, base, leagueOwnership: leagueOwnership.get(pick.id) ?? null, owned: !!myPick, eo, ownership: peers.length ? held / peers.length : null,
      perPoint, places, impact: base !== null && perPoint !== null ? base * perPoint : null };
  });
  return { players, sample: peers.length, compared: myTotal === null ? 0 : comparable.length, movement, points: own.points };
}
export type RoundAnalysis = ReturnType<typeof analyzeRound>;
