import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";

/** @spec spec://modules/machete/FEAT-003-squad-player-card#root */
export async function expectSquadPoolReady(page: Page) {
  const planner = page.locator("[data-fantasy-squad-planner]");
  await expect(planner).toHaveAttribute("data-player-pool-state", "ready", { timeout: 45_000 });
  // Don't tear down a production browser in the middle of visible photo
  // requests. Hidden or off-screen lazy images may never start loading.
  await expect.poll(() => planner.locator('img[src*="/api/machete/player-photos/"]').evaluateAll(images =>
    images.filter(image => {
      if (!(image instanceof HTMLImageElement) || image.complete) return false;
      const rect = image.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
        rect.right > 0 && rect.left < innerWidth;
    }).length
  ), { timeout: 15_000 }).toBe(0);
}

/** @spec spec://modules/machete/FEAT-003-squad-player-card#root */
export async function expectAutoPickEnabled(page: Page, button: Locator, testInfo: TestInfo) {
  try {
    await expect(button).toBeEnabled({ timeout: 30_000 });
  } catch (error) {
    const state = await page.evaluate(() => {
      const planner = document.querySelector<HTMLElement>("[data-fantasy-squad-planner]");
      if (!planner) return { plannerPresent: false };
      return {
        leagueId: planner.dataset.leagueId,
        season: planner.dataset.season,
        playerPoolState: planner.dataset.playerPoolState,
        readinessReasons: planner.dataset.readinessReasons,
        forecastActionsBlocked: planner.dataset.forecastActionsBlocked,
        hasRoundProjections: planner.dataset.hasRoundProjections,
        interactionPending: planner.dataset.interactionPending,
        autoPickPending: planner.dataset.autoPickPending,
        poolProgress: planner.querySelector("[data-player-pool-progress]")?.getAttribute("data-player-pool-progress") ?? null
      };
    }).catch(() => ({ pageUnavailable: true }));
    await testInfo.attach("squad-readiness", { body: JSON.stringify(state, null, 2), contentType: "application/json" });
    throw error;
  }
}
