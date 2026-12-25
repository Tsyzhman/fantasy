/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import { boundedText } from "@/lib/providers/bounded-text";
// FotMob's published "Sync to calendar" feed. UID and URL must independently
// identify the same game. Neither team names nor other providers supply IDs.
export type PublishedGame = {
  id: bigint; year: number; kickoff: Date; home: string; away: string;
};

function instant(value: string) {
  const match = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(value);
  if (!match) throw new Error("Missing calendar UTC time");
  const iso = match[1] + "-" + match[2] + "-" + match[3] + "T" + match[4] + ":" + match[5] + ":" + match[6] + ".000Z";
  const date = new Date(iso);
  if (!Number.isFinite(+date) || date.toISOString() !== iso) throw new Error("Invalid calendar date");
  return date;
}

export function calendarTeam(value: string) {
  return value.replace(/^\p{Regional_Indicator}{2}\s*/u, "").replace(/\\([,;\\])/g, "$1").trim().normalize("NFC");
}

// Strict subset of RFC 5545 used by the published feed. Unknown properties are
// skipped, URLs are compared as strings and never followed.
export function parsePublishedCalendar(input: string): PublishedGame[] {
  const lines = input.replace(/^\uFEFF/, "").trim().replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  if (lines.shift() !== "BEGIN:VCALENDAR" || lines.pop() !== "END:VCALENDAR" ||
      !lines.includes("PRODID:-//FOTMOB//FOTMOB 1.0//EN") || !lines.includes("METHOD:PUBLISH"))
    throw new Error("Invalid FotMob calendar");
  const entries = new Map<string, PublishedGame>();
  let fields: Map<string, string> | undefined;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT" && !fields) {
      fields = new Map();
    } else if (line === "END:VEVENT" && fields) {
      const id = /^([1-9]\d{0,14})@fotmob\.com$/.exec(fields.get("UID") ?? "")?.[1];
      const url = "https://www.fotmob.com/match/" + id;
      const [link, competition] = (fields.get("DESCRIPTION") ?? "").split(/\\n/i);
      const year = Number(/ (20\d\d)$/.exec(competition ?? "")?.[1]);
      const teams = (fields.get("SUMMARY") ?? "").replace(/^⚽️?\s*/u, "")
        .replace(/\s+\(\d+\s*-\s*\d+\).*$/, "").split(" - ").map(calendarTeam);
      if (!id || fields.get("URL") !== url || link !== url || !year || fields.get("STATUS") === "CANCELLED" ||
          teams.length !== 2 || teams.some(t => !t || t.length > 150) || teams[0] === teams[1])
        throw new Error("Unverified calendar event");
      const kickoff = instant(fields.get("DTSTART") ?? "");
      const previous = entries.get(id);
      if (previous && (+previous.kickoff !== +kickoff || previous.home !== teams[0] ||
          previous.away !== teams[1] || previous.year !== year)) throw new Error("Conflicting calendar event");
      entries.set(id, { id: BigInt(id), home: teams[0], away: teams[1], year, kickoff });
      if (entries.size > 700) throw new Error("Too many calendar entries");
      fields = undefined;
    } else if (line.startsWith("BEGIN:") || line.startsWith("END:")) {
      throw new Error("Invalid calendar structure");
    } else if (fields) {
      const index = line.indexOf(":");
      const key = line.slice(0, index);
      if (!["UID", "URL", "STATUS", "SUMMARY", "DESCRIPTION", "DTSTART"].includes(key)) continue;
      if (fields.has(key)) throw new Error("Duplicate calendar field");
      fields.set(key, line.slice(index + 1));
    }
  }
  if (fields || !entries.size) throw new Error("Incomplete calendar");
  return [...entries.values()].sort((a, b) => +a.kickoff - +b.kickoff);
}

export class CalendarSubscriptionDenied extends Error {}

export async function fetchPublishedCalendar(league: number) {
  if (!Number.isSafeInteger(league) || league <= 0) throw new Error("Invalid calendar league");
  const response = await fetch("https://pub.fotmob.com/prod/pub/api/v2/calendar/league/" + league + ".ics", {
    signal: AbortSignal.timeout(10_000), redirect: "error", cache: "no-store",
    headers: { Accept: "text/calendar", "User-Agent": "Fantasy-Scout-Calendar/1.0" }
  });
  if (!response.ok || !response.headers.get("content-type")?.toLowerCase().startsWith("text/calendar")) {
    await response.body?.cancel().catch(() => undefined);
    if ([401, 403, 429].includes(response.status)) throw new CalendarSubscriptionDenied();
    throw new Error("Unavailable calendar");
  }
  return parsePublishedCalendar(await boundedText(response, 1024 * 1024));
}
