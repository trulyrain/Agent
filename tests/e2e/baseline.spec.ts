import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("loads the Ari shell without page errors", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto("/");

  await expect(page).toHaveTitle(/Ari/);
  await expect(page.locator("main.app-shell")).toBeVisible();
  await expect(page.getByRole("button", { name: /새 작업/ })).toBeVisible();
  await expect(page.locator("textarea")).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test("has no critical accessibility violations in the baseline shell", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("main.app-shell")).toBeVisible();

  const result = await new AxeBuilder({ page }).analyze();
  const critical = result.violations
    .filter((violation) => violation.impact === "critical")
    .map((violation) => ({ id: violation.id, nodes: violation.nodes.length }));

  expect(critical).toEqual([]);
});
