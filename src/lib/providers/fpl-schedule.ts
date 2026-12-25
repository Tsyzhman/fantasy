/** @spec spec://common/structure#root */
export const FPL_SCHEDULE_TIME_ZONE = "Europe/Moscow";
export const FPL_SCHEDULE_MINUTE = 0;
export const FPL_SCHEDULE_HOURS = [7] as const;

// The daily price job may take up to two hours. An extra manual snapshot
// must not extend the deadline for the following scheduled publication.
export const FPL_GRACE_MINUTES = 120;
export const FPL_MAX_SNAPSHOT_MINUTES = 24 * 60 + FPL_GRACE_MINUTES;

export function fplRequiredSnapshotAt(now: Date) {
  const cutoff = new Date(now.getTime() - FPL_GRACE_MINUTES * 60_000);
  const local = getZonedParts(cutoff, FPL_SCHEDULE_TIME_ZONE);
  const hour = FPL_SCHEDULE_HOURS[0];
  const before = local.hour * 60 + local.minute < hour * 60 + FPL_SCHEDULE_MINUTE;
  return zonedDateTimeToUtc(local.year, local.month, local.day - Number(before), hour, FPL_SCHEDULE_MINUTE, 0, FPL_SCHEDULE_TIME_ZONE);
}

export function isFplSnapshotFresh(at: Date | null, now: Date) {
  return at !== null && +at <= +now && +at >= +fplRequiredSnapshotAt(now);
}

export function nextFplPriceSyncAt(now: Date, timeZone = FPL_SCHEDULE_TIME_ZONE) {
  const parts = getZonedParts(now, timeZone);
  const candidates = FPL_SCHEDULE_HOURS
    .map((hour) => zonedDateTimeToUtc(parts.year, parts.month, parts.day, hour, FPL_SCHEDULE_MINUTE, 0, timeZone))
    .filter((candidate) => candidate.getTime() > now.getTime())
    .sort((left, right) => left.getTime() - right.getTime());
  const runAt = candidates[0] ?? zonedDateTimeToUtc(parts.year, parts.month, parts.day + 1, FPL_SCHEDULE_HOURS[0], FPL_SCHEDULE_MINUTE, 0, timeZone);
  const runParts = getZonedParts(runAt, timeZone);
  return {
    runAt,
    delayMs: Math.max(0, runAt.getTime() - now.getTime()),
    slotKey: `${runParts.year}-${pad(runParts.month)}-${pad(runParts.day)}-${pad(runParts.hour)}${pad(runParts.minute)}`,
    label: `${runParts.year}-${pad(runParts.month)}-${pad(runParts.day)} ${pad(runParts.hour)}:${pad(runParts.minute)} ${timeZone}`
  };
}

function zonedDateTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, second: number, timeZone: string) {
  let utc = Date.UTC(year, month - 1, day, hour, minute, second);
  for (let index = 0; index < 3; index += 1) {
    utc = Date.UTC(year, month - 1, day, hour, minute, second) - getTimeZoneOffsetMs(new Date(utc), timeZone);
  }
  return new Date(utc);
}

function getTimeZoneOffsetMs(date: Date, timeZone: string) {
  const parts = getZonedParts(date, timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - date.getTime();
}

function getZonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    month: "2-digit",
    second: "2-digit",
    timeZone,
    year: "numeric"
  }).formatToParts(date);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: value("year"),
    month: value("month"),
    day: value("day"),
    hour: value("hour"),
    minute: value("minute"),
    second: value("second")
  };
}

function pad(value: number) {
  return String(value).padStart(2, "0");
}
