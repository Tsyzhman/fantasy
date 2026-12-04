// @spec spec://modules/machete/FEAT-011-sports-live#view
import { expect, test } from "@playwright/test";
import { analyzeRound, projectNextRound, type Pick } from "../src/server/sports-live/impact";
import type { SportsLiveReport } from "../src/server/sports-live/report";

test("past cards show the entire haul while upcoming cards show the next point", async ({ page }) => {
  const scorer: Pick = { id: "10", name: "Round Scorer", role: "FORWARD", club: "FC", starting: true,
    captain: false, vice: false, counted: true, played: 1, priority: null, base: 10, score: 10 };
  const own = { id: "me", before: 100, points: 10, picks: [scorer] };
  const rivals = [103, 105].map(before => ({ id: String(before), before, points: 0,
    picks: [{ ...scorer, id: "20", name: "Other Player", base: 0, score: 0 }] }));
  const round = analyzeRound(own, rivals, true);
  const outlook = projectNextRound(own, rivals, true);
  const tour = { tourId: "7", tourName: "Round 7", settled: true };
  const report: SportsLiveReport = {
    views: { latestId: "7", pastTours: [tour], live: false, upcoming: true }, history: [tour],
    nextTour: { id: "8", name: "Round 8", startsAt: "2026-12-10T12:00:00Z", finalBasis: true },
    options: [{ id: "me", league: "Cup", team: "FC" }], selected: "me", tour: tour.tourName, tourId: tour.tourId,
    finished: true, reconciling: false, sourceDelayed: false, preparing: false, observedAt: "2026-12-01T12:00:00Z",
    rank: 100, officialDelta: 2, windowTotal: 100, target: rivals.length,
    analysis: { ...round, outlookCompared: outlook.compared, players: round.players.map(p => ({
      ...p, photoUrl: null, outlook: outlook.players.get(p.id) ?? null
    })) }
  };
  await page.addInitScript(() => localStorage.setItem("fantasy-language", "ru"));
  await page.route("**/api/machete/live?*", route => route.fulfill({ json: { status: "ok", report } }));
  await page.goto("/machete/live");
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
