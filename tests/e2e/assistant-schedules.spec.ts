import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const projectId = "11111111-1111-4111-8111-111111111111";
const threadId = "22222222-2222-4222-8222-222222222222";
type ProjectRecord = { id: string; name: string; status?: string };

test("Schedules reads list, detail and history without exposing mutation controls", async ({ page, request }) => {
  const bootstrapResponse = await request.get("/api/bootstrap");
  expect(bootstrapResponse.ok()).toBeTruthy();
  const bootstrap = await bootstrapResponse.json() as {
    projects: ProjectRecord[];
  };
  const sourceProject = bootstrap.projects.find((project) =>
    project.status === "active"
  ) ?? bootstrap.projects[0];
  expect(sourceProject).toBeTruthy();
  const transitionResponse = await request.post("/api/projects", {
    data: { name: `Schedule transition ${Date.now()}` },
  });
  expect(transitionResponse.ok()).toBeTruthy();
  const transitionProject = (await transitionResponse.json() as {
    project: ProjectRecord;
  }).project;
  const observedProjectFilters: Array<string | null> = [];

  await mockScheduleApi(page, {
    sourceProjectId: sourceProject!.id,
    transitionProject,
    observedProjectFilters,
  });
  await page.goto("/");
  await selectProject(page, sourceProject!.name);
  await openSchedules(page);

  const panel = page.locator(".schedule-panel");
  await expect(panel.getByText("예약 업무 · 읽기 전용")).toBeVisible();
  await expect(panel.getByRole("button", { name: /매일 리서치/ }))
    .toBeVisible();
  await panel.getByRole("button", { name: "이전 일정 더 보기" }).click();
  await expect(panel.getByText("주간 보고서", { exact: true })).toBeVisible();

  await panel.getByRole("button", { name: /매일 리서치/ }).click();
  await expect(panel.getByRole("heading", { name: "매일 리서치" }))
    .toBeVisible();
  await expect(panel.getByText("실행 요청 전달", { exact: true }))
    .toBeVisible();
  await expect(panel.getByText("고정된 실행 구성 있음")).toBeVisible();

  await panel.getByRole("tab", { name: "이력" }).click();
  await expect(panel.getByText("일정 활성화", { exact: true })).toBeVisible();
  await expect(panel.getByRole("tabpanel", { name: "이력" }).getByText(
    "실행 요청 전달",
    { exact: true },
  )).toBeVisible();
  await expect(panel.getByRole("button", {
    name: /일정 (생성|수정|활성화|일시정지|보관)/,
  })).toHaveCount(0);

  const overflow = await panel.evaluate((element) => ({
    panel: element.scrollWidth - element.clientWidth,
    body: document.body.scrollWidth - document.body.clientWidth,
  }));
  expect(overflow.panel).toBeLessThanOrEqual(1);
  expect(overflow.body).toBeLessThanOrEqual(1);

  const viewportWidth = page.viewportSize()?.width ?? 1000;
  if (viewportWidth <= 600) {
    const back = panel.getByRole("button", { name: "예약 업무로 돌아가기" });
    await expect(back).toBeVisible();
    await back.click();
    await expect(panel.getByRole("button", { name: /매일 리서치/ }))
      .toBeFocused();
  } else if (viewportWidth >= 1000) {
    await panel.evaluate((element) => {
      element.style.width = "540px";
      element.style.justifySelf = "start";
    });
    const back = panel.getByRole("button", { name: "예약 업무로 돌아가기" });
    await expect(back).toBeVisible();
    await expect(panel.getByRole("heading", { name: "매일 리서치" }))
      .toBeFocused();
    await back.click();
    await expect(panel.getByRole("button", { name: /매일 리서치/ }))
      .toBeFocused();
    await panel.evaluate((element) => {
      element.style.removeProperty("width");
      element.style.removeProperty("justify-self");
    });
    await expect(back).toBeHidden();
  }

  const accessibility = await new AxeBuilder({ page })
    .include(".schedule-panel")
    .analyze();
  expect(
    accessibility.violations.filter((violation) =>
      violation.impact === "serious" || violation.impact === "critical"
    ),
  ).toEqual([]);

  await selectProject(page, transitionProject.name);
  await expect(panel).toBeVisible();
  const transitionName = `${transitionProject.name} 일정`;
  await expect(panel.getByRole("button", { name: new RegExp(transitionName) }))
    .toBeVisible();
  await expect(panel.getByRole("combobox", { name: "프로젝트" }))
    .toHaveValue(transitionProject.id);
  await expect.poll(() => observedProjectFilters.at(-1))
    .toBe(transitionProject.id);
});

test("Schedule Host failure stays isolated from the conversation composer", async ({ page }) => {
  await page.route(/\/api\/assistant\/schedules(?:\/.*)?(?:\?.*)?$/u, async (route) => {
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      headers: { "cache-control": "no-store" },
      body: JSON.stringify({ error: "Agent Host를 사용할 수 없습니다." }),
    });
  });
  await page.goto("/");
  await openSchedules(page);
  const panel = page.locator(".schedule-panel");
  await expect(panel.getByRole("alert")).toContainText(
    "예약 업무를 불러오지 못했습니다",
  );
  await panel.getByRole("button", { name: "Schedules 닫기" }).click();
  await expect(page.getByPlaceholder("Ari에게 메시지 보내기")).toBeVisible();
});

