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

export type RoundSquad = { id: string; seasonTotal?: number | null; finalRank?: number | null; finalDelta?: number | null; officialPoints?: number | null; picks: Pick[]; before: number | null; points: number | null };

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

// @spec spec://modules/machete/FEAT-011-sports-live#impact
// Interpolate the rank change between consecutive player-point thresholds.
// Gains and losses can coexist (for example, when a rival captains your player).
class CrossingInterval {
  private last = 0;
  private next = Infinity;
  private tiedAtNext = 0;

  observe(threshold: number, points: number) {
    if (threshold <= points) this.last = Math.max(this.last, threshold);
    else if (threshold < this.next) {
      this.next = threshold;
      this.tiedAtNext = 1;
    } else if (threshold === this.next) this.tiedAtNext++;
  }

  progress(points: number) {
    return this.tiedAtNext * (points - this.last) / (this.next - this.last);
  }
}

class RankProgress {
  private gains = new CrossingInterval();
  private losses = new CrossingInterval();
  constructor(private readonly points: number) {}

  observe(startGap: number, relativePointsPerPoint: number) {
    if (relativePointsPerPoint > 0 && startGap > 0) {
      this.gains.observe(Math.ceil(startGap / relativePointsPerPoint), this.points);
    } else if (relativePointsPerPoint < 0 && startGap <= 0) {
      // A rival must finish strictly ahead to cost the manager a place.
      this.losses.observe(Math.floor(startGap / relativePointsPerPoint) + 1, this.points);
    }
  }

  estimate(wholePlaces: number) {
    return wholePlaces + this.gains.progress(this.points) - this.losses.progress(this.points);
  }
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
    picks: new Map(peer.picks.map(p => [p.id, { pick: p, weight: multiplier(p, peer, finished) }])) }));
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
    const myWeight = myPick ? multiplier(myPick, own, finished) : 0;
    const perPoint = eo === null ? null : myWeight - eo;
    const base = points.size === 1 ? [...points][0] : null;
    let places: number | null = null;
    let nextPointPlaces: number | null = null;
    let estimatedPlaces: number | null = null;
    let estimatedNextPointPlaces: number | null = null;
    if (myTotal !== null && ahead !== null && standings.length && points.size <= 1) {
      const awarded = (p?: Pick) => p?.counted ? p.score ?? (p.played ? null : 0) : 0;
      const myAward = awarded(myPick);
      let without = 0;
      let withExtraPoint = 0;
      const extraPoint = new RankProgress(1);
      const haul = new RankProgress(Math.abs(base ?? 0));
      let complete = base !== null && myAward !== null;
      for (const peer of standings) {
        const entry = peer.picks.get(pick.id);
        const relativeWeight = myWeight - (entry?.weight ?? 0);
        const gap = peer.total - myTotal;
        extraPoint.observe(gap, relativeWeight);
        if (gap > relativeWeight) withExtraPoint++;
        const theirAward = awarded(entry?.pick);
        if (theirAward === null) complete = false;
        else if (complete) {
          const pointsDifference = myAward! - theirAward;
          const gapWithoutPlayer = gap + pointsDifference;
          if (gapWithoutPlayer > 0) without++;
          if (base) haul.observe(gapWithoutPlayer, pointsDifference / Math.abs(base));
        }
      }
      nextPointPlaces = ahead - withExtraPoint;
      estimatedNextPointPlaces = extraPoint.estimate(nextPointPlaces);
      if (complete) {
        places = without - ahead;
        estimatedPlaces = haul.estimate(places);
      }
    }
    return { ...pick, base, leagueOwnership: leagueOwnership.get(pick.id) ?? null, owned: !!myPick, eo, ownership: peers.length ? held / peers.length : null,
      perPoint, places, estimatedPlaces, nextPointPlaces, estimatedNextPointPlaces, impact: base !== null && perPoint !== null ? base * perPoint : null };
  });
  return { players, sample: peers.length, compared: myTotal === null ? 0 : comparable.length, movement, points: own.points };
}
export type RoundAnalysis = ReturnType<typeof analyzeRound>;

// @spec spec://modules/machete/FEAT-011-sports-live#outlook
export function projectNextRound(own: RoundSquad, squads: RoundSquad[], finalScores: boolean) {
  function total(s: RoundSquad) {
    if (finalScores && s.seasonTotal != null) return s.seasonTotal;
    return s.before === null || s.points === null ? null : s.before + s.points;
  }
  function startingWeight(p: Pick) { return p.starting ? (p.captain ? 2 : 1) : 0; }
  const seen = new Set([own.id]);
  const peers = squads.filter(s => {
    if (seen.has(s.id) || s.picks.length !== own.picks.length) return false;
    seen.add(s.id);
    return true;
  });
  const myTotal = total(own);
  const ownWeights = new Map(own.picks.map(p => [p.id, startingWeight(p)]));
  const weights = new Map<string, number>();
  const standings: { gap: number; picks: Map<string, number> }[] = [];
  for (const peer of peers) {
    const picks = new Map(peer.picks.map(p => [p.id, startingWeight(p)]));
    for (const [id, weight] of picks) weights.set(id, (weights.get(id) ?? 0) + weight);
    const score = total(peer);
    if (score !== null && myTotal !== null) standings.push({ gap: score - myTotal, picks });
  }
  const ahead = standings.filter(s => s.gap > 0).length;
  function scenario(id: string, ownWeight: number) {
    let places = ahead;
    const progress = new RankProgress(1);
    for (const peer of standings) {
      const advantage = ownWeight - (peer.picks.get(id) ?? 0);
      progress.observe(peer.gap, advantage);
      if (peer.gap > advantage) places--;
    }
    return { places: standings.length ? { 1: places } : null,
      estimatedPlaces: standings.length ? progress.estimate(places) : null };
  }
  type Scenario = ReturnType<typeof scenario>;
  const players = new Map<string, Scenario & { eo: number | null; perPoint: number | null;
    byWeight: [Scenario, Scenario, Scenario] | null }>();
  for (const id of new Set([...ownWeights.keys(), ...weights.keys()])) {
    const mine = ownWeights.get(id) ?? 0;
    const eo = peers.length ? (weights.get(id) ?? 0) / peers.length : null;
    // Only the owner's picks can change slots. Rivals keep their published lineups.
    const byWeight: [Scenario, Scenario, Scenario] | null = ownWeights.has(id)
      ? [scenario(id, 0), scenario(id, 1), scenario(id, 2)] : null;
    players.set(id, { ...(byWeight ? byWeight[mine] : scenario(id, 0)), eo,
      perPoint: eo === null ? null : mine - eo, byWeight });
  }
  return { players, compared: standings.length };
}
