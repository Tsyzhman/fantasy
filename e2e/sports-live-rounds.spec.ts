// @spec spec://modules/machete/FEAT-011-sports-live#view
import { expect, test, type Page } from "@playwright/test";
import { analyzeRound, projectNextRound, type Pick, type RoundSquad } from "../src/server/sports-live/impact";
import type { SportsLiveReport } from "../src/server/sports-live/report";

function makeReport(own: RoundSquad, rivals: RoundSquad[]): SportsLiveReport {
  const round = analyzeRound(own, rivals, true);
  const outlook = projectNextRound(own, rivals, true);
  const tour = { tourId: "7", tourName: "Round 7", settled: true };
  return {
    views: { latestId: "7", pastTours: [tour], live: false, upcoming: true }, history: [tour],
    nextTour: { id: "8", name: "Round 8", startsAt: "2026-12-10T12:00:00Z", finalBasis: true },
    options: [{ id: "me", league: "Cup", team: "FC" }], selected: "me", tour: tour.tourName, tourId: tour.tourId,
    finished: true, reconciling: false, sourceDelayed: false, preparing: false, observedAt: "2026-12-01T12:00:00Z",
    rank: 100, officialDelta: 2, windowTotal: 100, target: rivals.length,
    analysis: { ...round, outlookCompared: outlook.compared, players: round.players.map(p => ({
      ...p, photoUrl: null, outlook: outlook.players.get(p.id) ?? null
    })) }
  };
}
async function openReport(page: Page, report: SportsLiveReport) {
  await page.addInitScript(() => localStorage.setItem("fantasy-language", "ru"));
  await page.route("**/api/machete/live?*", route => route.fulfill({ json: { status: "ok", report } }));
  await page.goto("/machete/live");
}

test("past cards show the entire haul while upcoming cards show the next point", async ({ page }) => {
  const scorer: Pick = { id: "10", name: "Round Scorer", role: "FORWARD", club: "FC", starting: true,
    captain: false, vice: false, counted: true, played: 1, priority: null, base: 10, score: 10 };
  const own = { id: "me", before: 100, points: 10, picks: [scorer] };
  const rivals = [103, 105].map(before => ({ id: String(before), before, points: 0,
    picks: [{ ...scorer, id: "20", name: "Other Player", base: 0, score: 0 }] }));
  await openReport(page, makeReport(own, rivals));
  await page.getByRole("button", { name: "Прошлый тур", exact: true }).click();
  const card = page.locator("button.squad-contact-card").filter({ has: page.locator('[title="Round Scorer"]') });
  await expect(card).toContainText("10 ФО");
  await expect(card).toContainText("+2 места");
  await card.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("+2");
  await expect(dialog).not.toContainText("+1 очко");
  await dialog.getByRole("button", { name: "Закрыть" }).click();
  await page.getByText("Все игроки тура в выборке", { exact: false }).click();
  await expect(page.getByRole("columnheader", { name: "ФО за тур" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "За 1 очко, места" })).toHaveCount(0);
  await page.getByRole("button", { name: "Следующий тур", exact: true }).click();
  await expect(card).toContainText("За 1 очко");
  await expect(card).toContainText("0 мест");
});