async function openSchedules(page: Page) {
  const nav = page.locator(".primary-nav");
  const schedules = nav.getByRole("button", { name: "예약 업무" });
  const openSidebar = page.getByRole("button", { name: "사이드바 열기" });
  await expect.poll(async () =>
    await schedules.isVisible() || await openSidebar.isVisible()
  ).toBe(true);
  if (!await schedules.isVisible()) {
    await openSidebar.click();
    await expect(schedules).toBeVisible();
  }
  await schedules.click();
  await expect(page.locator(".schedule-panel")).toBeVisible();
}

async function selectProject(page: Page, projectName: string) {
  const picker = page.locator(".project-picker");
  await picker.focus();
  await picker.press("Enter");
  const item = page.getByRole("menu", { name: "프로젝트 선택" })
    .getByRole("menuitem", { name: projectName, exact: true });
  await expect(item).toBeVisible();
  await item.focus();
  await item.press("Enter");
}

async function mockScheduleApi(page: Page, options: {
  sourceProjectId: string;
  transitionProject: ProjectRecord;
  observedProjectFilters: Array<string | null>;
}) {
  await page.route(/\/api\/assistant\/schedules(?:\/.*)?(?:\?.*)?$/u, async (route) => {
    const url = new URL(route.request().url());
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.endsWith("/history")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({
          entries: [
            {
              schemaVersion: 1,
              scheduleId: "schedule:research",
              scheduleVersion: 3,
              action: "dispatched",
              occurredAt: "2026-08-05T00:00:01.000Z",
              scheduledFor: "2026-08-05T00:00:00.000Z",
              nextRunAt: "2026-08-06T00:00:00.000Z",
            },
            {
              schemaVersion: 1,
              scheduleId: "schedule:research",
              scheduleVersion: 2,
              action: "activated",
              occurredAt: "2026-08-04T00:00:00.000Z",
              nextRunAt: "2026-08-05T00:00:00.000Z",
            },
          ],
        }),
      });
      return;
    }
    if (pathname !== "/api/assistant/schedules") {
      const id = pathname.split("/").at(-1) ?? "";
      const transition = transitionSchedule(options.transitionProject);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({
          schedule: id === "schedule:weekly"
            ? weeklySchedule(options.sourceProjectId)
            : id === transition.scheduleId
              ? transition
              : researchSchedule(options.sourceProjectId),
        }),
      });
      return;
    }
    const filteredProjectId = url.searchParams.get("projectId");
    options.observedProjectFilters.push(filteredProjectId);
    if (filteredProjectId === options.transitionProject.id) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({
          schedules: [transitionSchedule(options.transitionProject)],
        }),
      });
      return;
    }
    const cursor = url.searchParams.get("cursor");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "cache-control": "no-store" },
      body: JSON.stringify(cursor
        ? { schedules: [weeklySchedule(options.sourceProjectId)] }
        : {
            schedules: [researchSchedule(options.sourceProjectId)],
            nextCursor: "next-page",
          }),
    });
  });
}

function researchSchedule(scheduleProjectId = projectId) {
  return {
    schemaVersion: 1,
    scheduleId: "schedule:research",
    version: 3,
    displayName: "매일 리서치",
    projectId: scheduleProjectId,
    threadId,
    mode: "work",
    trigger: {
      kind: "daily",
      localTime: "09:00",
      timeZone: "Asia/Seoul",
      dstGapPolicy: "skip",
      dstOverlapPolicy: "earlier",
    },
    state: "active",
    misfirePolicy: "skip",
    overlapPolicy: "skip",
    nextRunAt: "2026-08-06T00:00:00.000Z",
    lastScheduledFor: "2026-08-05T00:00:00.000Z",
    lastDispatchedAt: "2026-08-05T00:00:01.000Z",
    lastEvaluatedFor: "2026-08-05T00:00:00.000Z",
    lastOutcome: "dispatched",
    compositionStatus: "captured",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:01.000Z",
  };
}

function weeklySchedule(scheduleProjectId = projectId) {
  return {
    ...researchSchedule(scheduleProjectId),
    scheduleId: "schedule:weekly",
    version: 1,
    displayName: "주간 보고서",
    trigger: {
      kind: "weekly",
      daysOfWeek: [1],
      localTime: "17:00",
      timeZone: "Asia/Seoul",
      dstGapPolicy: "skip",
      dstOverlapPolicy: "earlier",
    },
    state: "paused",
    nextRunAt: undefined,
    lastOutcome: undefined,
    compositionStatus: "missing",
  };
}

function transitionSchedule(project: ProjectRecord) {
  return {
    ...researchSchedule(project.id),
    scheduleId: `schedule:project-${project.id}`,
    displayName: `${project.name} 일정`,
  };
}
