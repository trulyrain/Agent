import { expect, test } from "@playwright/test";

test("Agent Host health remains optional and does not expose server secrets or paths", async ({ request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "The safe Gateway contract is viewport-independent.");
  const response = await request.get("/api/agent-host/health");
  expect(response.status()).toBe(200);
  const text = await response.text();
  const payload = JSON.parse(text) as { configured: boolean; status: string };
  expect(payload).toEqual({ configured: false, status: "disabled" });
  expect(text).not.toMatch(/ARI_AGENT_HOST_TOKEN|\.db\b|[A-Z]:\\|\\Users\\/i);
});
