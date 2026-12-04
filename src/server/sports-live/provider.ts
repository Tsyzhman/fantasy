// @spec spec://modules/machete/FEAT-011-sports-live#source
import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import { SPORTS_RU_SQUAD_PUBLICATION_DELAY_MS, sportsRuGraphqlRequest } from "@/lib/providers/sports-ru-fantasy";
import { roundPoints, type Pick, type RoundSquad } from "./impact";

export type Tour = { id: string; name: string; status: string; startedAt: string };
export type Team = { archived?: boolean; id: string; name: string; seasonScoreInfo: { place: number; placeDiff: number | null; totalPlaces: number } | null;
  season: { id: string; tournament: { name: string }; tours: Tour[]; info: { constraints: { totalPlayersCount: number } } } };
type RatingRow = { squad: { id: string }; scoreInfo: { place: number } };
type PlayerRow = { seasonPlayer: { id: string; name: string; role: string; statObject?: { id: string }; team: { name: string } };
  isCaptain: boolean; isViceCaptain: boolean; isStarting: boolean; isPointsCount: boolean;
  substitutePriority: number | null; playedMatchesTour: number; tourScore: { score: number } | null; score: number | null };
type Info = { tour: { id: string }; squad: { id: string }; players: PlayerRow[];
  scoreInfo: { score: number | null; pointsAfterTour: number | null; placeAfterTour?: number | null; placeAfterTourDiff?: number | null } | null };

const ttl = 60_000;
const width = 10;
const limit = 20;
function cache<T>(maxEntries: number, maxBytes: number) {
  return new ExpiringPromiseCache<string, T>({ maxEntries, maxBytes, estimateBytes: value => Buffer.byteLength(JSON.stringify(value)) });
}
const profiles = cache<Team[]>(128, 2 * 1024 * 1024);
const ratings = cache<RatingRow[]>(256, 512 * 1024);
const squads = cache<RoundSquad | null>(1024, 6 * 1024 * 1024);
const quote = JSON.stringify;
const numberOrNull = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
export async function query<T>(fields: string) {
  const result = await sportsRuGraphqlRequest<{ fantasyQueries: T }>("https://www.sports.ru/gql/graphql/",
    `{ fantasyQueries { ${fields} } }`, (url, init) => fetch(url, { ...init, cache: "no-store" }));
  return result.fantasyQueries;
}

export function selectRounds(tours: Tour[], now: number) {
  const started = tours.filter(t => Date.parse(t.startedAt) <= now).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const [tour, previous] = started;
  if (!tour || !["IN_PROGRESS", "FINISHED"].includes(tour.status) || Date.parse(tour.startedAt) + SPORTS_RU_SQUAD_PUBLICATION_DELAY_MS > now) return null;
  return { tour, previous };
}

export function readTeams(profileId: string) {
  return profiles.getOrCreate(profileId, ttl, async () => {
    const data = await query<{ squads: Team[] }>(`squads(input:{userID:${quote(profileId)},isActiveTournament:true}){
      id name seasonScoreInfo{place placeDiff totalPlaces} season{id tournament{name} tours{id name status startedAt} info{constraints{totalPlayersCount}}} }`);
    return data.squads;
  });
}

export function rankPages(place: number, total: number) {
  if (!Number.isSafeInteger(place) || !Number.isSafeInteger(total) || place < 1 || place > total) return [];
  const first = Math.max(1, Math.min(place - width, total - limit));
  const last = Math.min(total, first + limit);
  const pages = [];
  for (let page = Math.ceil(first / width); page <= Math.ceil(last / width); page++) pages.push(page);
  return pages;
}

export async function neighbours(team: Team) {
  const info = team.seasonScoreInfo;
  if (!info) return [];
  const pages = rankPages(info.place, info.totalPlaces);
  const rows = await Promise.all(pages.map(page => ratings.getOrCreate(`${team.season.id}:${page}`, ttl, async () => {
    const data = await query<{ rating: { squads: { list: RatingRow[] } } }>(`rating{squads(input:{entityID:${quote(team.season.id)},
      entityType:SEASON,sortOrder:DESC,pageSize:${width},pageNum:${page}}){list{squad{id} scoreInfo{place}}}}`);
    return data.rating.squads.list;
  })));
  const unique = new Set(rows.flat().filter(r => r.squad.id !== team.id && r.scoreInfo.place > 0)
    .sort((a, b) => Math.abs(a.scoreInfo.place - info.place) - Math.abs(b.scoreInfo.place - info.place)).map(r => r.squad.id));
  return [...unique].slice(0, limit);
}

const fields = `squad{id} tour{id} scoreInfo{score placeAfterTour placeAfterTourDiff} players{seasonPlayer{id name role statObject{id} team{name}}
  score tourScore{score} isCaptain isViceCaptain isStarting isPointsCount substitutePriority playedMatchesTour}`;

export function normalizeSquad(id: string, tour: string, size: number, info: Info | null, before: number | null, finished = true): RoundSquad | null {
  if (info?.squad.id !== id || info.tour.id !== tour || !size || info.players?.length !== size) return null;
  const picks: Pick[] = [];
  for (const row of info.players) {
    const p = row?.seasonPlayer;
    if (!p?.id || typeof row.isStarting !== "boolean" || typeof row.isPointsCount !== "boolean") return null;
    picks.push({ id: p.id, statId: p.statObject?.id ?? null, name: p.name, club: p.team?.name ?? "", role: p.role, starting: row.isStarting,
      captain: row.isCaptain, vice: row.isViceCaptain, counted: row.isPointsCount, played: row.playedMatchesTour,
      priority: row.substitutePriority, base: numberOrNull(row.tourScore?.score), score: numberOrNull(row.score) });
  }
  if (new Set(picks.map(p => p.id)).size !== size) return null;
  return { id, before, finalRank: numberOrNull(info.scoreInfo?.placeAfterTour), finalDelta: numberOrNull(info.scoreInfo?.placeAfterTourDiff), officialPoints: numberOrNull(info.scoreInfo?.score), points: roundPoints(picks, numberOrNull(info.scoreInfo?.score), finished), picks };
}

export async function readBatch(seasonId: string, size: number, tour: { id: string; status: string }, previousId: string | null, ids: string[]) {
  const missing: string[] = [];
  let pending: Promise<Map<string, RoundSquad | null>> | undefined;
  async function fetchMissing() {
    const body = missing.map((id, i) => {
      const current = `c${i}:squadTourInfo(input:{squadID:${quote(id)},tourID:${quote(tour.id)}}){${fields}}`;
      return previousId ? `${current} b${i}:squadTourInfo(input:{squadID:${quote(id)},tourID:${quote(previousId)}}){squad{id} tour{id} scoreInfo{pointsAfterTour}}` : current;
    }).join(" ");
    const data = await query<Record<string, Info | null>>(body);
    return new Map(missing.map((id, i) => {
      const b = data[`b${i}`];
      const before = !previousId ? 0 : b?.squad.id === id && b.tour.id === previousId ? numberOrNull(b.scoreInfo?.pointsAfterTour) : null;
      return [id, normalizeSquad(id, tour.id, size, data[`c${i}`], before, tour.status === "FINISHED")];
    }));
  }
  // Collect just the misses in this batch. Adjacent managers reuse each squad's in-flight promise.
  return Promise.all(ids.map(id => squads.getOrCreate([seasonId, tour.id, tour.status, previousId, id].join(":"), ttl, async () => {
    missing.push(id);
    pending ??= Promise.resolve().then(fetchMissing);
    return (await pending).get(id) ?? null;
  })));
}
