/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import { parse, type HTMLElement } from "node-html-parser";

export const sportsCalendarSlugs: Readonly<Record<number, string>> = {
  38: "bundesliga-austria",
  40: "jupiler-pro-league",
  42: "ucl",
  44: "conmebol-copa-america",
  46: "danish-superliga",
  47: "premier-league",
  48: "efl-championship",
  50: "uefa-euro",
  53: "ligue-1",
  54: "bundesliga",
  55: "seria-a",
  57: "eredivisie",
  59: "eliteserien",
  61: "primeira-liga",
  63: "rfpl",
  64: "scottish-premier-league",
  67: "allsvenskan",
  69: "swiss-super-league",
  71: "super-lig",
  73: "uel",
  74: "uefa-super-cup",
  77: "fifa-world-cup",
  86: "serie-b",
  87: "la-liga",
  108: "efl-league-one",
  110: "ligue-2",
  111: "eerste-divisie",
  132: "fa-cup",
  133: "efl-cup",
  134: "coupe-de-france",
  135: "superleague-greece",
  137: "scottish-cup",
  138: "copa-del-rey",
  140: "laliga-hypermotion",
  141: "coppa-italia",
  146: "2-bundesliga",
  149: "belgian-cup",
  185: "segunda-liga",
  186: "taca-de-portugal",
  193: "russian-cup",
  196: "ekstraklasa",
  209: "dfb-pokal",
  235: "knvb-cup",
  338: "1liga",
  10216: "uecl"
};

export function sportsCalendarUrl(slug: string) {
  return "https://www.sports.ru/football/tournament/" + slug + "/calendar/";
}

export type SportsGame = {
  id: string | null;
  home: string;
  away: string;
  homeSlug: string;
  awaySlug: string;
  at: string | null; // Day, UTC instant or explicitly postponed
  path: string;
};

function club(a?: HTMLElement | null) {
  const name = a?.text.trim().replace(/\s+/g, " ");
  const href = a?.getAttribute("href");
  const tag = href?.match(/^(?:https:\/\/www\.sports\.ru)?\/tags\/([1-9]\d{0,14})\/$/)?.[1];
  const slug = tag ? "tag:" + tag : href?.match(/^(?:https:\/\/www\.sports\.ru)?\/football\/club\/([a-z0-9_-]{1,90})\/$/)?.[1];
  return slug && name && name.length <= 96 ? { name, slug } : null;
}

function readTime(raw: string, classic: boolean) {
  if (!classic) {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(raw) || !Number.isFinite(Date.parse(raw))) return null;
    return raw.endsWith("T00:00:00Z") ? raw.slice(0, 10) : raw;
  }
  const parts = raw.match(/^(\d\d)\.(\d\d)\.(\d{4})(?:\s*\|\s*(\d\d:\d\d))?$/);
  if (!parts) return null;
  const day = [parts[3], parts[2], parts[1]].join("-");
  if (!Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) return null;
  if (!parts[4] || parts[4] === "00:00") return day;
  const time = Date.parse(day + "T" + parts[4] + ":00+03:00");
  return Number.isFinite(time) ? new Date(time).toISOString().replace(".000Z", "Z") : null;
}

export function upcomingSportsGame(at: string | null, now: Date) {
  if (!at) return true;
  return at.length === 10 ? at >= now.toISOString().slice(0, 10) : Date.parse(at) > +now;
}

// Both renderings have match links. Only the modern article id belongs to the
// Fantasy fixture namespace. Classic numeric links and data-match-sports-id do not.
function game(node: HTMLElement, classic: boolean): SportsGame | null {
  const home = club(node.querySelector(classic ? ".owner-td a.player" : ".calendar-card__home"));
  const away = club(node.querySelector(classic ? ".guests-td a.player" : ".calendar-card__away"));
  const raw = classic ? node.querySelector(".name-td")?.text.trim() : node.querySelector("time")?.getAttribute("datetime");
  const link = node.querySelector(classic ? ".score-td a.score" : ".calendar-card__match-link")?.getAttribute("href");
  const path = link?.match(/^(?:https:\/\/www\.sports\.ru)?(\/football\/match\/[a-z0-9_-]{1,200}\/)$/)?.[1];
  const id = classic ? null : node.id;
  const at = readTime(raw ?? "", classic);
  const postponed = classic ? /^перенес[её]н$/i.test(raw ?? "") : node.getAttribute("data-match-status") === "POSTPONED";
  if (!home || !away || (!at && !postponed) || !path || home.slug === away.slug || (!classic && !/^[1-9]\d{0,14}$/.test(id ?? ""))) return null;
  return { id, home: home.name, away: away.name, homeSlug: home.slug, awaySlug: away.slug, path, at: postponed ? null : at };
}

export function parseSportsCalendar(html: string, slug: string, season: string, now: Date) {
  const doc = parse(html);
  const url = sportsCalendarUrl(slug);
  const articles = doc.querySelectorAll("article.calendar-card");
  const classic = !articles.length;
  const selected = doc.querySelectorAll("a[selected]").find(a => a.getAttribute("href")?.startsWith(url + "?s="));
  const seenSeason = classic ? selected?.text.trim() : doc.querySelector("title")?.text.match(/\b20\d\d(?:\/20\d\d)?\b/)?.[0];
  if (!seenSeason) throw new Error("FORMAT");
  if (seenSeason !== season) throw new Error("SEASON");
  const rows = classic ? doc.querySelectorAll("table.stat-table tbody tr") : articles;
  let rejected = 0;
  const games: SportsGame[] = [];
  for (const row of rows) {
    if (classic ? !/^-\s*:\s*-$/.test(row.querySelector(".score-td a.score b")?.text.trim() ?? "")
      : !["NOT_STARTED", "POSTPONED"].includes(row.getAttribute("data-match-status") ?? "")) continue;
    const parsed = game(row, classic);
    if (!parsed) rejected++;
    else if (upcomingSportsGame(parsed.at, now)) games.push(parsed);
  }
  let next: string | null = null;
  const prefix = selected?.getAttribute("href");
  if (classic && prefix && /^\d{1,12}$/.test(prefix.slice(url.length + 3))) {
    // Older pages expose a single month. Follow at most one advertised month,
    // built from a numeric season and month on this same tournament only.
    const options = new Set(doc.querySelectorAll("a[href]").map(a => a.getAttribute("href")));
    for (let offset = 1; offset <= 3; offset++) {
      const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
      const target = prefix + "&m=" + (first.getUTCMonth() + 1);
      const month = first.toISOString().slice(0, 7);
      if (games.some(g => g.at?.startsWith(month))) break;
      if (options.has(target)) { next = target; break; }
    }
  }
  return { games, next, rejected };
}

export const calendarByteLimit = 5 * 1024 * 1024;

export async function fetchSportsCalendar(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    headers: { "User-Agent": "Fantasy-Scout-Schedule/1.0", Accept: "text/html" },
    redirect: "error", cache: "no-store", signal
  });
  const denied = [401, 403, 429].includes(response.status);
  if (!response.ok || !response.body || !response.headers.get("content-type")?.toLowerCase().startsWith("text/html")
      || Number(response.headers.get("content-length")) > calendarByteLimit) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(denied ? "DENIED" : "RESPONSE");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length).toString("utf8");
      length += value.byteLength;
      if (length > calendarByteLimit) throw new Error("SIZE");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
