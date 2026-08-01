import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const RUN_ID = "40000000-0000-4000-8000-000000000001";
const CREATED_AT = "2026-08-01T00:00:00.000Z";

test.use({ serviceWorkers: "block" });

test("mobile PWA answers a clarification and resolves the resulting R1 plan", async ({
  context,
  page,
}) => {
  let phase: "question" | "approval" | "done" = "question";
  let clarificationPayload: Record<string, unknown> | undefined;
  let approvalPayload: Record<string, unknown> | undefined;
  await context.addCookies([{
    name: "ari_remote_csrf",
    value: "csrf-test-token",
    domain: "127.0.0.1",
    path: "/",
  }]);
  await page.route(/\/api\/remote\/session$/, (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ remoteSession: { schemaVersion: 1, session: { id: "session-1", status: "active" } } }),
  }));
  await page.route(/\/api\/remote\/inbox$/, (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      remoteInbox: {
        schemaVersion: 1,
        questions: phase === "question" ? [runSummary(true)] : [],
        approvals: phase === "approval" ? [runSummary(false)] : [],
      },
    }),
  }));
  await page.route(new RegExp(`/api/remote/runs/${RUN_ID}$`), (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      remoteRun: {
        ...runSummary(phase === "question"),
        plan: phase === "question" ? undefined : {
          summary: "공식 릴리스 자료를 조사합니다.",
          tasks: [{ id: "research", title: "공식 자료 조사", description: "공식 출처만 확인", role: "researcher" }],
        },
        tasks: [],
        events: [],
      },
    }),
  }));
  await page.route(new RegExp(`/api/remote/runs/${RUN_ID}/artifacts$`), (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ remoteArtifacts: { schemaVersion: 1, runId: RUN_ID, artifacts: [] } }),
  }));
  await page.route(new RegExp(`/api/remote/runs/${RUN_ID}/clarification$`), async (route) => {
    clarificationPayload = route.request().postDataJSON() as Record<string, unknown>;
    phase = "approval";
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ remoteRun: runSummary(false) }) });
  });
  await page.route(new RegExp(`/api/remote/runs/${RUN_ID}/approval$`), async (route) => {
    approvalPayload = route.request().postDataJSON() as Record<string, unknown>;
    phase = "done";
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ remoteRun: { ...runSummary(false), status: "queued", approvalPending: false } }) });
  });

  await page.goto("/remote");
  await expect(page.getByRole("heading", { name: "확인이 필요한 업무" })).toBeVisible();
  await page.getByRole("button", { name: /Cesium Release 조사/ }).click();
  await expect(page.getByRole("heading", { name: "어느 릴리스 채널을 조사할까요?" })).toBeVisible();
  await page.getByRole("textbox", { name: /업무 범위나 기준/ }).fill("Stable 채널만 조사해 주세요.");
  await page.getByRole("button", { name: "답변하고 계속" }).click();
  await expect(page.getByRole("heading", { name: "이 계획으로 Agent 업무를 실행할까요?" })).toBeVisible();
  expect(clarificationPayload).toMatchObject({
    answer: "Stable 채널만 조사해 주세요.",
    confirmation: "respond-to-work-clarification",
  });
  await page.getByRole("button", { name: "승인하고 실행" }).click();
  await expect(page.getByRole("heading", { name: "확인이 필요한 업무" })).toBeVisible();
  expect(approvalPayload).toEqual({ approved: true, confirmation: "resolve-r1-work-plan" });

  const accessibility = await new AxeBuilder({ page }).analyze();
  expect(accessibility.violations.filter((item) => ["serious", "critical"].includes(item.impact ?? ""))).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

function runSummary(question: boolean) {
  return {
    schemaVersion: 1,
    runId: RUN_ID,
    projectId: "project-1",
    threadId: "thread-1",
    objective: "Cesium Release 조사",
    status: question ? "planning" : "awaiting_approval",
    approvalRequired: true,
    approvalPending: !question,
    ...(question ? {
      clarification: {
        gateId: "gate-1",
        requestHash: "f".repeat(64),
        question: "어느 릴리스 채널을 조사할까요?",
        state: "open",
        version: 1,
        createdAt: CREATED_AT,
      },
    } : { planSummary: "공식 릴리스 자료를 조사합니다." }),
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
}
