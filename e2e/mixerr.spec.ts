/** @spec spec://common/main#product-modes */
import { expect, test } from "@playwright/test";

test("MiXerr offers shot comparisons and retired modules are unavailable", async ({ page }) => {
  const mixerr = await page.goto("/mixerr");
  expect(mixerr?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: /Comparison setup|Настройка сравнения/ })).toBeVisible();
  await expect(page.locator('a[href="/betting"], a[href="/mixerr/passing-networks"]')).toHaveCount(0);

  for (const path of ["/betting", "/api/betting", "/mixerr/passing-networks"]) {
    const response = await page.request.get(path, { maxRedirects: 0 });
    expect(response.status(), path).toBe(404);
  }
  const response = await page.request.post("/api/betting", { data: {}, maxRedirects: 0 });
  expect(response.status()).toBe(404);
});
