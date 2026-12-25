/** @spec spec://modules/khl/FEAT-012-khl-squad#cards
 * @spec spec://modules/khl/FEAT-013-khl-projections-and-optimizer#rolling-beta */
import { useEffect, useState } from "react";
import { localizedText, useLanguage } from "@/components/localized-option";
import { expectedStatKeys, formatKhlNumber as n, type KhlPlayer, type KhlForecastExplanation } from '@/khl/contracts';
import { expectedStatLabels, expectedTotals, forecastFixtures, goalCalculation, rateCalculation } from '@/khl/forecast-explanation';

type ForecastProps = { player: KhlPlayer; period: string };

// Weak keys tie the cache lifetime to the displayed pool. Only the exact
// published record can populate it. Errors and cancelled reads never do.
const opened = new WeakMap<KhlForecastExplanation, KhlForecastExplanation>();

export function KhlForecastBreakdown(props: ForecastProps) {
  const summary = props.player.forecastExplanation;
  const id = summary?.deferred?.projectionId;
  if (!id || !summary || !props.player.playerId) return <ForecastTable {...props}/>;
  return <PublishedForecast key={id} {...props} summary={summary} projectionId={id} playerId={props.player.playerId}/>;
}

function PublishedForecast({ player, period, summary, projectionId, playerId }: ForecastProps & {
  summary: KhlForecastExplanation; projectionId: string; playerId: string;
}) {
  const language = useLanguage();
  const contestId = player.contestId;
  const [detail, setDetail] = useState(() => opened.get(summary));
  const [attempt, retry] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (detail) return;
    const controller = new AbortController();
    async function read() {
      const params = new URLSearchParams({ contestId, projectionId, playerId });
      const response = await fetch(`/api/machete/khl/players/forecast?${params}`, {
        signal: controller.signal, cache: "no-store"
      });
      if (!response.ok) throw new Error("FORECAST_UNAVAILABLE");
      const { data } = await response.json();
      if (data?.id !== projectionId || data.playerId !== playerId || data.components?.details?.version !== 1) {
        throw new Error("FORECAST_MISMATCH");
      }
      if (!controller.signal.aborted) {
        opened.set(summary, data.components);
        setDetail(data.components);
      }
    }
    void read().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt, contestId, detail, playerId, projectionId, summary]);
  if (detail) return <ForecastTable player={{ ...player, forecastExplanation: detail }} period={period}/>;
  if (!failed) return <p role="status">{localizedText(language, "Loading forecast details…", "Загружаем расчёт прогноза…")}</p>;
  return <div role="alert">
    <p>{localizedText(language, "Could not load this forecast. Retry or refresh the statistics.", "Не удалось получить расчёт. Повторите попытку или обновите статистику.")}</p>
    <button type="button" className="min-h-11 underline" onClick={() => { setFailed(false); retry(n => n + 1); }}>
      {localizedText(language, "Retry forecast", "Повторить загрузку прогноза")}
    </button>
  </div>;
}

