import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { expectAutoPickEnabled } from "./squad-readiness";

const productionSmokeLeagueId = "63";

/** @spec spec://common/PROP-002-editorial-sport-design#contracts */
test("squad controls stay usable without page-level horizontal clipping", async ({ page }, testInfo) => {
  const failures = captureRuntimeFailures(page);

  await page.goto(`/machete/squad?leagueId=${productionSmokeLeagueId}`);
  await expect(page.locator("[data-fantasy-squad-planner]")).toBeVisible();
  await expect(page.locator("[data-fantasy-squad-planner]")).toHaveAttribute("data-league-id", productionSmokeLeagueId);
  const autoPickButton = page.getByRole("button", { name: /Auto-pick squad/i });
  if (testInfo.project.name === "desktop-chromium") {
    await expectAutoPickEnabled(page, autoPickButton, testInfo);
  } else {
    await expect(page.getByTestId("squad-touch-roster")).toBeVisible();
    await expect(page.getByTestId("player-pool-mobile")).toBeAttached({ timeout: 30_000 });
    await expectAutoPickEnabled(page, autoPickButton, testInfo);
    await autoPickButton.click();
    await expect(page.getByText("Valid squad", { exact: true })).toBeVisible();
    await expect(page.getByTestId("squad-touch-roster").getByRole("button", { name: /Actions for/i }).first()).toBeVisible();
  }

  const sportsSquadButton = page.getByRole("button", { name: /^Import Sports squad$/i });
  const saveSquadButton = page.getByRole("button", { name: /^Save squad$/i });
  await assertSameRowInOrder(sportsSquadButton, saveSquadButton);

  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
    .toBeLessThanOrEqual(1);

  if (testInfo.project.name === "desktop-chromium") {
    const controls = [
      page.getByRole("button", { name: /Save squad/i }),
      page.getByRole("button", { name: /Auto-pick squad/i }),
      page.getByRole("button", { name: /Auto-pick XI/i })
    ];
    await assertVisibleControlsDoNotOverlap(controls);
    await expect(page.getByText("Planning settings", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: /Search by player name/i })).toBeVisible();
  } else {
    const touchActions = page.getByTestId("squad-touch-roster").getByRole("button", { name: /Actions for/i }).first();
    await assertMinimumTouchTarget(touchActions, 44);
    await touchActions.click();
    const findReplacement = page.getByRole("button", { name: /Find a replacement/i });
    await expect(findReplacement).toBeVisible();
    await assertMinimumTouchTarget(findReplacement, 44);
    await expect(page.getByRole("button", { name: /Swap XI \/ bench/i })).toBeVisible();
    await findReplacement.click();
    await expect(page.getByTestId("pool-replacement-banner")).toBeVisible();

    const poolTab = page.getByRole("radio", { name: /Pool/i });
    await expect(poolTab).toBeVisible();
    await assertInsideViewport(poolTab, page);
    await poolTab.click();
    await expect(page.getByRole("textbox", { name: /Search by player name/i })).toBeVisible();

    // Escape in the navigation also ends the planner's replacement mode.
    // Verify replacement controls while that mode is still active.
    await expect(page.getByTestId("player-pool-mobile")).toBeVisible();
    await expect(page.getByTestId("player-pool-table")).toBeHidden();
    const replaceButton = page.getByTestId("player-pool-mobile").getByRole("button", { name: /^Replace /i }).first();
    await expect(replaceButton).toBeVisible({ timeout: 30_000 });
    await assertMinimumTouchTarget(replaceButton, 44);

    const header = page.getByRole("banner");
    const menu = header.getByRole("button", { name: "Menu", exact: true });
    const navigation = header.getByRole("navigation", { name: "Global navigation", exact: true });
    await expect(menu).toBeVisible();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await expect(navigation.getByRole("link", { name: "Players", exact: true })).toBeVisible();
    const tools = navigation.locator("details").filter({ hasText: "Tools & settings" });
    const toolsToggle = tools.locator("summary");
    const signOut = tools.getByRole("button", { name: /^Sign out /i });
    await expect(signOut).toBeHidden();
    await toolsToggle.click();
    await expect(signOut).toBeVisible();
    await assertInsideViewport(signOut, page);
    await toolsToggle.press("Escape");
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(menu).toBeFocused();
    await expect(navigation).toBeHidden();
    await menu.click();
    await expect(navigation).toBeVisible();
    await expect(tools).not.toHaveAttribute("open", "");
    await expect(signOut).toBeHidden();
    await assertInsideViewport(menu, page);
    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(navigation).toBeHidden();

  }

  // Check the winter-break state on the original league and still require
  // a complete, fresh market table on one of the in-season competitions.
  const bookmakerFavorites = page.locator('section[aria-label="Bookmaker favorites"]');
  for (const leagueId of [productionSmokeLeagueId, "48", "61", "55"]) {
    if (leagueId !== productionSmokeLeagueId) {
      await page.goto(`/machete/squad?leagueId=${leagueId}`);
      await expect(page.locator("[data-fantasy-squad-planner]")).toHaveAttribute("data-league-id", leagueId);
      await expectAutoPickEnabled(page, autoPickButton, testInfo);
    }
    if (testInfo.project.name !== "desktop-chromium") {
      const tipsTab = page.getByRole("radio", { name: /Tips/i });
      await expect(tipsTab).toBeVisible();
      await tipsTab.click();
    }
    await expect(bookmakerFavorites).toBeVisible();
    const noLines = bookmakerFavorites.getByRole("status");
    if (!(await noLines.isVisible())) break;
    await expect(noLines).toHaveText("No fresh complete bookmaker lines for this round.", { useInnerText: true });
    await expect(bookmakerFavorites.getByRole("table")).toHaveCount(0);
    await assertInsideViewport(bookmakerFavorites, page);
    testInfo.annotations.push({ type: "no-lines", description: `League ${leagueId}` });
  }

  await expect(bookmakerFavorites.getByText("Clean sheet", { exact: true })).toBeVisible();
  await expect(bookmakerFavorites.getByText("Team O1.5", { exact: true })).toBeVisible();
  const cleanSheetProbabilities = bookmakerFavorites.locator('[aria-label^="Clean-sheet chance for"]');
  const teamOver15Probabilities = bookmakerFavorites.locator('[aria-label^="Chance "]');
  const [cleanSheetCount, teamOver15Count] = await Promise.all([
    cleanSheetProbabilities.count(),
    teamOver15Probabilities.count()
  ]);
  expect(cleanSheetCount).toBeGreaterThan(0);
  expect(teamOver15Count).toBe(cleanSheetCount);
  await assertInsideViewport(bookmakerFavorites, page);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
    .toBeLessThanOrEqual(1);
  await attachBookmakerFavoritesScreenshot(bookmakerFavorites, testInfo);

  expect(failures.pageErrors, failures.pageErrors.join("\n")).toEqual([]);
  expect(failures.serverErrors, failures.serverErrors.join("\n")).toEqual([]);
  await attachViewportScreenshot(page, testInfo);
});

