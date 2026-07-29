import { createHash } from "node:crypto";

import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("loads the Ari shell without page errors", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto("/");

  await expect(page).toHaveTitle(/Ari/);
  await expect(page.locator("main.app-shell")).toBeVisible();
  if ((page.viewportSize()?.width ?? 1_440) < 1_100) {
    await page.getByRole("button", { name: "사이드바 열기" }).click();
    await expect(page.getByRole("button", { name: /새 작업/ })).toBeVisible();
    await page
      .getByRole("complementary")
      .getByRole("button", { name: "사이드바 닫기" })
      .click();
  } else {
    await expect(page.getByRole("button", { name: /새 작업/ })).toBeVisible();
  }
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

test("shows the Host-owned terminal activation state without issuing create requests", async ({
  page,
}) => {
  const terminalCreateRequests: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().includes("/terminal-sessions")
    ) {
      terminalCreateRequests.push(request.url());
    }
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Terminal" }).click();

  const panel = page.locator(".terminal-panel");
  await expect(panel).toBeVisible();
  await expect(
    panel.getByText("Host-owned 터미널이 비활성 상태입니다"),
  ).toBeVisible();
  await expect(
    panel.getByText("Agent Host가 설정되지 않아 터미널을 사용할 수 없습니다."),
  ).toBeVisible();
  expect(terminalCreateRequests).toEqual([]);

  const box = await panel.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height);

  const result = await new AxeBuilder({ page }).include(".terminal-panel").analyze();
  const critical = result.violations
    .filter((violation) => violation.impact === "critical")
    .map((violation) => ({ id: violation.id, nodes: violation.nodes.length }));
  expect(critical).toEqual([]);

  await panel
    .getByRole("button", { name: "터미널 패널 닫기" })
    .click();
  await expect(page.locator("aside.inspector")).toHaveAttribute(
    "aria-hidden",
    "true",
  );
  await expect(page.locator("aside.inspector")).toHaveAttribute("inert", "");
});

test("renders sanitized attach output through xterm without a real process", async ({
  page,
}) => {
  let projectId = "";
  const terminalSessionId = "terminal-e2e-xterm";
  const workspaceBindingId = "workspace-e2e-xterm";
  const occurredAt = "2027-03-04T10:00:00.000Z";
  const output = "\u001b[32mXTERM RENDER READY\u001b[0m\r\n";
  const outputBytes = Buffer.from(output, "utf8");

  await page.route("**/api/bootstrap*", async (route) => {
    const response = await route.fetch();
    const payload = (await response.json()) as {
      projects: Array<{ id: string }>;
      terminal?: unknown;
      terminalWorkspaces?: unknown[];
    };
    projectId = payload.projects[0].id;
    payload.terminal = { protocolVersion: 1, status: "ready" };
    payload.terminalWorkspaces = [
      {
        id: workspaceBindingId,
        revision: 1,
        displayName: "E2E managed workspace",
        projectId,
        kind: "managed",
        access: "write",
        status: "ready",
        enabled: true,
      },
    ];
    await route.fulfill({
      response,
      json: payload,
    });
  });
  await page.route(
    /\/api\/projects\/[^/]+\/terminal-sessions\/[^/]+\/attach(?:\?|$)/,
    async (route) => {
      const afterSequence = new URL(route.request().url()).searchParams.get(
        "afterSequence",
      );
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          protocolVersion: 1,
          mode: "delta",
          session: runningTerminalSession(
            terminalSessionId,
            projectId,
            workspaceBindingId,
            occurredAt,
          ),
          frames:
            afterSequence === null
              ? [
                  {
                    protocolVersion: 1,
                    terminalSessionId,
                    generation: 1,
                    sequence: 1,
                    channel: "stdout",
                    dataBase64: outputBytes.toString("base64"),
                    byteCount: outputBytes.byteLength,
                    contentSha256: createHash("sha256")
                      .update(outputBytes)
                      .digest("hex"),
                    sanitized: true,
                    occurredAt,
                  },
                ]
              : [],
          nextCursor: { generation: 1, sequence: 1 },
        }),
      });
    },
  );
  await page.route(
    /\/api\/projects\/[^/]+\/terminal-sessions(?:\?|$)/,
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          sessions: [
            runningTerminalSession(
              terminalSessionId,
              projectId,
              workspaceBindingId,
              occurredAt,
            ),
          ],
        }),
      });
    },
  );

  await page.goto("/");
  await page.getByRole("button", { name: "Terminal" }).click();

  const panel = page.locator(".terminal-panel");
  await expect(panel.locator(".xterm")).toBeVisible();
  await expect(panel.locator(".xterm")).toContainText("XTERM RENDER READY");
  await expect(panel.getByText("powershell-default · running")).toBeVisible();
  await expect(panel.getByRole("textbox", { name: "터미널 입력" })).toBeEnabled();

  const result = await new AxeBuilder({ page }).include(".terminal-panel").analyze();
  const critical = result.violations
    .filter((violation) => violation.impact === "critical")
    .map((violation) => ({ id: violation.id, nodes: violation.nodes.length }));
  expect(critical).toEqual([]);
});

function runningTerminalSession(
  terminalSessionId: string,
  projectId: string,
  workspaceBindingId: string,
  timestamp: string,
) {
  return {
    protocolVersion: 1,
    terminalSessionId,
    projectId,
    workspaceBindingId,
    workspaceBindingRevision: 1,
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
    generation: 1,
    state: "running",
    nextOutputSequence: 2,
    lastCheckpointSequence: 1,
    capabilities: {
      canAttach: true,
      canInput: true,
      canResize: true,
      canSignal: true,
      canTerminate: true,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}