test("threats are capped per position and each round table sorts by its displayed nearby EO", async ({ page }) => {
  const roles = [["GOALKEEPER", "Вратари"], ["DEFENDER", "Защита"], ["MIDFIELDER", "Полузащита"], ["FORWARD", "Нападение"]];
  function pick(id: string, role: string): Pick {
    return { id, name: id, role, club: "FC", starting: true, captain: false, vice: false,
      counted: true, played: 1, priority: null, base: 0, score: 0 };
  }
  const own = { id: "me", before: 100, points: 0, picks: roles.map(([role]) => pick("own-" + role, role)) };
  const rivals = Array.from({ length: 12 }, (_, i) => ({
    id: String(i), before: i === 11 ? 100 : 99, points: 1,
    picks: roles.map(([role]) => pick(role + "-" + String(i).padStart(2, "0"), role))
  }));
  // The repeated player has higher EO but is already ahead in both squads in the forecast.
  for (const i of [0, 1]) {
    rivals[i].before = 101;
    rivals[i].picks = roles.map(([role]) => pick(role + "-popular", role));
  }
  // Opponents 2–10 are tied at the end of the round; one point puts any of them ahead.
  const report = makeReport(own, rivals);
  await openReport(page, report);
  const risks = page.locator("section").filter({ has: page.getByRole("heading", { name: "Угрозы вне моего состава" }) }).last();
  for (const [role, label] of roles) {
    await risks.getByRole("button", { name: label, exact: true }).click();
    const rows = risks.getByRole("listitem");
    await expect(rows).toHaveCount(10);
    await expect(rows.first()).toContainText(role + "-02");
    await expect(rows.first()).toContainText("1 место");
    await expect(rows.last()).toContainText(role + "-popular");
    await expect(risks.getByText(role + "-11", { exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole("button", { name: /\+(5|10) оч/ })).toHaveCount(0);
  for (const mode of ["Следующий тур", "Прошлый тур"]) {
    await page.getByRole("button", { name: mode, exact: true }).click();
    await page.getByText("Все игроки тура в выборке", { exact: false }).click();
    const cells = page.locator("tbody tr td:nth-child(4)");
    await expect(cells.first()).toBeVisible();
    const eo = (await cells.allTextContents()).map(s => parseFloat(s.replace(",", ".")));
    expect(eo).toEqual([...eo].sort((a, b) => b - a));
    expect(eo[0]).toBeGreaterThan(eo.at(-1)!);
  }
  const movement = page.locator("dl > div").filter({ hasText: "Изменение места среди соседей" });
  await expect(movement.locator("dd")).toHaveText("-1");
});

test("past losses expand beyond ten and open the player's full-round result", async ({ page }) => {
  const scorer: Pick = { id: "own", name: "Own", club: "FC", role: "FORWARD", starting: true,
    played: 1, counted: true, captain: false, vice: false, base: 1, score: 1, priority: null };
  const own = { id: "me", before: 100, points: 1, picks: [scorer] };
  const rivals = Array.from({ length: 14 }, (_, i) => ({
    id: String(i), before: 100, points: 3,
    picks: [{ ...scorer, id: "r" + (i % 12), name: "Rival " + (i % 12), base: 3, score: 3 }]
  }));
  await openReport(page, makeReport(own, rivals));
  await page.getByRole("button", { name: "Прошлый тур", exact: true }).click();
  const aside = page.getByRole("complementary").filter({ has: page.getByRole("heading", { name: "Кто стоил вам мест" }) });
  await expect(page.getByRole("heading", { name: "Кто поднял вас в таблице" })).toHaveCount(0);
  const rows = aside.getByRole("listitem");
  await expect(rows).toHaveCount(10);
  await expect(rows.first()).toContainText("-2 места");
  await aside.getByRole("button", { name: "Показать всех · 12" }).click();
  await expect(rows).toHaveCount(12);
  await rows.last().getByRole("button").click();
  await expect(page.getByRole("dialog")).toContainText("-1");
  await page.getByRole("button", { name: "Закрыть" }).click();
  await aside.getByRole("button", { name: "Свернуть" }).click();
  await expect(rows).toHaveCount(10);
});

test("fractions are visible beside whole-round results and on one-point threats", async ({ page }) => {
  const a: Pick = { id:"a", name:"Scorer", role:"FORWARD", club:"FC", starting:true, counted:true,
    captain:false, vice:false, played:1, priority:null, base:1, score:1 };
  const makeRival = (id:string, before:number) => ({ id, before, points:0, picks:[{...a,id,name:id,base:0,score:0}] });
  await openReport(page,makeReport({id:"me",before:100,points:1,picks:[a]},[makeRival("Ahead",105),makeRival("Behind",98)]));
  const card = page.getByRole("button",{name:"Разбор игрока Scorer"});
  await expect(card).toContainText("≈ +0,25 места");
  await expect(page.getByRole("listitem").filter({hasText:"Behind"})).toContainText("≈ -0,25 места");
  await page.getByRole("button",{name:"Прошлый тур",exact:true}).click();
  await expect(card).toContainText("0 мест");
  await expect(card).toContainText("≈ +0,20 места");
  await card.click();
  await expect(page.getByRole("dialog")).toContainText("≈ +0,20");
});
