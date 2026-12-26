/**
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#player-identity
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
 */
import { Prisma, PrismaClient } from "@prisma/client";
import { repairReviewedUclClubs } from "../src/core_data/reviewed-ucl-clubs";
import { readPublicPlayerPage } from "../src/providers/fotmob/public-player-page";
import { reviewedSportsIdentities, type ReviewedSportsIdentity } from "../src/machete/reviewed-sports-identities";
import { normalizeFantasyPlayerIdentityName as normalized } from "../src/machete/player-identity";
import { enqueueCurrentXiTeamsSnapshotRefresh } from "../src/machete/fantasy-player-pool-refresh-queue";
import { recoverSportsRuMatchStats } from "../src/machete/sports-ru-match-recovery";
import { sportsRuGraphqlRequest } from "../src/lib/providers/sports-ru-fantasy";

const season = "2026/2027";
const db = new PrismaClient();
const apply = process.argv.includes("--apply");
const mode = process.argv.find(arg => ["fpl", "sports", "europa", "price-gaps", "history-gaps", "league-roster", "ucl-clubs"].includes(arg));
const txOptions = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 25_000 };
const one = (result: { count: number }) => {
  if (result.count !== 1) throw Error("Concurrent identity change. Recheck before retry.");
};
const ensure = (ok: unknown, reason: string) => { if (!ok) throw Error(reason); };
const date = (value: Date | null) => value?.toISOString().slice(0, 10);

// Player code, local ID, club and the official position are deliberately separate.
// Name exceptions and loans were checked against the public Premier League and club profiles.
// https://www.premierleague.com/en/players/604211/tymur-tutierov/overview
// https://www.evertonfc.com/news/2026/october/24/under-21s-goalkeeper-pickford-makes-loan-switch/
// https://www.tottenhamhotspur.com/player/536108/luca-gunter/overview
// https://www.liverpoolfc.com/teams/mens-team/luke-chambers
const fpl = [
  ["668", "604211", 1421003n, 8472n, "MID", "Tymur Tutierov", "Timur Tuterov"],
  ["670", "616109", 1682325n, 8455n, "DEF", "Olutayo Subuloye"],
  ["671", "536108", 1524184n, 8586n, "GK", "Luca Gunter"],
  ["674", "605845", 1692749n, 9879n, "GK", "Dino Kaiser"],
  ["675", "629583", 1720859n, 8472n, "MID", "Tom Proctor"],
  ["676", "565410", 1797386n, 8668n, "GK", "George Pickford"],
  ["677", "232356", 1341017n, 8472n, "DEF", "Jenson Jones"],
  ["678", "462491", 1249634n, 8650n, "DEF", "Luke Chambers"],
  ["679", "595085", 1844097n, 10203n, "MID", "Grady McDonnell"]
] as const;