function captureRuntimeFailures(page: Page) {
  const pageErrors: string[] = [];
  const serverErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 500) serverErrors.push(`${response.status()} ${response.url()}`);
  });
  return { pageErrors, serverErrors };
}

async function assertVisibleControlsDoNotOverlap(locators: Locator[]) {
  const boxes = [];
  for (const locator of locators) {
    await expect(locator).toBeVisible();
    const box = await locator.boundingBox();
    expect(box).not.toBeNull();
    if (box) boxes.push(box);
  }

  for (let leftIndex = 0; leftIndex < boxes.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < boxes.length; rightIndex += 1) {
      const left = boxes[leftIndex];
      const right = boxes[rightIndex];
      const overlapWidth = Math.max(0, Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x));
      const overlapHeight = Math.max(0, Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y));
      expect(overlapWidth * overlapHeight).toBe(0);
    }
  }
}

async function assertInsideViewport(locator: Locator, page: Page) {
  const box = await locator.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(viewport).not.toBeNull();
  if (!box || !viewport) return;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
}

async function assertSameRowInOrder(left: Locator, right: Locator) {
  await expect(left).toBeVisible();
  await expect(right).toBeVisible();
  const [leftBox, rightBox] = await Promise.all([left.boundingBox(), right.boundingBox()]);
  expect(leftBox).not.toBeNull();
  expect(rightBox).not.toBeNull();
  if (!leftBox || !rightBox) return;
  expect(Math.abs(leftBox.y - rightBox.y)).toBeLessThanOrEqual(1);
  expect(leftBox.x + leftBox.width).toBeLessThanOrEqual(rightBox.x);
}

async function assertMinimumTouchTarget(locator: Locator, minimum: number) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  if (!box) return;
  expect(box.width).toBeGreaterThanOrEqual(minimum);
  expect(box.height).toBeGreaterThanOrEqual(minimum);
}

async function attachViewportScreenshot(page: Page, testInfo: TestInfo) {
  const path = testInfo.outputPath(`squad-${testInfo.project.name}.png`);
  await page.screenshot({ path, animations: "disabled" });
  await testInfo.attach(`squad-${testInfo.project.name}`, { path, contentType: "image/png" });
}

async function attachBookmakerFavoritesScreenshot(bookmakerFavorites: Locator, testInfo: TestInfo) {
  const path = testInfo.outputPath(`bookmaker-favorites-${testInfo.project.name}.png`);
  await bookmakerFavorites.screenshot({ path, animations: "disabled" });
  await testInfo.attach(`bookmaker-favorites-${testInfo.project.name}`, { path, contentType: "image/png" });
}
