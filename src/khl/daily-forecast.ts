/** @spec spec://modules/khl/FEAT-013-khl-projections-and-optimizer#rolling-beta */
// A daily estimate retains the price line as observed at publication. This window
// must never be used for a transfer quote, a provider lock or a live price.
export function dailyForecastWindow(now: Date) {
  // 24 hours plus the bounded KHL service runtime and its lock wait.
  return { lte: now, gte: new Date(now.getTime() - (24 * 60 + 36) * 60_000) };
}