async function reconcileFpl() {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('fantasy-scout:fpl:price-sync'))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('fantasy-scout:fpl:official-score-sync'))`;
    const contest = await tx.fantasyContest.findUniqueOrThrow({
      where: { provider_leagueId_season: { provider: "FPL", leagueId: 47n, season } }
    });
    let prices = 0, scores = 0;
    for (const [providerPlayerId, code, id, teamId, position, display, name] of fpl) {
      const match = { contestId: contest.id, provider: "FPL", providerPlayerId };
      const row = await tx.fantasyPlayerPrice.findFirstOrThrow({ where: match });
      const map = await tx.providerEntityMap.findFirstOrThrow({ where: {
        contestId: contest.id, provider: "FPL", providerEntityType: "PLAYER", internalEntityType: "PLAYER",
        providerSeason: season, providerEntityId: providerPlayerId, providerEntityCode: code
      } });
      const player = await tx.corePlayer.findUniqueOrThrow({ where: { id } });
      ensure(normalized(player.name) === normalized(name ?? display) && normalized(row.normalizedName) === normalized(display)
        && row.teamId === teamId && row.position === position && row.leagueId === 47n && row.season === season
        && Date.now() - +row.lastSeenAt < 13 * 3600000, "FPL source changed " + providerPlayerId);
      const competing = await tx.fantasyPlayerPrice.count({ where: { contestId: contest.id, playerId: id, NOT: { id: row.id } } });
      const otherMap = await tx.providerEntityMap.count({ where: {
        provider: "FPL", contestId: contest.id, internalEntityType: "PLAYER", internalEntityId: String(id), NOT: { id: map.id }
      } });
      ensure(!competing && !otherMap, "Conflicting FPL binding " + providerPlayerId);
      if (row.playerId !== id || map.internalEntityId !== String(id) || map.status !== "MATCHED") {
        ensure(!row.playerId && !map.internalEntityId && map.status === "UNMATCHED" && !map.matchedBy, "Protected FPL binding");
        prices++;
        if (apply) {
          one(await tx.providerEntityMap.updateMany({ where: { id: map.id, status: "UNMATCHED", internalEntityId: null },
            data: { status: "MATCHED", matchedBy: "REVIEWED_FPL_CODE_CLUB_2026", confidence: 1, internalEntityId: String(id) } }));
          one(await tx.fantasyPlayerPrice.updateMany({ where: { id: row.id, playerId: null }, data: { playerId: id } }));
        }
      }
      const where = { ...match, status: "OFFICIAL", playerId: null };
      const pending = await tx.fantasyProviderPlayerMatchScore.count({ where });
      if (apply && pending) {
        const updated = await tx.fantasyProviderPlayerMatchScore.updateMany({ where, data: { playerId: id } });
        ensure(updated.count === pending, "Changed score count");
      }
      scores += pending;
    }
    return { prices, scores };
  }, txOptions);
}

// Exact Sports.ru fantasy ID, verified club and FotMob profile. Confirm the
// independent public date on every run. No inactive membership is activated.
const reviewedPriceGaps = [
  [69011, 8658, 1859721], [76674, 9817, 1682322], [76677, 8344, 1701638], [76678, 8411, 2385223],
  [76770, 8655, 1699525], [76771, 8451, 1821439], [76773, 8659, 1692343], [76775, 8344, 1963809],
  [76776, 8411, 1726958], [76777, 8657, 2481981], [76778, 9841, 2356573], [76779, 8549, 1683901],
  [76799, 10172, 2122487], [76800, 8451, 2298210], [76801, 8655, 2135962], [76802, 8657, 2496764],
  [75275, 49694, 2506259], [75280, 168719, 2506256], [75283, 168719, 2506261]
] as const;

async function reconcilePriceGaps() {
  const leagueIds = [48n, 63n];
  const rows = await db.fantasyPlayerPrice.findMany({ where: {
    provider: "SPORTS_RU", season, leagueId: { in: leagueIds },
    providerPlayerId: { in: reviewedPriceGaps.map(([key]) => String(key)) }
  } });
  const verified: ReviewedSportsIdentity[] = [];
  const keys = new Map<string, string>();
  for (const [source, team, target] of reviewedPriceGaps) {
    const matches = rows.filter(r => r.providerPlayerId === String(source));
    const row = matches[0];
    const id = BigInt(target), club = BigInt(team);
    if (!matches.length || (row.playerId === id && row.teamId === club)) continue;
    if (matches.length !== 1 || !row.providerStatPlayerId || row.playerId || keys.has(row.providerStatPlayerId))
      throw new Error("Ambiguous price " + source);
    const profile = await readPublicPlayerPage(id);
    const born = profile.birthDate?.utcTime?.slice(0, 10);
    if (!born || born !== date(row.providerBirthDate)) throw Error("Profile mismatch " + source);
    verified.push({ id, club, born, stat: row.providerStatPlayerId, name: profile.name,
      slug: normalized(profile.name).replaceAll(" ", "-") });
    keys.set(row.providerStatPlayerId, row.id);
    await new Promise(resolve => setTimeout(resolve, 450));
  }
  return reconcileSports(verified, leagueIds, keys);
}

async function reconcileSports(records = reviewedSportsIdentities, leagues = [42n, 47n, 63n], keys?: Map<string,string>) {
  return db.$transaction(async tx => {
    const teams = new Map<bigint, Set<bigint>>();
    const prices = await tx.fantasyPlayerPrice.findMany({ where: {
      provider: "SPORTS_RU", season, leagueId: { in: leagues },
      providerStatPlayerId: { in: records.map(r => r.stat) }, ...(keys ? { id: { in: [...keys.values()] } } : {})
    } });
    let linked = 0;
    const catalogAdded = new Set<bigint>(), birthdays = new Set<bigint>();
    for (const row of prices) {
      const record = records.find(entry => entry.stat === row.providerStatPlayerId)!;
      if (keys && keys.get(record.stat) !== row.id) throw Error("Price changed during verification");
      const { id, club, born, name, slug } = record;
      if (row.playerId === id && row.teamId === club) continue;
      ensure(!row.playerId && (!row.teamId || row.teamId === club) && date(row.providerBirthDate) === born
        && +row.lastSeenAt >= Date.now() - 48 * 3600000, "Price or date conflict " + record.stat);
      const map = await tx.providerEntityMap.findFirstOrThrow({ where: {
        provider: "SPORTS_RU", providerSeason: season, contestId: row.contestId, providerEntityId: row.id,
        providerEntityType: "FANTASY_PLAYER_PRICE", internalEntityType: "PLAYER"
      } });
      ensure(map.status === "UNMATCHED" && !map.internalEntityId && !map.matchedBy, "Protected Sports.ru mapping " + record.stat);
      const clubIds = await tx.fantasyPlayerPrice.findMany({ where: {
        contestId: row.contestId, teamName: row.teamName, teamId: { not: null }
      }, select: { teamId: true }, distinct: ["teamId"] });
      ensure(clubIds.length === 1 && clubIds[0].teamId === club, "Unconfirmed club " + record.stat);
      ensure(await tx.leagueSeasonTeam.count({ where: { leagueId: row.leagueId, season, teamId: club, active: true } }) === 1, "Inactive club");
      ensure(!await tx.fantasyPlayerPrice.count({ where: { contestId: row.contestId, playerId: id } })
        && !await tx.providerEntityMap.count({ where: { contestId: row.contestId, internalEntityType: "PLAYER", internalEntityId: String(id) } }),
        "Duplicate identity " + record.stat);
      const birthDate = new Date(born);
      const player = await tx.corePlayer.findUnique({ where: { id } });
      if (player) {
        ensure(normalized(player.name) === normalized(name) && player.source === "fotmob"
          && (!player.birthDate || date(player.birthDate) === born), "Catalog conflict " + record.stat);
        if (!player.birthDate) {
          if (apply) one(await tx.corePlayer.updateMany({ where: { id, birthDate: null }, data: { birthDate } }));
          birthdays.add(id);
        }
      } else {
        const peers = await tx.corePlayer.findMany({ where: { birthDate }, select: { name: true } });
        ensure(!peers.some(p => normalized(p.name) === normalized(name)), "Existing namesake " + record.stat);
        if (apply) await tx.corePlayer.create({ data: {
          id, name, source: "fotmob", birthDate, rawRef: "https://www.fotmob.com/players/" + id + "/" + slug
        } });
        catalogAdded.add(id);
      }
      if (apply) {
        one(await tx.providerEntityMap.updateMany({ where: { id: map.id, status: "UNMATCHED", internalEntityId: null },
          data: { status: "MATCHED", matchedBy: "REVIEWED_STAT_ID_CLUB_DOB", confidence: 1, internalEntityId: String(id) } }));
        one(await tx.fantasyPlayerPrice.updateMany({ where: { id: row.id, playerId: null },
          data: { playerId: id, teamId: club } }));
      }
      linked++;
      const updated = teams.get(row.leagueId) ?? new Set<bigint>();
      updated.add(club);
      teams.set(row.leagueId, updated);
    }
    if (keys && prices.length !== keys.size) throw Error("Price snapshot changed during verification");
    // The daily pipeline owns publication. Repairs must never start a full background calculation.
    if (apply && !keys) for (const [leagueId, ids] of teams) {
      await enqueueCurrentXiTeamsSnapshotRefresh(tx, { leagueId, season, teamIds: [...ids] });
    }
    return { linked, catalogAdded: catalogAdded.size, birthdays: birthdays.size,
      affectedClubs: [...teams].map(([id, entries]) => [String(id), entries.size]) };
  }, txOptions);
}

async function repairEuropa() {
  const leagueId = 73n, teamId = 8678n, playerId = 1789699n, matchId = 6112327n;
  const fixture = await db.fantasyProviderFixture.findFirstOrThrow({ where: {
    provider: "SPORTS_RU", providerFixtureId: "102951044", providerHomeTeamId: "afc_bournemouth",
    matchId, mappingStatus: "MATCHED", status: "CLOSED", homeTeamId: teamId, awayTeamId: 6033n,
    contest: { leagueId, season, provider: "SPORTS_RU" }
  }, select: { match: { select: { finished: true } } } });
  if (fixture.match?.finished) return { recovered: 0, unchanged: true };
  const query = '{fantasyQueries{tour(id:"2766"){season{id} matches{id matchStatus home{team{id} lineup(skipPreview:true){lineupStarting jerseyNumber player{id dateOfBirth} stat{minutesPlayed}}}}}}}';
  type Row = { lineupStarting: boolean; jerseyNumber: string; player: { id: string; dateOfBirth: string }; stat: { minutesPlayed: number } };
  type Tour = { season: { id: string }; matches: { id: string; matchStatus: string; home: { team: { id: string }; lineup: Row[] } }[] };
  const result = await sportsRuGraphqlRequest<{ fantasyQueries: { tour: Tour } }>("https://www.sports.ru/gql/graphql/", query, fetch);
  const tour = result.fantasyQueries.tour;
  const match = tour.matches.find(m => m.id === "102951044");
  ensure(tour.season.id === "86" && match?.matchStatus === "CLOSED" && match.home.team.id === "afc_bournemouth"
    && match.home.lineup.filter(row => row.player?.id === "harold_william" && row.player.dateOfBirth === "2007-05-31"
      && row.lineupStarting && String(row.jerseyNumber) === "56" && row.stat?.minutesPlayed === 63).length === 1, "Protocol mismatch");
  const name = "Harold William", birthDate = new Date("2007-05-31");
  await db.$transaction(async tx => {
    const known = await tx.corePlayer.findUnique({ where: { id: playerId } });
    ensure(!known || (known.name === name && date(known.birthDate) === "2007-05-31"), "Player conflict");
    ensure(!await tx.corePlayer.count({ where: { name, birthDate, NOT: { id: playerId } } }), "Duplicate player");
    if (!apply) return;
    if (!known) await tx.corePlayer.create({ data: { id: playerId, name, birthDate, source: "fotmob",
      rawRef: "https://www.fotmob.com/en-GB/players/1789699/harold-william" } });
    await tx.teamPlayerSeason.createMany({ skipDuplicates: true, data: [
      { leagueId, season, teamId, playerId, active: false, isStarter: false, position: "DEF", source: "sports.ru", shirtNumber: 56 }
    ] });
  }, txOptions);
  return apply ? recoverSportsRuMatchStats(db, { leagueId, season }, "86") : { verified: true };
}

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#mapping */
async function repairReviewedLeagueRoster() {
  // Club and competition independently confirm the first-team left back, shirt 26.
  // https://www.malagacf.com/jugadores/oscar-gonzalez
  // https://www.laliga.com/es-GB/partido/temporada-2026-2027-laliga-ea-sports-malaga-cf-fc-barcelona-16
  const scope = { leagueId: 87n, teamId: 9864n, season };
  const playerId = 2472759n;
  return db.$transaction(async tx => {
    if (!apply) await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '2s'");
    if (apply) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`starting-xi:${scope.leagueId}:${season}:${scope.teamId}`}))`;
    const member = await tx.teamPlayerSeason.findUniqueOrThrow({
      where: { leagueId_season_teamId_playerId: { ...scope, playerId } }, include: { player: true, seasonTeam: true }
    });
    if (member.active) return { changed: 0 };
    ensure(member.seasonTeam.active && member.player.name === "Óscar González" && member.player.source === "fotmob"
      && !member.isStarter && member.shirtNumber === 26 && member.position === "Defender", "League identity changed");
    ensure(await tx.leagueSeason.count({ where: { leagueId: scope.leagueId, season, isCurrent: true } }) === 1,
      "Registration season has closed");
    ensure(!await tx.teamPlayerSeason.count({ where: { season, active: true, OR: [
      { playerId, teamId: { not: scope.teamId } }, { ...scope, shirtNumber: 26 }
    ] } }), "Conflicting active registration");
    const evidence = await tx.matchPlayerStat.findMany({
      where: { playerId, minutes: { gt: 0 }, match: { season, finished: true, cancelled: false } },
      orderBy: { match: { matchDate: "desc" } }, take: 10,
      select: { matchId: true, teamId: true, started: true, shirtNumber: true, match: { select: {
        leagueId: true, homeTeamId: true, awayTeamId: true, matchDate: true
      } } }
    });
    const last = evidence[0]?.match.matchDate;
    ensure(last && last <= new Date() && Date.now() - +last < 30 * 86400_000 && evidence.every(r => r.teamId === scope.teamId)
      && evidence.some(r => r.matchId === 5868167n && r.match.leagueId === 87n && r.match.homeTeamId === scope.teamId &&
        r.match.awayTeamId === 8634n && r.started && r.shirtNumber === 26)
      && evidence.some(r => r.matchId === 1000024665n && r.match.leagueId === 138n && r.match.awayTeamId === scope.teamId &&
        r.started && r.shirtNumber === 26), "Reviewed matches changed or expired");
    if (apply) one(await tx.teamPlayerSeason.updateMany({
      where: { ...scope, playerId, active: false, isStarter: false }, data: { active: true }
    }));
    return { verified: 1, changed: apply ? 1 : 0 };
  }, txOptions);
}

