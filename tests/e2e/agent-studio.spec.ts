import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

async function mockAgentStudio(page: Page) {
  let templates: {
    schemaVersion: 1;
    revision: number;
    teams: Array<Record<string, unknown>>;
    projects: Array<Record<string, unknown>>;
    updatedAt: string;
  } | undefined;
  await page.route("**/api/agent-studio/**", async (route: Route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (url.pathname === "/api/agent-studio/packages/catalog") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ catalogs: [] }) });
      return;
    }
    if (url.pathname === "/api/agent-studio/capabilities") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({}) });
      return;
    }
    if (url.pathname === "/api/agent-studio/tool-runtimes" && method === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({}) });
      return;
    }
    if (url.pathname === "/api/agent-studio/templates" && method === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ registry: templates }) });
      return;
    }
    if (url.pathname === "/api/agent-studio/templates/teams" && method === "POST") {
      const input = route.request().postDataJSON();
      templates = {
        schemaVersion: 1,
        revision: 1,
        teams: [input.template],
        projects: [],
        updatedAt: input.template.updatedAt,
      };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ registry: templates, replayed: false }) });
      return;
    }
    await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "Unexpected Agent Studio fixture route" }) });
  });
}

test("Agent Studio stays responsive and has no serious accessibility violations", async ({ page }) => {
  await mockAgentStudio(page);
  await page.goto("/settings");
  const navigation = page.getByRole("navigation", { name: "설정 섹션" });
  await navigation.getByRole("button", { name: /Agent Studio/ }).click();
  const studio = page.locator(".agent-studio");
  await expect(studio).toBeVisible();
  await expect(studio.getByRole("heading", { name: "Agent Studio", exact: true })).toBeVisible();
  await expect(studio.getByRole("heading", { name: "새 version 작성" })).toBeVisible();
  await expect(studio.getByRole("heading", { name: "Agent 팀 템플릿" })).toBeVisible();
  await expect(studio.getByRole("heading", { name: "Project 템플릿" })).toBeVisible();
  await expect(studio.getByRole("heading", { name: "Managed Tool Runtime" })).toBeVisible();
  await expect(studio.getByRole("heading", { name: "Managed Browser 로그인" })).toBeVisible();
  await expect(studio.getByLabel("Browser 로그인 Agent package")).toBeEnabled();
  await expect(studio.getByLabel("Browser 로그인 cookie 값")).toHaveAttribute("type", "password");

  const layout = await page.evaluate(() => {
    const studio = document.querySelector<HTMLElement>(".agent-studio");
    const scroll = document.querySelector<HTMLElement>(".settings-content-scroll");
    if (!studio || !scroll) throw new Error("Agent Studio layout is missing.");
    return {
      viewport: window.innerWidth,
      bodyWidth: document.body.scrollWidth,
      studioClientWidth: studio.clientWidth,
      studioScrollWidth: studio.scrollWidth,
      scrollClientHeight: scroll.clientHeight,
      scrollHeight: scroll.scrollHeight,
    };
  });
  expect(layout.bodyWidth).toBeLessThanOrEqual(layout.viewport);
  expect(layout.studioScrollWidth).toBeLessThanOrEqual(layout.studioClientWidth + 1);
  expect(layout.scrollClientHeight).toBeGreaterThan(200);

  const result = await new AxeBuilder({ page }).include(".agent-studio").analyze();
  const blocking = result.violations
    .filter((violation) => violation.impact === "critical" || violation.impact === "serious")
    .map((violation) => ({ id: violation.id, impact: violation.impact, nodes: violation.nodes.map((node) => node.target) }));
  expect(blocking).toEqual([]);
});

test("Agent Studio team editor performs an explicit versioned save", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "The mutation fixture runs once on desktop.");
  await mockAgentStudio(page);
  await page.goto("/settings");
  await page.getByRole("navigation", { name: "설정 섹션" })
    .getByRole("button", { name: /Agent Studio/ }).click();
  await page.getByRole("button", { name: "팀 저장" }).click();
  await expect(page.getByRole("status")).toContainText("Agent 팀 템플릿을 저장했습니다");
  const teamCard = page.locator(".agent-template-grid .agent-capability-list > button")
    .filter({ hasText: "team:research" });
  await expect(teamCard).toHaveCount(1);
  await expect(teamCard).toContainText("Research team");
  await expect(teamCard).toContainText("team:research · v1 · 1 roles");
});
