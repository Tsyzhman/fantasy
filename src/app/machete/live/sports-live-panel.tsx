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
type T = (ru: string, en: string) => string;

export function SportsLivePanel() {
  const router = useRouter();
  const language = useLanguage();
  const t: T = (ru, en) => language === "ru" ? ru : en;
  const [squad, setSquad] = useState("");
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
  const report = last && (!squad || squad === last.selected) && (!tour || tour === last.tourId) ? last : null;
  const selected = report?.options.find(o => o.id === report.selected);
  return <section className={styles.live}>
    <header className={styles.header}>
      <div><h1>Sports Live</h1>{selected && <p>{selected.team} · {selected.league}</p>}</div>
      <div className={styles.controls}>
        {!!last?.options.length && <select aria-label={t("Команда и турнир", "Team and competition")} value={squad || last.selected || ""}
          onChange={event => { setFailed(false); setTour(""); setSquad(event.target.value); }}>
          {last.options.map(o => <option key={o.id} value={o.id}>{o.league} · {o.team}</option>)}
        </select>}
        {last && last.history.length > 1 && <select aria-label={t("Тур", "Round")} value={tour} onChange={event => setTour(event.target.value)}>
          <option value="">{t("Текущий тур", "Current round")}</option>
          {last.history.map(h => <option key={h.tourId} value={h.tourId}>{h.tourName}</option>)}
        </select>}
        <button type="button" disabled={busy} onClick={() => setAttempt(n => n + 1)}>{busy ? t("Обновляем…", "Updating…") : t("Обновить", "Refresh")}</button>
      </div>
    </header>
    {failed && <p role="alert">{t("Sports не ответил. Повторите обновление.", "Sports did not respond. Try refreshing.")}</p>}
    {report?.sourceDelayed && <p role="status">{t("Sports задержал обновление. Показываем последний доступный срез.", "Sports refresh delayed. Showing the latest available snapshot.")}</p>}
    {result?.status === "unlinked" ? <p>{t("Чтобы увидеть свои лиги, ", "To see your leagues, ")}<Link href="/profile">{t("привяжите профиль Sports", "link your Sports profile")}</Link>.</p>
      : !report ? (!failed && <p role="status">{t("Загружаем тур и команды рядом…", "Loading the round and nearby teams…")}</p>)
      : report.preparing ? <p role="status">{t("Собираем команды привязанного профиля Sports. Страница обновится автоматически.", "Collecting teams for your linked Sports profile. This page refreshes automatically.")}</p>
      : !report.options.length ? <p>{t("В профиле Sports пока нет активных футбольных команд.", "No active football teams in this Sports profile.")}</p>
      : !report.analysis ? <p>{t("Ждём публикации полного состава тура на Sports.", "Waiting for Sports to publish the complete round lineup.")}</p>
      : <RoundView key={report.selected + ":" + report.tour} report={report} analysis={report.analysis} t={t} language={language} />}
  </section>;
}

