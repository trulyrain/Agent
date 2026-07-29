import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const DEVICE_ID = "10000000-0000-4000-8000-000000000001";
const SESSION_ID = "20000000-0000-4000-8000-000000000001";
const CREATED_AT = "2026-07-29T08:00:00.000Z";

test("remote access settings stay responsive and revoke through the exact local confirmation flow", async ({
  page,
}) => {
  let revoked = false;
  let revokePayload: Record<string, unknown> | undefined;

  await page.route(/\/api\/remote-access\/devices$/, async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        remoteAccess: {
          schemaVersion: 1,
          activation: {
            state: "blocked",
            reasonCode: "webauthn_not_configured",
            remoteBindEnabled: false,
          },
          devices: [
            {
              version: revoked ? 2 : 1,
              device: {
                schemaVersion: 1,
                id: DEVICE_ID,
                displayName: "Jinu phone",
                platform: "android",
                status: revoked ? "revoked" : "active",
                capabilities: ["inbox:read", "runs:read", "approval:r1"],
                createdAt: CREATED_AT,
                lastSeenAt: CREATED_AT,
                ...(revoked ? { revokedAt: CREATED_AT } : {}),
              },
            },
          ],
        },
      }),
      headers: { "cache-control": "no-store" },
    });
  });
  await page.route(
    new RegExp(`/api/remote-access/devices/${DEVICE_ID}/sessions$`),
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          remoteAccess: {
            schemaVersion: 1,
            deviceId: DEVICE_ID,
            sessions: [
              {
                schemaVersion: 1,
                id: SESSION_ID,
                deviceId: DEVICE_ID,
                status: revoked ? "revoked" : "active",
                capabilities: ["inbox:read"],
                issuedAt: CREATED_AT,
                lastSeenAt: CREATED_AT,
                idleExpiresAt: "2026-07-29T08:15:00.000Z",
                absoluteExpiresAt: "2026-07-29T16:00:00.000Z",
                ...(revoked ? { revokedAt: CREATED_AT } : {}),
              },
            ],
          },
        }),
      });
    },
  );
  await page.route(
    new RegExp(`/api/remote-access/devices/${DEVICE_ID}/revoke$`),
    async (route) => {
      revokePayload = route.request().postDataJSON() as Record<string, unknown>;
      revoked = true;
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          remoteAccess: {
            schemaVersion: 1,
            device: {
              schemaVersion: 1,
              id: DEVICE_ID,
              displayName: "Jinu phone",
              platform: "android",
              status: "revoked",
              capabilities: [],
              createdAt: CREATED_AT,
              revokedAt: CREATED_AT,
            },
          },
        }),
      });
    },
  );

  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "설정 섹션" })
    .getByRole("button", { name: /원격 접속/ })
    .click();

  await expect(
    page.getByRole("heading", { name: "원격 장치 및 세션" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "새 장치 연결" })).toBeDisabled();
  await expect(page.getByText("동일 PC · same-origin")).toBeVisible();
  await expect(page.getByText("Jinu phone").first()).toBeVisible();
  await expect(page.getByText("활성 세션").locator("..")).toContainText("1개");

  const overflow = await page.evaluate(() => ({
    viewport: window.innerWidth,
    body: document.body.scrollWidth,
    shell: document.querySelector<HTMLElement>(".settings-shell")?.scrollWidth,
  }));
  expect(overflow.body).toBeLessThanOrEqual(overflow.viewport);
  expect(overflow.shell).toBeLessThanOrEqual(overflow.viewport);

  const accessibility = await new AxeBuilder({ page }).analyze();
  expect(
    accessibility.violations.filter(
      (violation) =>
        violation.impact === "critical" || violation.impact === "serious",
    ),
  ).toEqual([]);

  await page.getByRole("button", { name: "폐기", exact: true }).click();
  await expect(page.getByText("이 장치를 즉시 폐기할까요?")).toBeVisible();
  await page
    .getByRole("button", { name: "장치 및 세션 폐기" })
    .click();
  await expect(page.getByText("Jinu phone 장치와 활성 세션을 폐기했습니다.")).toBeVisible();
  await expect(page.getByText("폐기됨").first()).toBeVisible();

  expect(revokePayload).toMatchObject({
    expectedVersion: 1,
    confirmation: "revoke-device",
  });
  expect(revokePayload?.operationId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
  expect(revokePayload?.requestedAt).toEqual(expect.any(String));
});
