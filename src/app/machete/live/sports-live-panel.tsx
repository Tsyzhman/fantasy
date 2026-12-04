"use client";

// @spec spec://modules/machete/FEAT-011-sports-live#view
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useLanguage } from "@/components/localized-option";
import type { SportsLiveReport } from "@/server/sports-live/report";
import { SquadPlayerPhoto } from "@/components/machete/SquadPlayerPhoto";
import { compactPlayerDisplayName } from "@/lib/players/display-name";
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
  const [haul, setHaul] = useState<1 | 5 | 10>(1);
  const [focused, setFocused] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const { players, sample, compared, movement } = analysis;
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
  const threatMetric = past ? "places" : "nextPointPlaces";
  const threats = players.filter(p => (p[threatMetric] ?? 0) < 0).sort((a, b) => a[threatMetric]! - b[threatMetric]!);
  const gains = players.filter(p => (p.places ?? 0) > 0).sort((a, b) => b.places! - a.places!);
  const risks = players.filter(p => !p.owned && (p.outlook?.eo ?? 0) > 0)
    .sort((a,b) => (a.outlook?.places?.[haul] ?? 0) - (b.outlook?.places?.[haul] ?? 0) || b.outlook!.eo! - a.outlook!.eo!);
  const own = players.filter(p => p.owned);
  const roundPoints = (p: Player) => `${p.base ?? "—"} ${t("ФО", "pts")}`;
  const roundMethod = t("Сравниваем ваше итоговое место среди соседей с тем, какое было бы без зачтённых очков этого футболиста у всех команд. Учитываем капитанов и замены. При равенстве очков команды делят место.", "We compare your final rank among nearby teams with your rank after removing this player’s credited points from every team. Captaincy and substitutions count. Tied teams share a place.");
  function card(p: Player) {
    const delta = past ? p.places : preview ? p.outlook?.places?.[1] ?? null : p.nextPointPlaces;
    return <button type="button" key={p.id} className={`squad-contact-card ${styles.card} ${p.captain ? "squad-contact-card--captain" : ""}`}
      aria-pressed={focused === p.id} onClick={() => setFocused(p.id)} aria-label={past ? `${p.name}, ${roundPoints(p)}, ${places(delta)}, EO ${percent(p.eo)}` : t(`Разбор игрока ${p.name}`, `Player impact for ${p.name}`)}>
      <span className="squad-contact-card__portrait">
        <SquadPlayerPhoto key={p.photoUrl ?? p.id} player={p} contactSheet />
        <span className="squad-contact-card__club" title={p.club}>{p.club}</span>
        <span className="squad-contact-card__position">{shortRole[p.role] ?? p.role}</span>
        {(p.captain || p.vice) && <span className="squad-contact-card__role">{p.captain ? "C" : "VC"}</span>}
        {mode === "live" && <span className="squad-contact-card__price">{p.base ?? "—"} {t("оч.", "pts")}</span>}
        <span className="squad-contact-card__name" title={p.name}>{compactPlayerDisplayName(p.name)}</span>
      </span>
      <span className={styles.cardMetrics}>
        <span>EO <b>{percent(preview ? p.outlook?.eo ?? null : p.eo)}</b></span>
        <span className={styles.placeResult}>{past ? roundPoints(p) : t("За 1 очко", "For 1 pt")}
          <b className={tone(delta)}>{past && <span aria-hidden="true">→ </span>}{places(delta)}</b></span>
      </span>
    </button>;
  }
  function ranking(title: string, subtitle: string, rows: Player[], metric: "places" | "nextPointPlaces") {
    return <section className={styles.ranking}><h3>{title}</h3><p>{subtitle}</p>
      {rows.length ? <ol>{rows.slice(0, 5).map(p => <li key={p.id}>
        <button type="button" onClick={() => setFocused(p.id)}><span>{p.name}<small>{past && <>{roundPoints(p)} · </>}{p.club} · EO {percent(p.eo)}</small></span><b className={tone(p[metric])}>{places(p[metric])}</b></button>
      </li>)}</ol> : <p>{sample ? t("Пока нет игроков.", "No players yet.") : t("Нет выборки.", "No sample available.")}</p>}
    </section>;
  }
  return <>
    {preview && report.nextTour ? <section className={styles.outlookIntro}>
      <h2>{t("Ориентир", "Outlook")} · {report.nextTour.name}</h2>
      <p>{t(`Берём составы и капитанов из «${report.tour}» и ${report.nextTour.finalBasis ? "итоговые" : "текущие"} разрывы в очках. Сравнимых соседей: ${analysis.outlookCompared} из ${sample}. Трансферы и замены следующего тура пока неизвестны.`,
        `Using lineups and captains from ${report.tour} and ${report.nextTour.finalBasis ? "final" : "current"} points gaps. Comparable neighbours: ${analysis.outlookCompared} of ${sample}. Future transfers and substitutions are unknown.`)}</p>
    </section> : <><div className={styles.meta}><span>{report.finished ? t(`${report.tour} · Тур завершён`, `${report.tour} · Round finished`) : report.reconciling ? t("Сверяем итоги тура", "Checking final scores") : t("Тур идёт", "Round in progress")}</span>
      <span>{t("Проверено", "Checked")} {new Date(report.observedAt!).toLocaleString(language, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
      {!report.finished && <span>{t("Обновление раз в минуту", "Refreshes every minute")}</span>}</div>
    <dl className={styles.metrics}>
      <div><dt>{t("Очки тура", "Round points")}</dt><dd>{analysis.points ?? "—"}</dd></div>
      <div><dt>{t("Место на Sports", "Sports season rank")}</dt><dd>{report.rank?.toLocaleString(language) ?? "—"}</dd>
        {report.rank !== null && report.officialDelta !== null && <small>{t("Динамика", "Change")} {signed(report.officialDelta)}</small>}</div>
      <div><dt>{t("Мест среди соседей", "Places gained nearby")}</dt><dd className={tone(movement)}>{signed(movement)}</dd><small>{t("Сравнено команд", "Teams compared")} · {compared}</small></div>
    </dl></>}
    <div className={styles.columns}><section><h2>{t("Мой состав", "My lineup")}</h2>
      <p>{past ? t("На карточке — сколько ФО набрал футболист за тур и сколько мест эти очки вам дали (+) или стоили (−) среди соседей. При нуле ваше место сохранилось.", "Each card shows the player’s points for the round and how many places they gained (+) or cost (−) you among nearby teams. Zero means your rank stayed the same.") : preview ? t("Если игрок заработает 1 очко, карточка покажет, на сколько мест вы подниметесь (+) или опуститесь (−) среди соседей. При нуле ваше место сохранится. Нажмите на игрока, чтобы увидеть расчёт.", "If the player scores 1 point, the card shows how many places you gain (+) or lose (−) among nearby teams. Zero means your rank stays the same. Select a player to see the calculation.") : t("EO показывает владение у соседей с учётом капитанов. «За 1 очко» — сколько мест изменилось бы среди этих команд, если бы игрок набрал ещё одно очко. В разборе игрока виден его вклад в места за весь тур.", "EO is nearby ownership including captaincy. For 1 pt shows the change in places if the player had earned one more point. Select a player for the places gained or lost from their whole round.")}</p>
      <div className={styles.pitch}>{["GOALKEEPER","DEFENDER","MIDFIELDER","FORWARD"].map(role => {
        const row = own.filter(p => p.starting && p.role === role);
        return row.length > 0 && <div className={styles.row} key={role}>{row.map(card)}</div>;
      })}</div>
      <h3>{t("Скамейка", "Bench")}</h3><div className={styles.bench}>{own.filter(p => !p.starting).sort((a,b) => (a.priority ?? 99) - (b.priority ?? 99)).map(card)}</div>
    </section><aside><h2>{t("Вокруг меня", "Around my rank")}</h2><p>{t("Опубликованные составы", "Published lineups")} · {sample} / {report.target}</p>
      {report.windowTotal != null && <p>{t(`Около 2% из ${report.windowTotal.toLocaleString(language)} команд. Берём по 1% с каждой стороны. У края таблицы добираем с другой стороны.`, `About 2% of ${report.windowTotal.toLocaleString(language)} teams, 1% on each side. At the ends of the table, the other side fills the window.`)}</p>}
      {preview ? <section className={styles.ranking}><h3>{t("Угрозы вне моего состава", "Threats outside my squad")}</h3>
        <p>{t("Выберите занос одного игрока. Справа — сколько мест вы потеряете среди соседей, если остальные наберут 0.", "Choose one player’s haul. The change is places lost nearby if all other players score zero.")}</p>
        <div className={styles.modes} role="group" aria-label={t("Очки одного игрока", "One player’s points")}>{([1,5,10] as const).map(n =>
          <button type="button" key={n} aria-pressed={haul === n} onClick={() => setHaul(n)}>+{n} {t("оч.", "pts")}</button>)}</div>
        {risks.length ? <ol>{risks.slice(0,8).map(p => <li key={p.id}><button type="button" onClick={() => setFocused(p.id)}>
          <span>{p.name}<small>{p.club} · EO {percent(p.outlook?.eo ?? null)}</small></span>
          <b className={tone(p.outlook?.places?.[haul] ?? null)}>{places(p.outlook?.places?.[haul] ?? null)}</b>
        </button></li>)}</ol> : <p>{t("В выборке пока нет соперников с такими игроками.", "No such opponent picks in this sample yet.")}</p>}
      </section> : <>{ranking(t("Кто поднял вас в таблице", "Places gained"), t("Места среди соседей за все очки игрока в туре", "Nearby places gained from all of the player’s points"), gains, "places")}
      {ranking(threatMetric === "places" ? t("Кто стоил вам мест", "Places lost") : t("Главные угрозы", "Biggest threats"),
        threatMetric === "places" ? t("Места, потерянные среди соседей за тур", "Nearby places lost this round") : t("Места при ещё одном очке футболиста", "Places if this player earns one more point"), threats, threatMetric)}</>}

    </aside></div>
    <details className={styles.method} onToggle={event => setShowAll(event.currentTarget.open)}>
      <summary>{t("Все игроки тура в выборке", "All players in this sample")} · {players.length}</summary>
      {showAll && <div className={styles.tableScroll}><table className={styles.table}><thead><tr>
        <th>{t("Игрок", "Player")}</th><th>{t("Вся лига", "League")}</th><th>{t("Рядом", "Nearby")}</th><th>{t("EO рядом", "Nearby EO")}</th>
        <th>{past ? t("ФО за тур", "Round points") : t("За 1 очко, места", "Places for 1 pt")}</th>
        {!preview && <th>{t("За весь тур, места", "Actual round places")}</th>}
        {preview && haul !== 1 && <th>{t(`За ${haul} очков, места`, `Places for ${haul} pts`)}</th>}
      </tr></thead><tbody>{[...players].sort((a,b) => preview ? (b.outlook?.eo ?? 0) - (a.outlook?.eo ?? 0) : Math.abs(b.places ?? 0) - Math.abs(a.places ?? 0)).map(p =>
        <tr key={p.id}><td><button type="button" onClick={() => setFocused(p.id)}>{p.name}</button></td>
          <td>{percent(p.leagueOwnership)}</td><td>{percent(p.ownership)}</td><td>{percent(preview ? p.outlook?.eo ?? null : p.eo)}</td>
          <td>{past ? p.base ?? "—" : signed(preview ? p.outlook?.places?.[1] ?? null : p.nextPointPlaces)}</td>
          {!preview && <td>{signed(p.places)}</td>}
          {preview && haul !== 1 && <td>{signed(p.outlook?.places?.[haul] ?? null)}</td>}</tr>
       )}</tbody></table></div>}
    </details>
    {selected && <PlayerDetails key={selected.id} p={selected} mode={mode} roundMethod={roundMethod} t={t} signed={signed} percent={percent} close={() => setFocused(null)} />}
    <details className={styles.method}><summary>{t("Как читать Live", "How to read Live")}</summary><p>{past ? roundMethod : t(
      "EO учитывает капитанов: если из 10 соседей четверо поставили игрока в основу и один из этих четырёх сделал его капитаном, EO равно 50%. Чтобы получить места за 1 очко, добавляем его всем зачётным составам, удваиваем у капитанов и пересчитываем таблицу. При равенстве команды делят место.",
      "EO counts captaincy: if four of ten nearby teams start a player and one of those four captains him, his EO is 50%. For places per point we award one extra point, double it for captains and rank the teams again. Tied teams share a place.")}</p></details>
  </>;
}

function tone(value: number | null) {
  return value === null || Math.abs(value) < 0.001 ? "" : value > 0 ? styles.gain : styles.loss;
}

function PlayerDetails({ p, mode, roundMethod, t, signed, percent, close }: { p: Player; mode: ViewMode; roundMethod: string; t: T; signed: (n: number | null) => string; percent: (n: number | null) => string; close: () => void }) {
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  useEffect(() => { if (!dialog) return; dialog.showModal(); return () => dialog.close(); }, [dialog]);
  return <dialog ref={setDialog} className={styles.dialog} aria-labelledby="sports-live-player" onCancel={close}>
    <h2 id="sports-live-player">{p.name}</h2><p>{p.club}</p>
    <dl>{(mode === "outlook" ? [
      [t("Владение во всей лиге", "Whole-league ownership"), percent(p.leagueOwnership)],
      [t("EO в последних стартовых составах соседей", "EO in last known nearby starting lineups"), percent(p.outlook?.eo ?? null)],
      ...([1,5,10] as const).map(n => [t(`За +${n} оч. игрока · места`, `For +${n} player pts · places`), signed(p.outlook?.places?.[n] ?? null)])
    ] : [
      [t("ФО за тур", "Round points"), p.base ?? "—"],
      [t("Мест за очки игрока в выборке", "Nearby places gained from this player"), signed(p.places)],
      [t("Вся лига · последний импорт Sports", "Whole league · latest Sports import"), percent(p.leagueOwnership)],
      [t("Владение рядом", "Nearby ownership"), percent(p.ownership)], [t("Рядом с учётом капитанов", "Nearby effective ownership"), percent(p.eo)],
      [t("Матчей сыграно в туре", "Appearances this round"), p.played],
      ...(p.owned ? [[t("В зачёт моей команды", "Counted for my team"), p.counted ? p.score ?? "—" : 0]] : []),
      ...(mode === "live" ? [[t("За +1 очко игрока · места среди соседей", "If +1 player point · places among neighbours"), signed(p.nextPointPlaces)]] : [])
    ]).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <p>{mode === "past" ? roundMethod : t("Для строки «За +1» прибавляем игроку одно базовое очко во всех сравнимых составах, учитываем капитанов и заново считаем места. Ноль означает, что порядок для вас сохранится. Следующее очко после этого может дать другой результат.",
      "For the +1 scenario we add one base point in every comparable squad, apply captaincy and rank the teams again. Zero means your place stays the same. A later point can have a different effect.")}</p>
    <button type="button" onClick={close}>{t("Закрыть", "Close")}</button>
  </dialog>;
}