function RoundView({ report, analysis, t, language }: { report: SportsLiveReport; analysis: RoundAnalysis; t: T; language: string }) {
  const [mode, setMode] = useState<"round" | "outlook">(report.nextTour?.finalBasis ? "outlook" : "round");
  const [haul, setHaul] = useState<1 | 5 | 10>(5);
  const preview = mode === "outlook" && !!report.nextTour;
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
  const threatMetric = report.finished ? "impact" : "perPoint";
  const threats = players.filter(p => (p[threatMetric] ?? 0) < 0).sort((a, b) => a[threatMetric]! - b[threatMetric]!);
  const gains = players.filter(p => (p.impact ?? 0) > 0).sort((a, b) => b.impact! - a.impact!);
  const risks = players.filter(p => !p.owned && (p.outlook?.eo ?? 0) > 0)
    .sort((a,b) => (a.outlook?.places?.[haul] ?? 0) - (b.outlook?.places?.[haul] ?? 0) || b.outlook!.eo! - a.outlook!.eo!);
  const own = players.filter(p => p.owned);
  function card(p: Player) {
    const delta = preview ? p.outlook?.places?.[1] ?? null : p.nextPointPlaces;
    return <button type="button" key={p.id} className={`squad-contact-card ${styles.card} ${p.captain ? "squad-contact-card--captain" : ""}`}
      aria-pressed={focused === p.id} onClick={() => setFocused(p.id)} aria-label={t(`Разбор игрока ${p.name}`, `Player impact for ${p.name}`)}>
      <span className="squad-contact-card__portrait">
        <SquadPlayerPhoto key={p.photoUrl ?? p.id} player={p} contactSheet />
        <span className="squad-contact-card__club" title={p.club}>{p.club}</span>
        <span className="squad-contact-card__position">{shortRole[p.role] ?? p.role}</span>
        {(p.captain || p.vice) && <span className="squad-contact-card__role">{p.captain ? "C" : "VC"}</span>}
        {!preview && <span className="squad-contact-card__price">{p.base ?? "—"} {t("оч.", "pts")}</span>}
        <span className="squad-contact-card__name" title={p.name}>{compactPlayerDisplayName(p.name)}</span>
      </span>
      <span className={styles.cardMetrics}>
        <span>EO <b>{percent(preview ? p.outlook?.eo ?? null : p.eo)}</b></span>
        {!preview && <span>{t("Перевес за тур", "Round advantage")} <b className={tone(p.impact)}>{signed(p.impact)} {t("оч.", "pts")}</b></span>}
        <span className={styles.placeResult}>{t("За 1 очко", "For 1 pt")} <b className={tone(delta)}>{places(delta)}</b></span>
      </span>
    </button>;
  }
  function ranking(title: string, subtitle: string, rows: Player[], metric: "impact" | "perPoint") {
    return <section className={styles.ranking}><h3>{title}</h3><p>{subtitle}</p>
      {rows.length ? <ol>{rows.slice(0, 5).map(p => <li key={p.id}>
        <button type="button" onClick={() => setFocused(p.id)}><span>{p.name}<small>{p.club} · EO {percent(p.eo)}</small></span><b className={tone(p[metric])}>{signed(p[metric])} {t("оч.", "pts")}</b></button>
      </li>)}</ol> : <p>{sample ? t("Пока нет игроков.", "No players yet.") : t("Нет выборки.", "No sample available.")}</p>}
    </section>;
  }
  return <>
    {report.nextTour && <div className={styles.modes} role="group" aria-label={t("Режим тура", "Round view")}>
      <button type="button" aria-pressed={!preview} onClick={() => {setMode("round");setFocused(null);}}>
        {report.nextTour.finalBasis ? t("Итоги тура", "Round results") : t("Тур в Live", "Live round")}</button>
      <button type="button" aria-pressed={preview} onClick={() => {setMode("outlook");setFocused(null);}}>
        {t("Следующий тур", "Next round")}</button>
    </div>}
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
      <p>{preview ? t("Если игрок заработает 1 очко, карточка покажет, на сколько мест вы подниметесь (+) или опуститесь (−) среди соседей. При нуле ваше место сохранится. Нажмите на игрока, чтобы увидеть расчёт.", "If the player scores 1 point, the card shows how many places you gain (+) or lose (−) among nearby teams. Zero means your rank stays the same. Select a player to see the calculation.") : t("Перевес за тур — сколько очков от игрока ваша команда получила сверх того, что в среднем получил один сосед. В строке «За 1 очко» показано изменение вашего места среди соседей при ещё одном очке игрока.", "Round advantage is the extra points this player earned your team compared with one nearby team on average. For 1 pt shows your change in places if the player scores once more.")}</p>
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
      </section> : <>{ranking(t("Кто принёс очки", "Biggest gains"), t("Очки сверх среднего у соседей за тур", "Points above the nearby average this round"), gains, "impact")}
      {report.finished
        ? ranking(t("Кто отнял очки", "Biggest losses"), t("Потери относительно соседей за тур", "Points lost against nearby teams this round"), threats, threatMetric)
        : ranking(t("Главные угрозы", "Biggest threats"), t("Сколько теряю на каждом следующем очке игрока", "Points lost per extra point the player scores"), threats, threatMetric)}</>}
    </aside></div>
    <details className={styles.method} onToggle={event => setShowAll(event.currentTarget.open)}>
      <summary>{t("Все игроки тура в выборке", "All players in this sample")} · {players.length}</summary>
      {showAll && <div className={styles.tableScroll}><table className={styles.table}><thead><tr>
        <th>{t("Игрок", "Player")}</th><th>{t("Вся лига", "League")}</th><th>{t("Рядом", "Nearby")}</th><th>{t("EO рядом", "Nearby EO")}</th><th>{preview ? t("Перевес за 1 очко, оч.", "Pts vs average for +1") : t("Вклад, очки", "Gain, pts")}</th><th>{preview ? t(`За +${haul}, места`, `Places for +${haul}`) : t("Места", "Places")}</th>
      </tr></thead><tbody>{[...players].sort((a,b) => preview ? (b.outlook?.eo ?? 0) - (a.outlook?.eo ?? 0) : Math.abs(b.impact ?? 0) - Math.abs(a.impact ?? 0)).map(p =>
        <tr key={p.id}><td><button type="button" onClick={() => setFocused(p.id)}>{p.name}</button></td>
          <td>{percent(p.leagueOwnership)}</td><td>{percent(p.ownership)}</td><td>{percent(preview ? p.outlook?.eo ?? null : p.eo)}</td><td>{signed(preview ? p.outlook?.perPoint ?? null : p.impact)}</td><td>{signed(preview ? p.outlook?.places?.[haul] ?? null : p.places)}</td></tr>
       )}</tbody></table></div>}
    </details>
    {selected && <PlayerDetails key={selected.id} p={selected} preview={preview} t={t} signed={signed} percent={percent} close={() => setFocused(null)} />}
    <details className={styles.method}><summary>{t("Как читать Live", "How to read Live")}</summary><p>{t(
      "Владение — доля соседей с игроком. EO учитывает, засчитываются ли его очки и кто поставил капитана. Если у вашего игрока EO 70%, его гол на 5 очков даст вам +1,5 очка против среднего соседа. Места в выборке сравниваются по сумме очков до и после тура. При равенстве команды делят место.",
      "Ownership is the share of nearby squads holding the player. EO accounts for counting picks and captaincy. If your starter has 70% EO, a five-point goal earns you 1.5 points against the average neighbour. Nearby places compare season scores before and during the round. Equal scores share a place.")}</p></details>
  </>;
}

