/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import { Prisma } from "@prisma/client";

// Reviewed FotMob IDs and display names. The UEFA draw and the final score
// independently establish the ordered opponents. No match or roster is inferred.
// https://www.fotmob.com/teams/6017/overview/vikingur-reykjavik
// https://www.fotmob.com/teams/5755/overview/gyori-eto
// https://www.uefa.com/uefachampionsleague/match/2048632--vikingur-r-vs-gyori-eto/
// https://www.sports.ru/football/match/1947926/
const clubs = [
  { side: "home", id: 6017n, name: "Víkingur Reykjavík" },
  { side: "away", id: 5755n, name: "Györi ETO" }
] as const;
const matchId = 1000022646n;

export async function repairReviewedUclClubs(tx: Prisma.TransactionClient, apply = false) {
  const [home, away] = clubs;
  const [row] = await tx.$queryRaw<{ home: string; away: string }[]>`
    SELECT h.name AS home, a.name AS away
    FROM matches m JOIN teams h ON h.id = m.home_team_id JOIN teams a ON a.id = m.away_team_id
    WHERE m.id = ${matchId} AND m.source = 'fotmob' AND m.raw_ref = ${String(matchId)}
      AND m.league_id = 42 AND m.season = '2026/2027' AND m.round = '1st Qualifying Round'
      AND m.utc_time = TIMESTAMP '2026-07-07 19:00:00' AND m.match_date = m.utc_time
      AND m.status = 'FINISHED' AND m.started AND m.finished AND NOT m.cancelled
      AND m.home_score = 1 AND m.away_score = 0
      AND h.source = 'fotmob' AND h.id = ${home.id} AND h.raw_ref = ${String(home.id)}
      AND a.source = 'fotmob' AND a.id = ${away.id} AND a.raw_ref = ${String(away.id)}
    ${apply ? Prisma.sql`FOR SHARE OF m FOR NO KEY UPDATE OF h, a` : Prisma.empty}
  `;
  if (!row) throw Error("Reviewed UCL fixture or club references changed");

  // Reject duplicate source references, a second fixture, and namesakes under
  // a different ID, including unaccented and Hungarian spellings of Győri ETO.
  const conflicts = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM teams
    WHERE id NOT IN (${home.id}, ${away.id}) AND (
      (source = 'fotmob' AND raw_ref IN (${String(home.id)}, ${String(away.id)})) OR
      regexp_replace(lower(normalize(name, NFKD)), '[^a-z0-9]', '', 'g')
        IN ('vikingurreykjavik', 'gyorieto', 'gyorietofc', 'etofcgyor'))
    UNION ALL
    SELECT 1 FROM matches WHERE id <> ${matchId} AND (
      (source = 'fotmob' AND raw_ref = ${String(matchId)}) OR
      (league_id = 42 AND season = '2026/2027' AND utc_time::date = DATE '2026-07-07'
        AND home_team_id IN (${home.id}, ${away.id}) AND away_team_id IN (${home.id}, ${away.id})))
    LIMIT 1
  `;
  if (conflicts.length) throw Error("Conflicting UCL fixture or club identity");
  const changes = clubs.flatMap(({ side, id, name }) => {
    const before = row[side];
    if (before === name) return [];
    if (before !== `FotMob team ${id}`) throw Error("Protected club name " + id);
    return [{ teamId: String(id), before, after: name }];
  });
  if (apply) for (const { teamId, before, after } of changes) {
    const updated = await tx.coreTeam.updateMany({
      where: { id: BigInt(teamId), source: "fotmob", rawRef: teamId, name: before }, data: { name: after }
    });
    if (updated.count !== 1) throw Error("Concurrent club identity change " + teamId);
  }
  return { matchId: String(matchId), changes, changed: apply ? changes.length : 0 };
}
