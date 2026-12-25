export const NULL_GLYPH = "—";

// @spec spec://modules/machete/FEAT-001-global-ranking-strategy#projection-precision
// Fixed options keep the cache independent of the number of rows and users.
const calendarDate = new Intl.DateTimeFormat("en", {
  month: "short", day: "numeric", year: "numeric", timeZone: "UTC"
});
const moscowDateTime = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
  hourCycle: "h23", timeZone: "Europe/Moscow"
});
const naturalOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export const compareNaturalText = naturalOrder.compare;
const numberFormats = [0, 1, 2, 3].map(maximumFractionDigits => new Intl.NumberFormat("en", { maximumFractionDigits }));

export function formatDate(value?: Date | string | null) {
  if (!value) return NULL_GLYPH;
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return NULL_GLYPH;
  return calendarDate.format(date);
}

export function formatDateTime(value?: Date | string | null) {
  if (!value) return NULL_GLYPH;
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return NULL_GLYPH;
  return moscowDateTime.format(date);
}

export function formatNumber(value?: number | null, maximumFractionDigits = 0) {
  if (value === null || value === undefined || Number.isNaN(value)) return NULL_GLYPH;
  const formatter = numberFormats[maximumFractionDigits] ?? new Intl.NumberFormat("en", { maximumFractionDigits });
  return formatter.format(value);
}

export function formatScore(value?: number | null) {
  return formatNumber(value, 2);
}

const forecastScoreFormat = new Intl.NumberFormat("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#projection-precision */
export function formatForecastScore(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) ? forecastScoreFormat.format(value) : NULL_GLYPH;
}

export function formatAlternativeScore(value?: number | null) {
  return formatScore(value ?? 0);
}

export function formatCompactScore(value?: number | null, missingValue = NULL_GLYPH) {
  if (value === null || value === undefined || !Number.isFinite(value)) return missingValue;
  return formatNumber(value, Math.abs(value) < 10 ? 1 : 0);
}

export function formatCurrency(value?: number | null) {
  if (value === null || value === undefined || Number.isNaN(value)) return NULL_GLYPH;
  if (value >= 1_000_000) return `EUR ${formatNumber(value / 1_000_000, 1)}m`;
  if (value >= 1_000) return `EUR ${formatNumber(value / 1_000, 0)}k`;
  return `EUR ${formatNumber(value, 0)}`;
}
