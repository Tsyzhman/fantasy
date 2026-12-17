/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
import type { MatchEvent, MatchPlayerStat, MatchTeamStat } from "@prisma/client";
import type { PlayerDetail } from "@/core_data/player-detail";

type Card = Pick<MatchEvent, "eventSubtype" | "playerId">;
type Team = Pick<MatchTeamStat, "xg" | "xa">;

// The sheet sums individual, already rounded xG and xA values per team.
// The separately published team xG can differ by a hundredth.
export function sheetTeamValues(details: Record<string, PlayerDetail> | undefined) {
  const teams = new Map<string, Team>();
  for (const player of Object.values(details ?? {})) {
    const values = teams.get(player.teamId) ?? { xg: null, xa: null };
    for (const [field, key] of [["xg", "expected_goals"], ["xa", "expected_assists"]] as const) {
      const current = player.stats[key]?.value;
      if (typeof current === "number") values[field] = (values[field] ?? 0) + current;
    }
    teams.set(player.teamId, values);
  }
  for (const values of teams.values()) {
    if (values.xg !== null) values.xg = Number(values.xg.toFixed(8));
    if (values.xa !== null) values.xa = Number(values.xa.toFixed(8));
  }
  return teams;
}

function ratio(value: number | null, total: number | null) {
  return value !== null && total !== null && total > 0 ? value / total : null;
}

// Sheet aliases are stable even when a particular provider field is absent.
// Never substitute the denominator for a missing successful count.
export function playerMetrics(row: MatchPlayerStat, detail: PlayerDetail | undefined, team: Team | undefined, cards: Card[]) {
  const raw = detail?.stats ?? {};
  const read = (key: string, fallback: number | null = null) => {
    const field = raw[key];
    return field ? typeof field.value === "number" ? field.value : null : fallback;
  };
  const fraction = (key: string, fallback: number | null = null) => {
    const value = read(key, fallback);
    const total = raw[key]?.total ?? null;
    return { value, total, ratio: ratio(value, total) };
  };
  const passes = fraction("accurate_passes");
  const long = fraction("long_balls_accurate");
  const crosses = fraction("accurate_crosses");
  const tackles = fraction("tackles_succeeded");
  const ground = fraction("ground_duels_won");
  const aerial = fraction(raw.aerials_won ? "aerials_won" : "aerial_duels_won", row.aerialsWon);
  const dribbles = fraction("dribbles_succeeded");
  const ownCards = cards.filter(card => card.playerId === row.playerId);
  const yellows = ownCards.filter(card => /yellow/i.test(card.eventSubtype ?? "")).length;
  const reds = ownCards.filter(card => /red|second.?yellow/i.test(card.eventSubtype ?? "")).length;
  return {
    rating_title: read("rating_title", row.rating),
    minutes_played: read("minutes_played", row.minutes),
    xg: read("expected_goals", row.xg),
    xgot: read("expected_goals_on_target_variant", read("expected_goals_on_target", row.xgot)),
    xa: read("expected_assists", row.xa),
    xa_xg: read("xg_and_xa"),
    goals: read("goals", row.goals),
    assists: read("assists", row.assists),
    total_shots: read("total_shots", row.shots),
    shots_on_target: read("ShotsOnTarget", read("shots_on_target", row.shotsOnTarget)),
    blocked_shots: read("blocked_shots"),
    big_chance_missed: read("big_chance_missed_title", read("big_chance_missed")),
    chances_created: read("chances_created", row.chancesCreated),
    touches_opp_box: read("touches_opp_box", row.touchesInOppBox),
    touches: read("touches"),
    recoveries: read("recoveries", row.recoveries),
    passes_into_final_third: read("passes_into_final_third"),
    corners: read("corners"),
    passes_total: passes.total, accurate_passes: passes.value, accurate_passes_ratio: passes.ratio,
    long_balls_total: long.total, long_balls_accurate: long.value, long_balls_accurate_ratio: long.ratio,
    crosses_total: crosses.total, accurate_crosses: crosses.value, accurate_crosses_ratio: crosses.ratio,
    tackles_succeeded: tackles.value, tackles_total: tackles.total ?? read("matchstats.headers.tackles"),
    tackles_succeeded_ratio: tackles.ratio,
    clearances: read("clearances", row.clearances),
    headed_clearance: read("headed_clearance"),
    interceptions: read("interceptions", row.interceptions),
    defensive_actions: read("defensive_actions"),
    dribbled_past: read("dribbled_past"),
    duel_won: read("duel_won", row.duelsWon),
    duel_lost: read("duel_lost"),
    ground_duels_won: ground.value, ground_duels_total: ground.total, ground_duels_won_ratio: ground.ratio,
    aerial_duels_won: aerial.value, aerial_duels_total: aerial.total, aerial_duels_won_ratio: aerial.ratio,
    was_fouled: read("was_fouled", row.foulsWon),
    fouls: read("fouls"),
    dribbles_succeeded: dribbles.value, dribbles_total: dribbles.total, dribbles_succeeded_ratio: dribbles.ratio,
    dispossessed: read("dispossessed"),
    saves: read("saves", row.saves),
    goals_conceded: read("goals_conceded", row.goalsConceded),
    xgot_faced: read("expected_goals_on_target_faced", read("xgot_faced")),
    goals_prevented: read("goals_prevented"),
    keeper_diving_save: read("keeper_diving_save"),
    saves_inside_box: read("saves_inside_box"),
    keeper_sweeper: read("keeper_sweeper"),
    punches: read("punches"),
    player_throws: read("player_throws"),
    keeper_high_claim: read("keeper_high_claim"),
    yellow_card: read("yellow_card", row.yellowCards ?? (yellows || null)),
    red_card: read("red_card", row.redCards ?? (reds || null)),
    team_xg: team?.xg ?? null,
    team_xa: team?.xa ?? null,
    key_passes: row.keyPasses,
    tackles_won: read("tackles_won", row.tacklesWon),
    penalties_won: row.penaltiesWon,
    clean_sheet: row.cleanSheet,
    shots_off_target: read("ShotsOffTarget"),
    shot_blocks: read("shot_blocks"),
    expected_goals_non_penalty: read("expected_goals_non_penalty")
  };
}
