"use client";

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#sportlab-fun */
import { useEffect, useState } from "react";

type FunForecast = { fetchedAt: string; points: Record<string, number> };

const refreshIntervalMs = 5 * 60 * 1000;

export function useSportLabFun(provider: string, leagueId: string, season: string, roundKey: string | undefined) {
  const href = provider === "SPORTS_RU" && roundKey?.startsWith("sports-ru:tour:")
    ? `/api/machete/squads/fun?${new URLSearchParams({ leagueId, season, roundKey })}`
    : null;
  const [loaded, setLoaded] = useState<{ href: string; forecast: FunForecast | null } | null>(null);

  useEffect(() => {
    if (!href) return;
    const controller = new AbortController();
    let running = false;

    async function refresh(url: string) {
      if (running || document.visibilityState !== "visible") return;
      running = true;
      try {
        const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) return;
        const { forecast } = await response.json() as { forecast: FunForecast | null };
        if (controller.signal.aborted) return;
        setLoaded((current) => current?.href === url && current.forecast?.fetchedAt === forecast?.fetchedAt
          ? current
          : { href: url, forecast });
      } catch {
        // A temporary connection failure leaves the last result for this tour visible.
      } finally {
        running = false;
      }
    }

    const refreshVisible = () => { void refresh(href); };
    refreshVisible();
    const timer = window.setInterval(refreshVisible, refreshIntervalMs);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [href]);

  return loaded?.href === href ? loaded.forecast?.points : undefined;
}
