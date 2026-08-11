import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("notification Settings requests permission only by user gesture and stays viewport-safe", async ({ page }) => {
  await page.addInitScript(() => {
    class FakeNotification {
      static permission: NotificationPermission = "default";
      static async requestPermission() {
        (window as unknown as { __notificationPermissionCalls: number })
          .__notificationPermissionCalls += 1;
        FakeNotification.permission = "granted";
        return "granted" as NotificationPermission;
      }
    }
    (window as unknown as { __notificationPermissionCalls: number })
      .__notificationPermissionCalls = 0;
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: FakeNotification,
    });
  });

  let policyVersion = 1;
  let savedBody: Record<string, unknown> | undefined;
  await page.route("**/api/assistant/notifications/policy", async (route) => {
    if (route.request().method() === "PATCH") {
      savedBody = route.request().postDataJSON() as Record<string, unknown>;
      policyVersion += 1;
    }
    const channels = savedBody && typeof savedBody.channels === "object"
      ? savedBody.channels as { browser?: boolean; desktop?: boolean }
      : { browser: false, desktop: false };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "cache-control": "no-store" },
      body: JSON.stringify({
        policy: {
          schemaVersion: 1,
          version: policyVersion,
          channels: {
            browser: Boolean(channels.browser),
            desktop: Boolean(channels.desktop),
          },
          quietHours: {
            enabled: false,
            startLocalTime: "22:00",
            endLocalTime: "07:00",
            timeZone: "Asia/Seoul",
          },
          createdAt: "2026-08-05T00:00:00.000Z",
          updatedAt: "2026-08-05T00:00:00.000Z",
          capabilities: { browser: "page-open", desktop: "unavailable" },
        },
        replayed: false,
      }),
    });
  });

  await page.goto("/settings");
  await page.getByRole("navigation", { name: "설정 섹션" })
    .getByRole("button", { name: /알림/ })
    .click();
  await expect(page.getByRole("heading", { name: "알림", exact: true }))
    .toBeVisible();
  await expect(page.getByText("페이지가 열려 있을 때만", { exact: false }))
    .toBeVisible();
  expect(await page.evaluate(() =>
    (window as unknown as { __notificationPermissionCalls: number })
      .__notificationPermissionCalls
  )).toBe(0);

  const browserChannel = page.getByRole("checkbox", {
    name: "브라우저 시스템 알림",
  });
  await expect(browserChannel).toBeDisabled();
  await page.getByRole("button", { name: "권한 요청" }).click();
  expect(await page.evaluate(() =>
    (window as unknown as { __notificationPermissionCalls: number })
      .__notificationPermissionCalls
  )).toBe(1);
  await expect(browserChannel).toBeEnabled();
  await browserChannel.check();
  await page.getByRole("button", { name: "변경사항 저장" }).click();
  await expect.poll(() => savedBody).toBeTruthy();
  expect(savedBody).toMatchObject({
    expectedVersion: 1,
    channels: { browser: true, desktop: false },
  });
  expect(savedBody?.operationId).toMatch(
    /^[a-f0-9]{8}-[a-f0-9-]{27}$/u,
  );
  expect(savedBody?.requestedAt).toEqual(expect.any(String));
  await expect(page.getByText("Agent Host 알림 정책을 저장했습니다."))
    .toBeVisible();

  const overflow = await page.evaluate(() => ({
    body: document.body.scrollWidth - document.body.clientWidth,
    content: (() => {
      const element = document.querySelector<HTMLElement>(".settings-content");
      return element ? element.scrollWidth - element.clientWidth : 0;
    })(),
  }));
  expect(overflow.body).toBeLessThanOrEqual(1);
  expect(overflow.content).toBeLessThanOrEqual(1);

  if ((page.viewportSize()?.width ?? 0) <= 900) {
    const layout = await page.locator(".notification-timezone-row")
      .evaluate((row) => {
        const description = row.firstElementChild?.getBoundingClientRect();
        const control = row.lastElementChild?.getBoundingClientRect();
        return {
          descriptionWidth: description?.width ?? 0,
          descriptionBottom: description?.bottom ?? 0,
          controlTop: control?.top ?? 0,
        };
      });
    expect(layout.descriptionWidth).toBeGreaterThan(180);
    expect(layout.controlTop).toBeGreaterThanOrEqual(
      layout.descriptionBottom - 1,
    );
  }

  const accessibility = await new AxeBuilder({ page })
    .disableRules(["color-contrast"])
    .analyze();
  expect(
    accessibility.violations.filter((violation) =>
      violation.impact === "serious" || violation.impact === "critical"
    ),
  ).toEqual([]);
});
