"use client";

// @spec spec://modules/machete/FEAT-011-sports-live#view
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useLanguage } from "@/components/localized-option";
import type { SportsLiveReport } from "@/server/sports-live/report";
import type { RoundAnalysis } from "@/server/sports-live/impact";
import styles from "./live.module.css";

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
      <div><h1>Sports Live</h1>{selected && <p>{selected.team} · {report?.tour ?? selected.league}</p>}</div>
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
  const [focused, setFocused] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const { players, sample, compared, movement } = analysis;
  const selected = players.find(p => p.id === focused);
  const signedFormat = new Intl.NumberFormat(language, { maximumFractionDigits: 2, signDisplay: "exceptZero" });
  const percentFormat = new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 1 });
  const signed = (n: number | null) => n === null ? "—" : signedFormat.format(n);
  const percent = (n: number | null) => n === null ? "—" : percentFormat.format(n);
  const threatMetric = report.finished ? "impact" : "perPoint";
  const threats = players.filter(p => (p[threatMetric] ?? 0) < 0).sort((a, b) => a[threatMetric]! - b[threatMetric]!);
  const gains = players.filter(p => (p.impact ?? 0) > 0).sort((a, b) => b.impact! - a.impact!);
  const own = players.filter(p => p.owned);
  function card(p: Player) {
    return <button type="button" key={p.id} className={styles.card} aria-pressed={focused === p.id} onClick={() => setFocused(p.id)} title={p.name}>
      <span className={styles.tag}>{p.captain ? t("К · ", "C · ") : p.vice ? t("ВК · ", "VC · ") : ""}{p.base ?? "—"}</span>
      <strong>{p.name}</strong><small>EO {percent(p.eo)}</small>
      <span className={tone(p.impact)}>{signed(p.impact)}</span>
    </button>;
  }
  function ranking(title: string, subtitle: string, rows: Player[], metric: "impact" | "perPoint") {
    return <section className={styles.ranking}><h3>{title}</h3><p>{subtitle}</p>
      {rows.length ? <ol>{rows.slice(0, 5).map(p => <li key={p.id}>
        <button type="button" onClick={() => setFocused(p.id)}><span>{p.name}<small>{p.club} · EO {percent(p.eo)}</small></span><b className={tone(p[metric])}>{signed(p[metric])}</b></button>
      </li>)}</ol> : <p>{sample ? t("Пока нет игроков.", "No players yet.") : t("Нет выборки.", "No sample available.")}</p>}
    </section>;
  }
  return <>
    <div className={styles.meta}><span>{report.finished ? t("Тур завершён", "Round finished") : report.reconciling ? t("Сверяем итоги тура", "Checking final scores") : t("Тур идёт", "Round in progress")}</span>
      <span>{t("Проверено", "Checked")} {new Date(report.observedAt!).toLocaleString(language, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
      {!report.finished && <span>{t("Обновление раз в минуту", "Refreshes every minute")}</span>}</div>
    <dl className={styles.metrics}>
      <div><dt>{t("Очки тура", "Round points")}</dt><dd>{analysis.points ?? "—"}</dd></div>
      <div><dt>{t("Место на Sports", "Sports season rank")}</dt><dd>{report.rank?.toLocaleString(language) ?? "—"}</dd>
        {report.rank !== null && report.officialDelta !== null && <small>{t("Динамика", "Change")} {signed(report.officialDelta)}</small>}</div>
      <div><dt>{t("Мест среди соседей", "Places gained nearby")}</dt><dd className={tone(movement)}>{signed(movement)}</dd><small>{t("Сравнено команд", "Teams compared")} · {compared}</small></div>
    </dl>
    <div className={styles.columns}><section><h2>{t("Мой состав", "My lineup")}</h2>
      <p>{t("На карточке — очки игрока, эффективное владение и вклад против соседей.", "Each card shows base points, effective ownership and points gained against nearby teams.")}</p>
      <div className={styles.pitch}>{["GOALKEEPER","DEFENDER","MIDFIELDER","FORWARD"].map(role => {
        const row = own.filter(p => p.starting && p.role === role);
        return row.length > 0 && <div className={styles.row} key={role}>{row.map(card)}</div>;
      })}</div>
      <h3>{t("Скамейка", "Bench")}</h3><div className={styles.bench}>{own.filter(p => !p.starting).sort((a,b) => (a.priority ?? 99) - (b.priority ?? 99)).map(card)}</div>
    </section><aside><h2>{t("Вокруг меня", "Around my rank")}</h2><p>{t("Опубликованные составы", "Published lineups")} · {sample} / {report.target}</p>
      {ranking(t("Кто принёс очки", "Biggest gains"), t("Очки сверх среднего у соседей за тур", "Points above the nearby average this round"), gains, "impact")}
      {report.finished
        ? ranking(t("Кто отнял очки", "Biggest losses"), t("Потери относительно соседей за тур", "Points lost against nearby teams this round"), threats, threatMetric)
        : ranking(t("Главные угрозы", "Biggest threats"), t("Сколько теряю на каждом следующем очке игрока", "Points lost per extra point the player scores"), threats, threatMetric)}
    </aside></div>
    <details className={styles.method} onToggle={event => setShowAll(event.currentTarget.open)}>
      <summary>{t("Все игроки тура в выборке", "All players in this sample")} · {players.length}</summary>
      {showAll && <div className={styles.tableScroll}><table className={styles.table}><thead><tr>
        <th>{t("Игрок", "Player")}</th><th>{t("Вся лига", "League")}</th><th>{t("Рядом", "Nearby")}</th><th>{t("EO рядом", "Nearby EO")}</th><th>{t("Вклад, очки", "Gain, pts")}</th><th>{t("Места", "Places")}</th>
      </tr></thead><tbody>{[...players].sort((a,b) => Math.abs(b.impact ?? 0) - Math.abs(a.impact ?? 0)).map(p =>
        <tr key={p.id}><td><button type="button" onClick={() => setFocused(p.id)}>{p.name}</button></td>
          <td>{percent(p.leagueOwnership)}</td><td>{percent(p.ownership)}</td><td>{percent(p.eo)}</td><td className={tone(p.impact)}>{signed(p.impact)}</td><td>{signed(p.places)}</td></tr>
       )}</tbody></table></div>}
    </details>
    {selected && <PlayerDetails key={selected.id} p={selected} t={t} signed={signed} percent={percent} close={() => setFocused(null)} />}
    <details className={styles.method}><summary>{t("Как читать Live", "How to read Live")}</summary><p>{t(
      "Владение — доля соседей с игроком. EO учитывает, засчитываются ли его очки и кто поставил капитана. Если у вашего игрока EO 70%, его гол на 5 очков даст вам +1,5 очка против среднего соседа. Места в выборке сравниваются по сумме очков до и после тура. При равенстве команды делят место.",
      "Ownership is the share of nearby squads holding the player. EO accounts for counting picks and captaincy. If your starter has 70% EO, a five-point goal earns you 1.5 points against the average neighbour. Nearby places compare season scores before and during the round. Equal scores share a place.")}</p></details>
  </>;
}

function tone(value: number | null) {
  return value === null || Math.abs(value) < 0.001 ? "" : value > 0 ? styles.gain : styles.loss;
}

function PlayerDetails({ p, t, signed, percent, close }: { p: Player; t: T; signed: (n: number | null) => string; percent: (n: number | null) => string; close: () => void }) {
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  useEffect(() => { if (!dialog) return; dialog.showModal(); return () => dialog.close(); }, [dialog]);
  return <dialog ref={setDialog} className={styles.dialog} aria-labelledby="sports-live-player" onCancel={close}>
    <h2 id="sports-live-player">{p.name}</h2><p>{p.club}</p>
    <dl>{[
      [t("Вся лига · последний импорт Sports", "Whole league · latest Sports import"), percent(p.leagueOwnership)],
      [t("Владение рядом", "Nearby ownership"), percent(p.ownership)], [t("Рядом с учётом капитанов", "Nearby effective ownership"), percent(p.eo)],
      [t("Очки игрока", "Base points"), p.base ?? "—"],
      [t("Матчей сыграно в туре", "Appearances this round"), p.played],
      ...(p.owned ? [[t("В зачёт моей команды", "Counted for my team"), p.counted ? p.score ?? "—" : 0]] : []),
      [t("Вклад против соседей", "Gain against neighbours"), signed(p.impact)],
      [t("Мест за очки игрока в выборке", "Nearby places gained from this player"), signed(p.places)],
      [t("За следующее очко", "Per extra point"), signed(p.perPoint)]
    ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <button type="button" onClick={close}>{t("Закрыть", "Close")}</button>
  </dialog>;
}
