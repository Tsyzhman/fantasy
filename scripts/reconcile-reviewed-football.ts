/**
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#player-identity
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
 */
import { Prisma, PrismaClient } from "@prisma/client";
import { reviewedSportsIdentities } from "../src/machete/reviewed-sports-identities";
import { normalizeFantasyPlayerIdentityName as normalized } from "../src/machete/player-identity";
import { enqueueCurrentXiTeamsSnapshotRefresh } from "../src/machete/fantasy-player-pool-refresh-queue";
import { recoverSportsRuMatchStats } from "../src/machete/sports-ru-match-recovery";
import { sportsRuGraphqlRequest } from "../src/lib/providers/sports-ru-fantasy";

const season = "2026/2027";
const db = new PrismaClient();
const apply = process.argv.includes("--apply");
const mode = process.argv.find(arg => ["fpl", "sports", "europa"].includes(arg));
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

async function reconcileSports() {
  return db.$transaction(async tx => {
    const teams = new Map<bigint, Set<bigint>>();
    const prices = await tx.fantasyPlayerPrice.findMany({ where: {
      provider: "SPORTS_RU", season, leagueId: { in: [42n, 47n, 63n] },
      providerStatPlayerId: { in: reviewedSportsIdentities.map(r => r.stat) }
    } });
    let linked = 0;
    const catalogAdded = new Set<bigint>(), birthdays = new Set<bigint>();
    for (const row of prices) {
      const record = reviewedSportsIdentities.find(entry => entry.stat === row.providerStatPlayerId)!;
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
    if (apply) for (const [leagueId, ids] of teams) {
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

async function main() {
  if (!mode) throw Error("Choose fpl, sports or europa. Preview is the default.");
  const result = await (mode === "fpl" ? reconcileFpl() : mode === "sports" ? reconcileSports() : repairEuropa());
  console.log(JSON.stringify({ mode, apply, ...result }));
}
main().catch(error => {
  console.error(error instanceof Error ? error.message.slice(-300) : "Reconciliation failed");
  process.exitCode = 1;
}).finally(() => db.$disconnect());
