"use client";

// @spec spec://modules/machete/FEAT-011-sports-live#view
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";
import { useLanguage } from "@/components/localized-option";
import type { SportsLiveReport } from "@/server/sports-live/report";
import { SquadPlayerPhoto } from "@/components/machete/SquadPlayerPhoto";
import { compactPlayerDisplayName } from "@/lib/players/display-name";
import { appointCaptain, canSwap, initialLineup, readLineup, swapLineup, type OutlookLineup } from "./outlook-lineup";
import styles from "./live.module.css";

type RoundAnalysis = NonNullable<SportsLiveReport["analysis"]>;
const shortRole: Record<string,string> = { GOALKEEPER: "GK", DEFENDER: "DEF", MIDFIELDER: "MID", FORWARD: "FWD" };
type Player = RoundAnalysis["players"][number];
type Result = { status: "unlinked" } | { status: "ok"; report: SportsLiveReport };
type ViewMode = "past" | "live" | "outlook";
type T = (ru: string, en: string) => string;

export function SportsLivePanel() {
  const router = useRouter();
  const language = useLanguage();
  const t: T = (ru, en) => language === "ru" ? ru : en;
  const [squad, setSquad] = useState("");
  const [mode, setMode] = useState<ViewMode | null>(null);
  const [tour, setTour] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    async function refresh() {
      if (loading || document.hidden) return;
      loading = true;
      setBusy(true);
      try {
        const params = new URLSearchParams();
        if (squad) params.set("squad", squad);
        if (tour) params.set("tour", tour);
        const response = await fetch(`/api/machete/live?${params}`,
          { signal: controller.signal, cache: "no-store" });
        if (response.status === 401 && !controller.signal.aborted) {
          setResult(null);
          router.replace("/login?next=%2Fmachete%2Flive");
          return;
        }
        if (!response.ok) throw new Error();
        const value: Result = await response.json();
        if (!controller.signal.aborted) {
          setResult(value);
          setFailed(false);
          if (squad && value.status === "ok" && !value.report.selected) setSquad("");
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        loading = false;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => { controller.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [squad, tour, attempt, router]);

  const last = result?.status === "ok" ? result.report : null;
  const views = last?.views;
  const available = { past: Boolean(views?.pastTours.length), live: views?.live, outlook: views?.upcoming };
  const activeMode = mode && available[mode] ? mode : views?.live ? "live" : views?.upcoming ? "outlook" : "past";
  const expectedTour = tour || views?.latestId;
  const report = last && (!squad || squad === last.selected) && (!expectedTour || expectedTour === last.tourId) ? last : null;
  function switchView(nextMode: ViewMode) {
    setFailed(false);
    setMode(nextMode);
    const previous = views?.pastTours[0]?.tourId;
    setTour(nextMode === "past" && previous ? previous : "");
  }
  const selected = report?.options.find(o => o.id === report.selected);
  return <section className={styles.live}>
    <header className={styles.header}>
      <div><h1>Sports Live</h1>{selected && <p>{selected.team} · {selected.league}</p>}</div>
      <div className={styles.controls}>
        {!!last?.options.length && <select aria-label={t("Команда и турнир", "Team and competition")} value={squad || last.selected || ""}
          onChange={event => { setFailed(false); setTour(""); setMode(null); setSquad(event.target.value); }}>
          {last.options.map(o => <option key={o.id} value={o.id}>{o.league} · {o.team}</option>)}
        </select>}
        <button type="button" disabled={busy} onClick={() => setAttempt(n => n + 1)}>{busy ? t("Обновляем…", "Updating…") : t("Обновить", "Refresh")}</button>
      </div>
    </header>
    {views && last?.selected && (!squad || squad === last.selected) && <div className={styles.viewPicker}>
      <div className={styles.modes} role="group" aria-label={t("Режим тура", "Round view")}>
        <button type="button" disabled={!views.pastTours.length} aria-pressed={activeMode === "past"} onClick={() => switchView("past")}>{t("Прошлый тур", "Previous round")}</button>
        {views.live && <button type="button" aria-pressed={activeMode === "live"} onClick={() => switchView("live")}>{t("Тур в Live", "Live round")}</button>}
        <button type="button" disabled={!views.upcoming} aria-pressed={activeMode === "outlook"} onClick={() => switchView("outlook")}>{t("Следующий тур", "Next round")}</button>
      </div>
      {activeMode === "past" && views.pastTours.length > 1 && <select aria-label={t("Завершённый тур", "Finished round")} value={tour || views.pastTours[0].tourId}
        onChange={event => { setFailed(false); setTour(event.target.value); }}>
        {views.pastTours.map(h => <option key={h.tourId} value={h.tourId}>{h.tourName}</option>)}
      </select>}
    </div>}
    {failed && <p role="alert">{t("Sports не ответил. Повторите обновление.", "Sports did not respond. Try refreshing.")}</p>}
    {report?.sourceDelayed && <p role="status">{t("Sports задержал обновление. Показываем последний доступный срез.", "Sports refresh delayed. Showing the latest available snapshot.")}</p>}
    {result?.status === "unlinked" ? <p>{t("Чтобы увидеть свои лиги, ", "To see your leagues, ")}<Link href="/profile">{t("привяжите профиль Sports", "link your Sports profile")}</Link>.</p>
      : !report ? (!failed && <p role="status">{t("Загружаем тур и команды рядом…", "Loading the round and nearby teams…")}</p>)
      : report.preparing ? <p role="status">{t("Собираем команды привязанного профиля Sports. Страница обновится автоматически.", "Collecting teams for your linked Sports profile. This page refreshes automatically.")}</p>
      : !report.options.length ? <p>{t("В профиле Sports пока нет активных футбольных команд.", "No active football teams in this Sports profile.")}</p>
      : !report.analysis ? <p>{t("Ждём публикации полного состава тура на Sports.", "Waiting for Sports to publish the complete round lineup.")}</p>
      : <RoundView key={report.selected + ":" + report.tourId + ":" + activeMode} mode={activeMode} report={report} analysis={report.analysis} t={t} language={language} />}
  </section>;
}

function RoundView({ report, analysis, t, language, mode }: { mode: ViewMode; report: SportsLiveReport; analysis: RoundAnalysis; t: T; language: string }) {
  const past = mode === "past";
  const preview = mode === "outlook";
  const [riskRole, setRiskRole] = useState("FORWARD");
  const [focused, setFocused] = useState<string | null>(null);
  const [showAllLosses, setShowAllLosses] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const { sample, compared, movement } = analysis;
  const published = analysis.players.filter(p => p.owned);
  const original = initialLineup(published);
  const basis = JSON.stringify([report.nextTour?.id, published.map(p => p.id).sort(), original]);
  const storageKey = "sports-live:outlook:" + report.selected;
  const [saved, setSaved] = useState(() => ({ basis, lineup: preview ? readLineup(storageKey, basis, published) : null }));
  const draft = preview && saved.basis === basis ? saved.lineup : null;
  const lineup = draft ?? original;
  function saveLineup(value: OutlookLineup | null) {
    const next = { basis, lineup: value && JSON.stringify(value) !== JSON.stringify(original) ? value : null };
    setSaved(next);
    try {
      if (next.lineup) sessionStorage.setItem(storageKey, JSON.stringify(next));
      else sessionStorage.removeItem(storageKey);
    } catch { /* The forecast stays editable when browser storage is unavailable. */ }
    setFocused(null);
  }
  const players = !draft ? analysis.players : analysis.players.map(p => {
    if (!p.owned || !p.outlook?.byWeight) return p;
    const benchSlot = draft.bench.indexOf(p.id);
    const starting = benchSlot === -1;
    const captain = draft.captain === p.id;
    const weight = starting ? (captain ? 2 : 1) : 0;
    return { ...p, starting, captain, vice: draft.vice === p.id, priority: starting ? null : benchSlot,
      outlook: { ...p.outlook, ...p.outlook.byWeight[weight], perPoint: p.outlook.eo == null ? null : weight - p.outlook.eo } };
  });
  const selected = players.find(p => p.id === focused);
  const signedFormat = new Intl.NumberFormat(language, { maximumFractionDigits: 2, signDisplay: "exceptZero" });
  const percentFormat = new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 1 });
  const signed = (n: number | null) => n === null ? "—" : signedFormat.format(n);
  const percent = (n: number | null) => n === null ? "—" : percentFormat.format(n);
  const placeRules = new Intl.PluralRules(language);
  function places(n: number | null) {
    if (n === null) return "—";
    const form = placeRules.select(Math.abs(n));
    const unit = language === "ru" ? (form === "one" ? "место" : form === "few" ? "места" : "мест") : (form === "one" ? "place" : "places");
    return `${signed(n)} ${unit}`;
  }
  const fractionalFormat = new Intl.NumberFormat(language, { minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: "exceptZero" });
  function estimateText(n: number, withUnit: boolean) {
    const tiny = n !== 0 && Math.abs(n) < 0.005;
    const value = tiny ? (n > 0 ? "↑" : "↓") + " <" + fractionalFormat.format(0.01).replace("+", "") : fractionalFormat.format(n);
    return `${preview ? "" : "≈ "}${value}${withUnit ? t(" места", " places") : ""}`;
  }
  function nextExact(p: Player) { return preview ? p.outlook?.places?.[1] ?? null : p.nextPointPlaces; }
  function nextEstimate(p: Player) { return (preview ? p.outlook?.estimatedPlaces : p.estimatedNextPointPlaces) ?? nextExact(p); }
  function rankValue(p: Player, wholeRound: boolean, withUnit = true) {
    const exact = wholeRound ? p.places : nextExact(p);
    const estimate = wholeRound ? p.estimatedPlaces : nextEstimate(p);
    const whole = withUnit ? places(exact) : signed(exact);
    if (estimate == null || exact == null || estimate === exact ||
        (exact !== 0 && Math.abs(estimate - exact) < 0.005)) return whole;
    const label = estimateText(estimate, withUnit);
    return wholeRound ? <>{whole}<small className={styles.fraction}>{label}</small></> : label;
  }
  const nearbyEo = (p: Player) => preview ? p.outlook?.eo ?? null : p.eo;
  const byNearbyEo = (a: Player, b: Player) =>
    (nearbyEo(b) ?? -1) - (nearbyEo(a) ?? -1) || a.name.localeCompare(b.name, language);
  const threatImpact = (p: Player) => past ? p.places : nextEstimate(p);
  const threats = preview ? [] : players.filter(p => (threatImpact(p) ?? 0) < 0)
    .sort((a, b) => threatImpact(a)! - threatImpact(b)! || byNearbyEo(a, b));
  const visibleThreats = past && showAllLosses ? threats : threats.slice(0, past ? 10 : 5);
  const risks = preview ? players.filter(p => !p.owned && p.role === riskRole && (nearbyEo(p) ?? 0) > 0)
    .sort((a, b) => (nextEstimate(a) ?? Number.MAX_SAFE_INTEGER) - (nextEstimate(b) ?? Number.MAX_SAFE_INTEGER) || byNearbyEo(a, b))
    .slice(0, 10) : [];
  const own = players.filter(p => p.owned);
  const editable = preview && own.length > 0 && own.every(p => p.outlook?.byWeight);
  const swaps = editable && selected?.owned ? own.filter(p => canSwap(own, lineup, selected, p)) : [];
  const roundPoints = (p: Player) => `${p.base ?? "—"} ${t("ФО", "pts")}`;
  const roundMethod = t("Сравниваем ваше итоговое место среди соседей с тем, какое было бы без зачтённых очков этого футболиста у всех команд. Учитываем капитанов и замены. При равенстве очков команды делят место.", "We compare your final rank among nearby teams with your rank after removing this player’s credited points from every team. Captaincy and substitutions count. Tied teams share a place.");
  function card(p: Player) {
    const delta = past ? p.places : nextEstimate(p);
    return <button type="button" key={p.id} className={`squad-contact-card ${styles.card} ${p.captain ? "squad-contact-card--captain" : ""}`}
      aria-pressed={focused === p.id} onClick={() => setFocused(p.id)} aria-label={t(`Разбор игрока ${p.name}`, `Player impact for ${p.name}`)} aria-describedby={`impact-${p.id}`}>
      <span className="squad-contact-card__portrait">
        <SquadPlayerPhoto key={p.photoUrl ?? p.id} player={p} contactSheet />
        <span className="squad-contact-card__club" title={p.club}>{p.club}</span>
        <span className="squad-contact-card__position">{shortRole[p.role] ?? p.role}</span>
        {(p.captain || p.vice) && <span className="squad-contact-card__role">{p.captain ? "C" : "VC"}</span>}
        {mode === "live" && <span className="squad-contact-card__price">{p.base ?? "—"} {t("оч.", "pts")}</span>}
        <span className="squad-contact-card__name" title={p.name}>{compactPlayerDisplayName(p.name)}</span>
      </span>
      <span className={styles.cardMetrics} id={`impact-${p.id}`}>
        <span>EO <b>{percent(nearbyEo(p))}</b></span>
        <span className={styles.placeResult}>{past ? roundPoints(p) : t("За 1 очко", "For 1 pt")}
          <b className={tone(delta)}>{past && <span aria-hidden="true">→ </span>}{rankValue(p, past)}</b></span>
      </span>
    </button>;
  }
  return <>
    {preview && report.nextTour ? <section className={styles.outlookIntro}>
      <h2>{t("Ориентир", "Outlook")} · {report.nextTour.name}</h2>
      <p>{t(`Составы из «${report.tour}» · ${analysis.outlookCompared} из ${sample} соседей`, `Lineups from ${report.tour} · ${analysis.outlookCompared} of ${sample} nearby teams`)}</p>
    </section> : <><div className={styles.meta}><span>{report.finished ? t(`${report.tour} · Тур завершён`, `${report.tour} · Round finished`) : report.reconciling ? t("Сверяем итоги тура", "Checking final scores") : t("Тур идёт", "Round in progress")}</span>
      <span>{t("Проверено", "Checked")} {new Date(report.observedAt!).toLocaleString(language, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
      {!report.finished && <span>{t("Обновление раз в минуту", "Refreshes every minute")}</span>}</div>
    <dl className={styles.metrics}>
      <div><dt>{t("Очки тура", "Round points")}</dt><dd>{analysis.points ?? "—"}</dd></div>
      <div><dt>{t("Место на Sports", "Sports season rank")}</dt><dd>{report.rank?.toLocaleString(language) ?? "—"}</dd>
        {report.rank !== null && report.officialDelta !== null && <small>{t("Динамика", "Change")} {signed(report.officialDelta)}</small>}</div>
      <div><dt>{t("Изменение места среди соседей", "Rank change among nearby teams")}</dt><dd className={tone(movement)}>{signed(movement)}</dd><small>{t("Сравнено команд", "Teams compared")} · {compared}</small></div>
    </dl></>}
    <div className={styles.columns}><section><div className={styles.lineupHeading}>
      <h2>{t("Мой состав", "My lineup")}</h2>
      {preview && draft && <button type="button" className={styles.lossToggle} onClick={() => saveLineup(null)}>{t("Сбросить прогноз", "Reset lineup")}</button>}
    </div>
      {editable && <p className={styles.editHint}>{t("Нажмите на игрока для замены или смены капитана в прогнозе.", "Select a player to substitute or change captain in the forecast.")}</p>}
      <div className={styles.pitch}>{["GOALKEEPER","DEFENDER","MIDFIELDER","FORWARD"].map(role => {
        const row = own.filter(p => p.starting && p.role === role);
        return row.length > 0 && <div className={styles.row} key={role}>{row.map(card)}</div>;
      })}</div>
      <h3>{t("Скамейка", "Bench")}</h3><div className={styles.bench}>{own.filter(p => !p.starting).sort((a,b) => (a.priority ?? 99) - (b.priority ?? 99)).map(card)}</div>
    </section><aside>
      {preview ? <section className={styles.ranking}><h2>{t("Угрозы вне моего состава", "Threats outside my squad")}</h2>
        <div className={styles.modes} role="group" aria-label={t("Позиция игрока", "Player position")}>
          {[
            ["GOALKEEPER", t("Вратари", "GK")], ["DEFENDER", t("Защита", "DEF")],
            ["MIDFIELDER", t("Полузащита", "MID")], ["FORWARD", t("Нападение", "FWD")]
          ].map(([role, label]) => <button key={role} type="button" aria-pressed={riskRole === role}
            onClick={() => setRiskRole(role)}>{label}</button>)}
        </div>
        {risks.length ? <><div className={styles.riskUnit}>{t("Места за 1 ФО", "Places per point")}</div>
          <ol>{risks.map(p => <li key={p.id}><button type="button" onClick={() => setFocused(p.id)}>
          <span>{p.name}<small>{p.club} · EO {percent(p.outlook?.eo ?? null)}</small></span>
          <b className={tone(nextEstimate(p))}>{rankValue(p, false)}</b>
        </button></li>)}</ol></> : <p>{t("На этой позиции угроз нет.", "No threats in this position.")}</p>}
      </section> : <section className={styles.ranking}>
        <h2>{past ? t("Кто стоил вам мест", "Places lost") : t("Угрозы за 1 ФО", "Threats per point")}</h2>
        {visibleThreats.length ? <ol>{visibleThreats.map(p => <li key={p.id}>
          <button type="button" onClick={() => setFocused(p.id)}>
            <span>{p.name}<small>{past && <>{roundPoints(p)} · </>}{p.club} · EO {percent(p.eo)}</small></span>
            <b className={tone(threatImpact(p))}>{rankValue(p, past)}</b>
          </button>
        </li>)}</ol> : <p>{!compared ? t("Нет данных для сравнения.", "No comparable teams.")
          : past ? t("Потерь мест не зафиксировано.", "No recorded rank losses.") : t("Пока нет угроз.", "No threats yet.")}</p>}
        {past && threats.length > 10 && <button type="button" className={styles.lossToggle}
          aria-expanded={showAllLosses} onClick={() => setShowAllLosses(!showAllLosses)}>
          {showAllLosses ? t("Свернуть", "Show fewer") : t(`Показать всех · ${threats.length}`, `Show all · ${threats.length}`)}
        </button>}
      </section>}
    </aside></div>
    <details className={styles.method} onToggle={event => setShowAll(event.currentTarget.open)}>
      <summary>{t("Все игроки тура в выборке", "All players in this sample")} · {players.length}</summary>
      {showAll && <div className={styles.tableScroll}><table className={styles.table}><thead><tr>
        <th>{t("Игрок", "Player")}</th><th>{t("Вся лига", "League")}</th><th>{t("Рядом", "Nearby")}</th><th aria-sort="descending">{t("EO рядом", "Nearby EO")} ↓</th>
        <th>{past ? t("ФО за тур", "Round points") : t("За 1 очко, места", "Places for 1 pt")}</th>
        {!preview && <th>{t("За весь тур, места", "Actual round places")}</th>}
      </tr></thead><tbody>{[...players].sort(byNearbyEo).map(p =>
        <tr key={p.id}><td><button type="button" onClick={() => setFocused(p.id)}>{p.name}</button></td>
          <td>{percent(p.leagueOwnership)}</td><td>{percent(p.ownership)}</td><td>{percent(nearbyEo(p))}</td>
          <td>{past ? p.base ?? "—" : rankValue(p, false, false)}</td>
          {!preview && <td>{rankValue(p, true, false)}</td>}
        </tr>
       )}</tbody></table></div>}
    </details>
    {selected && <PlayerDetails key={selected.id} p={selected} mode={mode} t={t} estimateText={n => estimateText(n, false)} signed={signed} percent={percent} close={() => setFocused(null)}>
      {editable && selected.owned && <div className={styles.lineupActions}>
        {selected.starting && !selected.captain && <button type="button" onClick={() => saveLineup(appointCaptain(lineup, selected.id))}>
          {t("Назначить капитаном", "Make captain")}
        </button>}
        {swaps.length > 0 && <label>{selected.starting ? t("Выпустить вместо него", "Bring on instead") : t("Выпустить вместо", "Bring on for")}
          <select value="" onChange={event => {
            const other = swaps.find(p => p.id === event.target.value);
            if (other) saveLineup(selected.starting ? swapLineup(lineup, other.id, selected.id) : swapLineup(lineup, selected.id, other.id));
          }}>
            <option value="" disabled>{t("Выбрать игрока", "Choose player")}</option>
            {swaps.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>}
      </div>}
    </PlayerDetails>}
    <details className={styles.method}><summary>{t("Как считается", "How it works")}</summary>
      <p>{t("EO — владение среди соседей с учётом капитанов. Плюс означает подъём в рейтинге, минус — потерю мест.", "EO is nearby ownership including captaincy. Positive values mean places gained, negative values mean places lost.")}</p>
      <p>{past ? roundMethod : t("Прибавляем футболисту одно очко, учитываем капитанские множители и пересчитываем места. Разрывы в очках определяют эффект следующего очка.", "We add one player point, apply captain multipliers and recalculate ranks. The gaps between teams determine the effect of the next point.")}</p>
      <p>{t("Дробные места показывают, какая часть разрыва пройдена до следующего изменения места. Команды, которые вы обгоните за одно и то же очко, учитываются вместе. Фактическое место в таблице всегда целое.", "Fractional places include progress toward the next rank change. Teams crossed at the same player-point threshold count together. The actual standing is always a whole number.")}</p>
      {preview && report.nextTour && <p>{t(
        `Прогноз использует последние известные составы и ${report.nextTour.finalBasis ? "итоговые" : "текущие"} разрывы в очках. Трансферы и замены могут изменить результат.`,
        `The forecast uses the last known lineups and ${report.nextTour.finalBasis ? "final" : "current"} points gaps. Transfers and substitutions can change the result.`)}</p>}
      <p>{t("Опубликованные составы", "Published lineups")} · {sample} / {report.target}</p>
      {report.windowTotal != null && <p>{t(`Выборка — около 2% из ${report.windowTotal.toLocaleString(language)} команд, по 1% выше и ниже вашего места. У края таблицы берём больше команд с другой стороны.`, `The sample covers about 2% of ${report.windowTotal.toLocaleString(language)} teams, 1% on each side of your rank. At the ends of the rankings, the other side fills the window.`)}</p>}
    </details>
  </>;
}

function tone(value: number | null) {
  return value === null || Math.abs(value) < 0.001 ? "" : value > 0 ? styles.gain : styles.loss;
}

function PlayerDetails({ p, mode, t, signed, estimateText, percent, close, children }: { children?: ReactNode; p: Player; mode: ViewMode; t: T; estimateText: (n: number) => string; signed: (n: number | null) => string; percent: (n: number | null) => string; close: () => void }) {
  const estimate = mode === "outlook" ? p.outlook?.estimatedPlaces : mode === "live" ? p.estimatedNextPointPlaces : p.estimatedPlaces;
  const estimateRow = [t("С учётом разрыва, места", "Gap-adjusted estimate, places"), estimate == null ? "—" : estimateText(estimate)];
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  useEffect(() => { if (!dialog) return; dialog.showModal(); return () => dialog.close(); }, [dialog]);
  return <dialog ref={setDialog} className={styles.dialog} aria-labelledby="sports-live-player" onCancel={close}>
    <h2 id="sports-live-player">{p.name}</h2><p>{p.club}</p>
    {children}
    <dl>{(mode === "outlook" ? [
      [t("Владение во всей лиге", "Whole-league ownership"), percent(p.leagueOwnership)],
      [t("EO в последних стартовых составах соседей", "EO in last known nearby starting lineups"), percent(p.outlook?.eo ?? null)],
      [t("Целых мест за 1 ФО", "Whole places per point"), signed(p.outlook?.places?.[1] ?? null)], estimateRow
    ] : [
      [t("ФО за тур", "Round points"), p.base ?? "—"],
      [t("Мест за очки игрока в выборке", "Nearby places gained from this player"), signed(p.places)],
      ...(mode === "past" ? [estimateRow] : []),
      [t("Вся лига · последний импорт Sports", "Whole league · latest Sports import"), percent(p.leagueOwnership)],
      [t("Владение рядом", "Nearby ownership"), percent(p.ownership)], [t("Рядом с учётом капитанов", "Nearby effective ownership"), percent(p.eo)],
      [t("Матчей сыграно в туре", "Appearances this round"), p.played],
      ...(p.owned ? [[t("В зачёт моей команды", "Counted for my team"), p.counted ? p.score ?? "—" : 0]] : []),
      ...(mode === "live" ? [[t("За +1 очко игрока · места среди соседей", "If +1 player point · places among neighbours"), signed(p.nextPointPlaces)], estimateRow] : [])
    ]).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <button type="button" onClick={close}>{t("Закрыть", "Close")}</button>
  </dialog>;
}
