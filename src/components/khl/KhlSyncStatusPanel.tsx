"use client";
/** @spec spec://modules/khl/FEAT-012-khl-squad#layout
 * @spec spec://modules/khl/INFRA-001-khl-data-ingestion#sync-status
 */
import { I18nText } from "@/components/i18n-text";
import { localizedText, useLanguage } from "@/components/localized-option";
import { useEffect, useState } from "react";
import { formatKhlSyncTime, type KhlSyncStatus } from "@/khl/sync-status";

const outcomes = { DONE: "Успешно", PARTIAL: "Завершилось с ошибками", PENDING: "Не завершено — продолжится в следующем цикле" };
const sources = { DONE: "обновлено", FAILED: "ошибка", PENDING: "остались данные для следующего цикла" };

export function KhlSyncStatusPanel({ contestId, initialStatus }: { contestId: string; initialStatus: KhlSyncStatus }) {
  const language = useLanguage();
  const [live, setLive] = useState<{ initial: KhlSyncStatus; status: KhlSyncStatus } | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const status = live?.initial === initialStatus ? live.status : initialStatus;
  useEffect(() => {
    let active: AbortController | null = null;
    let disposed = false;
    let lastRequestAt = Date.now();
    async function refresh() {
      if (document.visibilityState !== "visible" || active || Date.now() - lastRequestAt < 60000) return;
      lastRequestAt = Date.now();
      const controller = new AbortController();
      active = controller;
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch(`/api/machete/khl/sync-status?contestId=${encodeURIComponent(contestId)}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("STATUS_UNAVAILABLE");
        const body = await response.json();
        if (!body.data || typeof body.data.interrupted !== "boolean") throw new Error("INVALID_STATUS");
        if (!disposed) { setLive({ initial: initialStatus, status: body.data }); setUnavailable(false); }
      } catch { if (!disposed) setUnavailable(true); }
      finally { clearTimeout(timeout); active = null; }
    }
    const timer = setInterval(() => { void refresh(); }, 60000);
    const onVisible = () => { void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { disposed = true; clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); active?.abort(); };
  }, [contestId, initialStatus]);

  const failed = status.lastAttempt?.sources.filter(s => s.status === "FAILED") ?? [];
  return <section aria-label={localizedText(language, "KHL data update", "Обновление данных КХЛ")} className="space-y-1 rounded-xl border border-slate-500/30 px-4 py-3 text-sm">
    <h2 className="font-semibold"><I18nText en="Server update" ru="Обновление на сервере"/></h2>
    <p><I18nText en="KHL updates daily at 05:00 Moscow time. The forecast uses the odds available at calculation time." ru="КХЛ обновляется ежедневно в 05:00 МСК. Прогноз учитывает линию на момент расчёта."/></p>
    <p><I18nText en="Catalogue and prices" ru="Каталог и цены:"/> <time dateTime={status.catalogUpdatedAt ?? undefined}>{formatKhlSyncTime(status.catalogUpdatedAt)}</time></p>
    <p><I18nText en="Last complete update" ru="Полное успешное обновление:"/> {status.lastSuccessAt ? <time dateTime={status.lastSuccessAt}>{formatKhlSyncTime(status.lastSuccessAt)}</time> : <I18nText en="No complete update recorded yet" ru="ещё не зафиксировано"/>}</p>
    {status.lastAttempt ? <p><I18nText en="Last completed attempt" ru="Последняя завершённая попытка:"/> <time dateTime={status.lastAttempt.completedAt}>{formatKhlSyncTime(status.lastAttempt.completedAt)}</time> · <strong>{outcomes[status.lastAttempt.status]}</strong></p> : <p><I18nText en="No completed updates yet." ru="Завершённых попыток обновления пока нет."/></p>}
    {status.runningSince && <p role="status">{status.interrupted ? "Обновление прервано или не завершилось вовремя" : "Сейчас идёт обновление"} · началось <time dateTime={status.runningSince}>{formatKhlSyncTime(status.runningSince)}</time>.</p>}
    {failed.length > 0 && <p className="font-medium text-rose-700 dark:text-rose-300">Ошибки: {failed.map(s => s.source).join("; ")}<I18nText en=". Showing saved data." ru=". Показаны сохранённые данные."/></p>}
    {!!status.lastAttempt?.sources.length && <details><summary className="cursor-pointer"><I18nText en="Results by source" ru="Результат по источникам"/></summary><ul className="mt-2 space-y-1">{status.lastAttempt.sources.map((s, i) => <li key={`${i}:${s.source}`}>{s.source === "EP" ? "Прогноз EP" : s.source} — {sources[s.status]}{s.remaining !== undefined && s.remaining > 0 ? " · " + s.remaining : ""}
      {s.rechecksRemaining ? <> · <I18nText ru="в очереди на перепроверку" en="queued for recheck"/> {s.rechecksRemaining}</> : null}
    </li>)}</ul></details>}
    {unavailable && <p role="status"><I18nText en="Could not check the current status. Showing the last known result." ru="Статус сейчас проверить не удалось. Показан последний известный результат."/></p>}
  </section>;
}