function tone(value: number | null) {
  return value === null || Math.abs(value) < 0.001 ? "" : value > 0 ? styles.gain : styles.loss;
}

function PlayerDetails({ p, preview, t, signed, percent, close }: { p: Player; preview: boolean; t: T; signed: (n: number | null) => string; percent: (n: number | null) => string; close: () => void }) {
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  useEffect(() => { if (!dialog) return; dialog.showModal(); return () => dialog.close(); }, [dialog]);
  const average = preview ? p.outlook?.eo ?? null : p.eo;
  const difference = preview ? p.outlook?.perPoint ?? null : p.perPoint;
  const yourPoints = preview ? (p.owned && p.starting ? (p.captain ? 2 : 1) : 0)
    : average !== null && difference !== null ? average + difference : null;
  return <dialog ref={setDialog} className={styles.dialog} aria-labelledby="sports-live-player" onCancel={close}>
    <h2 id="sports-live-player">{p.name}</h2><p>{p.club}</p>
    <section className={styles.pointBreakdown}><h3>{t("Если игрок наберёт 1 очко", "If the player scores 1 point")}</h3>
      <dl>
        <div><dt>{t("Ваша команда получит", "Your team earns")}</dt><dd>{signed(yourPoints)} {t("оч.", "pts")}</dd></div>
        <div><dt>{t("Один сосед в среднем получит", "One nearby team earns on average")}</dt><dd>{signed(average)} {t("оч.", "pts")}</dd></div>
        <div><dt>{t("Ваш перевес в очках", "Your points advantage")}</dt><dd className={tone(difference)}>{signed(difference)} {t("оч.", "pts")}</dd></div>
      </dl>
    </section>
    <dl>{(preview ? [
      [t("Владение во всей лиге", "Whole-league ownership"), percent(p.leagueOwnership)],
      [t("EO в последних стартовых составах соседей", "EO in last known nearby starting lineups"), percent(p.outlook?.eo ?? null)],
      ...([1,5,10] as const).map(n => [t(`За +${n} оч. игрока · места`, `For +${n} player pts · places`), signed(p.outlook?.places?.[n] ?? null)])
    ] : [
      [t("Вся лига · последний импорт Sports", "Whole league · latest Sports import"), percent(p.leagueOwnership)],
      [t("Владение рядом", "Nearby ownership"), percent(p.ownership)], [t("Рядом с учётом капитанов", "Nearby effective ownership"), percent(p.eo)],
      [t("Очки игрока", "Base points"), p.base ?? "—"],
      [t("Матчей сыграно в туре", "Appearances this round"), p.played],
      ...(p.owned ? [[t("В зачёт моей команды", "Counted for my team"), p.counted ? p.score ?? "—" : 0]] : []),
      [t("Ваш перевес за тур, очки", "Your round advantage, pts"), signed(p.impact)],
      [t("Мест за очки игрока в выборке", "Nearby places gained from this player"), signed(p.places)],
      [t("За +1 очко игрока · места среди соседей", "If +1 player point · places among neighbours"), signed(p.nextPointPlaces)]
    ]).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <p>{t("Для строки «За +1» прибавляем игроку одно базовое очко во всех сравнимых составах, учитываем капитанов и заново считаем места. Ноль означает, что порядок для вас сохранится. Следующее очко после этого может дать другой результат.",
      "For the +1 scenario we add one base point in every comparable squad, apply captaincy and rank the teams again. Zero means your place stays the same. A later point can have a different effect.")}</p>
    <button type="button" onClick={close}>{t("Закрыть", "Close")}</button>
  </dialog>;
}