function ForecastTable({ player, period }: ForecastProps) {
  const language = useLanguage();
  const e = player.forecastExplanation, d = e?.details;
  if (!e) return <p>{localizedText(language, "Expected stats are still being calculated.", "Ожидаемые показатели: прогноз ещё не готов.")}</p>;
  if (!d) return <p>{localizedText(language, "A detailed breakdown will appear after the next forecast update.", "Подробный расчёт ожидаемых показателей появится после обновления прогноза.")}</p>;
  const total = expectedTotals(player), fixtures = forecastFixtures(player);
  return <section aria-label="Формула EP" tabIndex={-1} className="space-y-4 border-t pt-4">
    <h3 className="text-lg font-bold">{localizedText(language, "Expected stats", "Ожидаемые показатели")}</h3>
    <p className="text-sm">{period} · {fixtures.length} {localizedText(language, "games. Estimated appearance rate", "матчей. Оценочная частота участия:")} {n(e.appearanceRate * 100)}{localizedText(language, "%. This counts appearances on the ice, including substitute goalies.", "%. Это частота выхода на лёд, не вероятность старта вратаря.")}</p>
    {d.mode !== 'events' && <p>Для {player.position === 'G' ? 'вратаря' : 'неполной событийной истории'} {localizedText(language, "uses average official FP. Individual event forecasts are unavailable.", "используется среднее официальных FP. Отдельный прогноз событий недоступен.")}</p>}
    <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th className="p-2">Показатель</th><th className="p-2">{localizedText(language, "Baseline per game played", "База за сыгранный матч")}</th><th className="p-2">{localizedText(language, "Selected period", "За выбранный период")}</th></tr></thead><tbody>
      {expectedStatKeys.map(key => <tr key={key}><th className="p-2 font-medium" scope="row">{expectedStatLabels[key]}</th><td className="p-2" title={key === 'goals' ? goalCalculation(e) : rateCalculation(d.rates[key])}>{n(d.expected[key])}</td><td className="p-2" title={`Сумма ожиданий по всем матчам периода × частота участия ${n(e.appearanceRate * 100)}%. Поправка каждого соперника показана ниже.`}>{n(total[key])}</td></tr>)}
      <tr className="font-bold"><th className="p-2" scope="row">{localizedText(language, "Expected points", "Ожидаемые очки")}</th><td className="p-2">{n(e.perGame)}</td><td className="p-2">{n(player.ep.value)}</td></tr>
    </tbody></table></div>
    <p className="text-sm">{localizedText(language, "The total uses individual forecasts adjusted for opponent and participation. Fractional goals and assists represent averages. Values display two decimals and calculations keep full precision.", "За период суммируются прогнозы отдельных матчей с поправкой соперника и участием. Дробные голы и передачи — среднее ожидание, не обещанный счёт. Отображение округлено до двух знаков; расчёт использует полную точность.")}</p>
    <div className="space-y-2" aria-label={localizedText(language, "Forecasts by opponent", "Прогнозы по соперникам")}>{fixtures.map(f => <article key={f.id} className="rounded border p-3 text-sm">
      <h4 className="font-semibold">{new Date(f.startsAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} МСК · {f.opponent}</h4>
      <p>EP матча: {n(f.expectedPoints?.value)}{f.forecast && ` = ${n(f.forecast.perGame)} × ${n(e.appearanceRate * 100)}%`}</p>
      {f.forecast && <><p>{expectedStatKeys.map(k => `${expectedStatLabels[k]} ${n(f.forecast!.expected[k] === null ? null : f.forecast!.expected[k]! * e.appearanceRate)}`).join(' · ')}</p><p>{localizedText(language, "Attack adjustment ×", "Поправка атаки ×")}{n(f.forecast.adjustment.factor)}. {f.forecast.adjustment.reason}</p>{f.forecast.adjustment.probability !== null && <p>{localizedText(language, "Market strength", "Сила по линии:")} {n(f.forecast.adjustment.probability * 100)}{localizedText(language, "%. Adjustment = 0.75 + 0.5 × strength.", "%. Поправка = 0,75 + 0,5 × сила.")} {f.forecast.adjustment.source && <a className="underline" href={f.forecast.adjustment.source} target="_blank" rel="noreferrer">{localizedText(language, "Fonbet odds", "Линия Фонбет")}</a>} · {f.forecast.adjustment.observedAt && new Date(f.forecast.adjustment.observedAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} МСК.</p>}</>}
    </article>)}</div>
    <details className="rounded border p-3"><summary className="min-h-11 cursor-pointer font-semibold">{localizedText(language, "Forecast breakdown", "Из чего получился прогноз")}</summary><div className="space-y-3 text-sm">
      <p>{localizedText(language, "The current sample covers the last 10 PLAYED/DNP entries", "Текущая выборка — последние 10 записей PLAYED/DNP:")} {e.currentGames} {localizedText(language, "games played. Only known values count for each metric. Previous season", "сыгранных матчей. Для каждого показателя учитываются только известные значения. Прошлый сезон")} {e.previousSeason ?? 'недоступен'}: {e.previousGames} {localizedText(language, "games played, with weight capped at 20. The 5/10/20 averages setting does not affect the model window.", "сыгранных матчей; вес не более 20. Переключатель средних 5/10/20 в каталоге не меняет окно модели.")}</p>
      {expectedStatKeys.map(key => <div key={key}><h4 className="font-semibold">{expectedStatLabels[key]}{localizedText(language, ", original mean", ": исходное среднее")}</h4><p>{rateCalculation(d.rates[key])}</p>{d.rates[key].previousSource && <p className="break-all">Архив: {d.rates[key].previousSource}</p>}</div>)}
      <p>{goalCalculation(e)}</p>
      <p>Участие: {rateCalculation(d.appearance)} {localizedText(language, "The observation count includes PLAYED and DNP. The total includes only PLAYED games.", "Здесь число наблюдений включает PLAYED и DNP, а сумма — только PLAYED.")}</p>
      <p>{localizedText(language, "Other FP are official points remaining after subtracting 10 × G + 5 × A + 2 × plus-minus − PIM for games with a complete breakdown.", "Прочие FP — остаток официальных очков после вычитания 10 × G + 5 × A + 2 × плюс-минус − PIM на матчах с полной разбивкой.")} {rateCalculation(d.rates.otherPoints)}</p>
      <p>{localizedText(language, "Official FP", "Официальные FP:")} {rateCalculation(d.rates.officialFp)}</p>
      <p>{localizedText(language, "Baseline points per game played", "Базовые очки за сыгранный матч:")} {d.mode === 'events' ? `10 × ${n(d.expected.goals)} + 5 × ${n(d.expected.assists)} + 2 × (${n(d.expected.plusMinus)}) − ${n(d.expected.pimMinutes)} + ${n(d.rates.otherPoints.mean)} = ${n(e.perGame)}` : n(e.perGame)}.</p>
      <p>{localizedText(language, "The opponent adjustment affects goals, assists and shots. Penalties, plus-minus and other FP keep their baseline estimates. Shots earn no separate FP bonus. The model excludes TOI, PP, PK and attacking zone time. This beta uses fixed weights and has yet to be verified on historical results. Expected goals here differ from ixG.", "Поправка соперника меняет голы, передачи и броски. Штраф, плюс-минус и прочие FP сохраняют базовое ожидание. Бросок не даёт отдельного бонуса FP. TOI, PP, PK и время в атаке пока не входят в эту модель. Это beta с фиксированными весами, без подтверждённой точности на архиве; оценка голов не является ixG.")}</p>
    </div></details>
  </section>;
}
