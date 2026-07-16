import { expect, test } from "@playwright/test";

test("keeps the composer inside the viewport and panels independently scrollable", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".composer")).toBeVisible();

  const layout = await page.evaluate(() => {
    const composer = document.querySelector<HTMLElement>(".composer-wrap")!;
    const conversation = document.querySelector<HTMLElement>(".conversation-area")!;
    const projects = document.querySelector<HTMLElement>(".project-list")!;
    const inspector = document.querySelector<HTMLElement>(".inspector-scroll")!;
    const body = document.body;
    return {
      composerBottom: composer.getBoundingClientRect().bottom,
      viewportHeight: window.innerHeight,
      bodyOverflow: getComputedStyle(body).overflow,
      conversationOverflow: getComputedStyle(conversation).overflowY,
      projectOverflow: getComputedStyle(projects).overflowY,
      inspectorOverflow: getComputedStyle(inspector).overflowY,
    };
  });

  expect(layout.composerBottom).toBeLessThanOrEqual(layout.viewportHeight + 1);
  expect(layout.bodyOverflow).toBe("hidden");
  expect(layout.conversationOverflow).toBe("auto");
  expect(layout.projectOverflow).toBe("auto");
  expect(layout.inspectorOverflow).toBe("auto");
});

test("opens settings and closes search without navigating", async ({ page }) => {
  await page.goto("/");
  const originalUrl = page.url();
  const compact = (page.viewportSize()?.width ?? 1000) <= 850;
  const openSidebar = page.getByRole("button", { name: "사이드바 열기" });
  if (compact) {
    await expect(openSidebar).toBeVisible();
    await openSidebar.click();
    await expect(page.locator(".app-shell")).not.toHaveClass(/sidebar-collapsed/);
    await page.waitForTimeout(250);
  }
  await page.getByRole("button", { name: "Ari 설정 열기" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Ari 설정" });
  const settingsClose = page.getByRole("button", { name: "설정 닫기" });
  await expect(settingsDialog).toBeVisible();
  await expect(settingsClose).toBeVisible();
  const [dialogBox, closeBox] = await Promise.all([settingsDialog.boundingBox(), settingsClose.boundingBox()]);
  expect(dialogBox).not.toBeNull();
  expect(closeBox).not.toBeNull();
  expect(closeBox!.x).toBeGreaterThanOrEqual(dialogBox!.x);
  expect(closeBox!.x + closeBox!.width).toBeLessThanOrEqual(dialogBox!.x + dialogBox!.width + 1);
  expect(closeBox!.y).toBeGreaterThanOrEqual(dialogBox!.y);
  expect(page.url()).toBe(originalUrl);
  await settingsClose.click();

  await page.getByRole("button", { name: "검색", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "대화 검색" })).toBeVisible();
  await page.getByRole("button", { name: "검색 닫기" }).click();
  await expect(page.getByRole("dialog", { name: "대화 검색" })).toBeHidden();
});

test("reveals project actions on hover and keeps new conversation at the far right", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Mouse hover behavior is verified once on desktop.");
  await page.goto("/");
  const row = page.locator(".project-row").first();
  const menu = row.getByRole("button", { name: /프로젝트 메뉴$/ });
  const newConversation = row.getByRole("button", { name: /에서 새 대화$/ });

  await expect(menu).toBeHidden();
  await expect(newConversation).toBeHidden();
  await row.hover();
  await expect(menu).toBeVisible();
  await expect(newConversation).toBeVisible();
  await expect(newConversation.locator("svg")).toHaveClass(/lucide-message-square-plus/);
  const order = await row.locator(":scope > .project-menu-anchor, :scope > .project-new-thread").evaluateAll((items) => items.map((item) => item.className));
  expect(order.at(-1)).toContain("project-new-thread");
  await page.locator(".topbar").hover();
  await expect(menu).toBeHidden();
  await expect(newConversation).toBeHidden();
});

test("shows every provider status and points unavailable models to server settings", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Model catalog behavior is verified once on desktop.");
  await page.goto("/");
  await page.locator(".model-pill").click();
  const modelMenu = page.getByRole("menu", { name: "모델 설정" });
  await expect(modelMenu.getByText("Local LLM", { exact: true })).toBeVisible();
  await expect(modelMenu.getByRole("button", { name: "Demo (no external model) 사용 가능" })).toBeVisible();
  await modelMenu.getByRole("button", { name: /Local LLM/ }).hover();
  await expect(page.getByText("서버 설정 필요", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "설정과 연결 상태 보기" })).toBeVisible();
});