async function main() {
  if (!mode) throw Error("Choose fpl, sports, price-gaps, history-gaps, league-roster, ucl-clubs or europa. Preview is the default.");
  if (mode === "ucl-clubs") {
    const result = await db.$transaction(async tx => {
      if (!apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '4s'`;
      await tx.$executeRaw`SET LOCAL lock_timeout = '400ms'`;
      return repairReviewedUclClubs(tx, apply);
    }, txOptions);
    console.log(JSON.stringify({ mode, apply, ...result }));
    return;
  }
  if (mode === "league-roster") {
    console.log(JSON.stringify({ mode, apply, ...await repairReviewedLeagueRoster() }));
    return;
  }
  if (mode === "history-gaps") {
    const { recoverMissingPlayerHistory } = await import("../src/providers/fotmob/verified-player-history");
    const scope = { leagueId: 61n, season };
    const summary = await recoverMissingPlayerHistory(db, [scope], apply);
    console.log(JSON.stringify({ mode, apply, ...summary }));
    if (apply && summary.recovered && !summary.errors) {
      // Validate just the repaired scope. No model or player pool publication.
      const { runFantasyDataQualityAudit } = await import("../src/machete/data_quality_audit");
      const { quality } = await runFantasyDataQualityAudit(db, scope);
      console.log(JSON.stringify({ players: quality.players, forecasts: quality.forecasts.available, passed: quality.betaGate.passed }));
    }
    return;
  }
  const result = await (mode === "price-gaps" ? reconcilePriceGaps() : mode === "fpl" ? reconcileFpl() : mode === "sports" ? reconcileSports() : repairEuropa());
  console.log(JSON.stringify({ mode, apply, ...result }));
}
main().catch(error => {
  console.error(error instanceof Error ? error.message.slice(-300) : "Reconciliation failed");
  process.exitCode = 1;
}).finally(() => db.$disconnect());
