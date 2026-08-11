import AxeBuilder from "@axe-core/playwright";
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";

const projectId = "11111111-1111-4111-8111-111111111111";
const threadId = "22222222-2222-4222-8222-222222222222";
const specialistRoleLabels = [
  "Research",
  "Coder",
  "Test",
  "Architecture",
  "Usage",
  "Deployment readiness",
  "Analyst",
] as const;
const specialistRoleIds = [
  "researcher",
  "coder",
  "tester",
  "architect",
  "usage-monitor",
  "deployer",
  "analyst",
] as const;
type SpecialistRoleId = (typeof specialistRoleIds)[number];
type ProjectRecord = {
  id: string;
  name: string;
  status?: string;
  sensitivity?: "public" | "internal" | "confidential";
};
type ThreadRecord = {
  id: string;
  projectId: string;
  title: string;
  mode: "chat" | "work";
  status: "active" | "archived";
};

test("Schedules reads list, detail and history with state-accurate controls", async ({ page, request }) => {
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
  await expect(panel.getByText("예약 업무 · Host에서 실행")).toBeVisible();
  await expect(panel.getByRole("button", { name: "새 예약" })).toBeVisible();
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
  const composition = panel.getByRole("region", { name: "고정된 Agent 구성" });
  await expect(composition).toBeVisible();
  await expect(composition.getByText("Ari Main Agent", { exact: false }).first()).toBeVisible();
  await expect(composition.getByText("Codex CLI", { exact: false }).first()).toBeVisible();
  await expect(composition.getByText("GPT-5.6-Terra", { exact: false }).first()).toBeVisible();
  await expect(composition.getByText("품질 점검", { exact: true })).toBeVisible();
  await expect(composition.getByText("보통", { exact: true }).first()).toBeVisible();
  await expect(composition).not.toContainText("agent:main-internal");
  await expect(composition).not.toContainText("model:terra-internal");

  await panel.getByRole("tab", { name: "이력" }).click();
  await expect(panel.getByText("일정 재개", { exact: true })).toBeVisible();
  await expect(panel.getByText("보관에서 복원", { exact: true })).toBeVisible();
  await expect(panel.getByText("보관 복원 후 활성화", { exact: true }))
    .toBeVisible();
  await expect(panel.getByText(
    "자동 실행 없음 · 실행하려면 별도 활성화",
    { exact: true },
  )).toBeVisible();
  await expect(panel.getByText(
    "활성화 4회차 · 버전 9 설정에서 활성화 · 기존 실행 이력 유지",
    { exact: true },
  )).toBeVisible();
  await expect(panel.getByLabel(/일정 재개 시각/u)).toBeVisible();
  await expect(panel.getByText(
    "직접 일시정지 · 버전 4",
    { exact: false },
  )).toBeVisible();
  await expect(panel.getByText(
    "활성화 2회차 · 버전 5 설정에서 재개 · 기존 실행 이력 유지",
    { exact: true },
  )).toBeVisible();
  await expect(panel.getByText(
    /결과 버전 6 · 다음 실행/u,
  )).toBeVisible();
  await expect(panel.getByText("처음 활성화", { exact: true })).toHaveCount(0);
  await expect(panel.getByRole("tabpanel", { name: "이력" }).getByText(
    "실행 요청 전달",
    { exact: true },
  )).toBeVisible();
  await panel.getByRole("button", { name: "이전 이력 더 보기" }).click();
  await expect(panel.getByText("처음 활성화", { exact: true })).toBeVisible();
  await expect(panel.getByText(
    "활성화 1회차 · 버전 1 설정에서 시작",
    { exact: true },
  )).toBeVisible();
  await expect(panel.getByRole("button", { name: "일시정지", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "수정", exact: true })).toHaveCount(0);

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

  const responsiveBack = panel.getByRole("button", {
    name: "예약 업무로 돌아가기",
  });
  if (await responsiveBack.isVisible()) await responsiveBack.click();
  await panel.getByRole("button", { name: /주간 보고서/ }).click();
  await expect(panel.getByText("구성 누락", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "활성화", exact: true }))
    .toBeDisabled();
  if (await responsiveBack.isVisible()) await responsiveBack.click();

  await selectProject(page, transitionProject.name);
  await expect(panel).toBeVisible();
  const transitionName = `${transitionProject.name} 일정`;
  const transitionItem = panel.getByRole("button", {
    name: new RegExp(transitionName),
  });
  await expect(transitionItem).toBeVisible();
  if (!await panel.getByRole("heading", { name: transitionName }).isVisible()) {
    await transitionItem.click();
  }
  await expect(panel.getByRole("combobox", { name: "프로젝트" }))
    .toHaveValue(transitionProject.id);
  await expect(panel.getByText("기존 예약 · 이름 요약 없음", { exact: true }))
    .toBeVisible();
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

test("Schedule mutations stay paused-first, version-fenced and recover from edit conflict", async ({ page, request }) => {
  const fixture = await createWorkFixture(request);
  const mock = await mockScheduleMutationApi(page, fixture);
  await page.goto("/");

  await selectProject(page, fixture.publicProject.name);
  await openSchedules(page);
  let panel = page.locator(".schedule-panel");
  await panel.getByRole("button", { name: "새 예약" }).click();
  let editor = page.getByRole("dialog", { name: "새 예약 업무" });
  const eligibleProjectIds = await editor.getByLabel("프로젝트", { exact: true })
    .locator("option")
    .evaluateAll((options) => options.map((option) =>
      (option as HTMLOptionElement).value
    ));
  expect(eligibleProjectIds).toContain(fixture.publicProject.id);
  expect(eligibleProjectIds).toContain(fixture.confidentialProject.id);
  expect(eligibleProjectIds).not.toContain(fixture.archivedProject.id);
  await expect(editor.getByLabel("프로젝트", { exact: true }))
    .toHaveValue(fixture.publicProject.id);
  await editor.getByRole("button", { name: "예약 업무 편집기 닫기" }).click();
  await panel.getByRole("button", { name: "Schedules 닫기" }).click();

  await selectProject(page, fixture.project.name);
  await openSchedules(page);

  panel = page.locator(".schedule-panel");
  const newSchedule = panel.getByRole("button", { name: "새 예약" });
  await newSchedule.click();
  editor = page.getByRole("dialog", { name: "새 예약 업무" });
  await expect(editor).toBeVisible();
  for (const role of specialistRoleLabels) {
    await expect(editor.getByRole("checkbox", { name: new RegExp(role, "u") }))
      .toBeVisible();
  }
  for (const role of specialistRoleLabels.slice(1)) {
    await editor.getByRole("checkbox", { name: new RegExp(role, "u") }).check();
  }
  await expect(editor.getByLabel("프로젝트", { exact: true }))
    .toHaveValue(fixture.project.id);
  await editor.getByLabel("이름").fill("매일 품질 리서치");

  await editor.getByRole("button", { name: "예약 업무 편집기 닫기" }).click();
  const discard = page.getByRole("dialog", { name: "예약 업무 변경 취소" });
  await expect(discard).toBeVisible();
  await expect(discard.getByRole("button", { name: "계속 편집" })).toBeFocused();
  await discard.getByRole("button", { name: "계속 편집" }).click();
  editor = page.getByRole("dialog", { name: "새 예약 업무" });
  await expect(editor.getByLabel("이름")).toHaveValue("매일 품질 리서치");

  await editor.getByLabel("대화", { exact: true })
    .selectOption(fixture.thread.id);
  const exactInstruction = "  공식 출처를 조사하고 근거를 정리해줘.\n";
  await editor.getByLabel("Work 지시").fill(exactInstruction);
  await editor.getByRole("button", { name: "서버에서 다음 실행 확인" })
    .click();
  await expect(editor.getByText("다음 실행 예상", { exact: false }))
    .toBeVisible();
  expect(mock.requests.preview).toHaveLength(1);
  expect(Object.keys(mock.requests.preview[0] ?? {})).toEqual(["trigger"]);
  expect(mock.requests.preview[0]).toMatchObject({
    trigger: { kind: "once" },
  });
  await editor.getByLabel("PC가 꺼져 있었을 때").selectOption("run-once");
  await expect(editor.getByText("아직 서버에서 확인하지 않았습니다."))
    .toBeVisible();
  await editor.getByRole("button", { name: "서버에서 다음 실행 확인" })
    .click();
  await expect(editor.getByText("다음 실행 예상", { exact: false }))
    .toBeVisible();
  expect(mock.requests.preview).toHaveLength(2);
  const editorLayout = await editor.evaluate((element) => {
    const footer = element.querySelector<HTMLElement>(".schedule-editor-footer");
    const footerBounds = footer?.getBoundingClientRect();
    return {
      dialogOverflow: element.scrollWidth - element.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      footerTop: footerBounds?.top ?? -1,
      footerBottom: footerBounds?.bottom ?? Number.MAX_SAFE_INTEGER,
      viewportHeight: window.innerHeight,
    };
  });
  expect(editorLayout.dialogOverflow).toBeLessThanOrEqual(1);
  expect(editorLayout.bodyOverflow).toBeLessThanOrEqual(1);
  expect(editorLayout.footerTop).toBeGreaterThanOrEqual(0);
  expect(editorLayout.footerBottom).toBeLessThanOrEqual(editorLayout.viewportHeight + 1);
  const editorAccessibility = await new AxeBuilder({ page })
    .include(".schedule-editor-dialog")
    .analyze();
  expect(editorAccessibility.violations.filter((violation) =>
    violation.impact === "serious" || violation.impact === "critical"
  )).toEqual([]);
  await editor.getByRole("button", { name: "일시정지 상태로 저장" }).click();

  await expect(editor).toBeHidden();
  await expect(panel.getByRole("heading", { name: "매일 품질 리서치" }))
    .toBeVisible();
  await expect(panel.getByText(
    "예약 업무를 일시정지 상태로 저장했습니다. 활성화 전까지 실행되지 않습니다.",
  )).toBeVisible();
  await expect(panel.getByLabel("예약 업무 상세", { exact: true })
    .getByText("일시정지", { exact: true })).toBeVisible();
  expect(mock.requests.create).toHaveLength(1);
  expect(mock.requests.create[0]).toMatchObject({
    projectId: fixture.project.id,
    threadId: fixture.thread.id,
    instruction: exactInstruction,
    specialistRoles: specialistRoleIds,
  });
  expect(mock.requests.create[0]).not.toHaveProperty("requestedAt");
  expect(mock.detailReads).toBeGreaterThanOrEqual(1);

  await panel.getByRole("button", { name: "수정", exact: true }).click();
  editor = page.getByRole("dialog", { name: "예약 업무 수정" });
  await expect(editor.getByText(
    "일정이나 지시를 수정해도 Agent와 모델 구성은 자동으로 바뀌지 않습니다.",
    { exact: true },
  ))
    .toBeVisible();
  await expect(editor.getByText("Ari Main Agent", { exact: false }).first()).toBeVisible();
  await expect(editor.getByLabel("Work 지시 교체")).toHaveValue("");
  await editor.getByLabel("이름").fill("매일 검증 리서치");
  await editor.getByRole("button", { name: "변경사항 저장" }).click();
  await expect(editor).toBeHidden();
  expect(mock.requests.update).toHaveLength(1);
  expect(mock.requests.update[0]).toMatchObject({ expectedVersion: 1 });
  expect(mock.requests.update[0]).not.toHaveProperty("instruction");
  expect(mock.requests.update[0]).not.toHaveProperty("specialistRoles");
  expect(mock.requests.update[0]).not.toHaveProperty("bindingUpdate");
  expect(mock.requests.update[0]).not.toHaveProperty("requestedAt");
  expect(mock.detailReads).toBeGreaterThanOrEqual(2);

  const detailReadsBeforeRefresh = mock.detailReads;
  await panel.getByRole("button", { name: "수정", exact: true }).click();
  editor = page.getByRole("dialog", { name: "예약 업무 수정" });
  const refreshBinding = editor.getByRole("button", {
    name: "새 구성으로 다시 고정",
    exact: true,
  });
  await expect(refreshBinding).toHaveAttribute("aria-pressed", "false");
  await refreshBinding.press("Enter");
  await expect(editor.getByRole("button", {
    name: "새 구성으로 다시 고정",
    exact: true,
  })).toHaveAttribute("aria-pressed", "true");
  await expect(refreshBinding).toHaveAttribute(
    "aria-describedby",
    /schedule-rebind-warning/u,
  );
  await refreshBinding.press("Enter");
  await expect(refreshBinding).toHaveAttribute("aria-pressed", "false");
  await expect(editor.getByRole("button", { name: "변경사항 저장" }))
    .toBeDisabled();
  await refreshBinding.press("Enter");
  const rebindRoleGroup = editor.getByRole("group", {
    name: "재고정할 전문 Agent 역할",
  });
  for (const role of specialistRoleLabels) {
    const roleCheckbox = editor.getByRole("checkbox", {
      name: new RegExp(role, "u"),
    });
    await expect(roleCheckbox).toBeChecked();
    await roleCheckbox.uncheck();
  }
  await editor.getByRole("button", { name: "변경 및 구성 재고정" }).click();
  await expect(editor.getByText(
    "전문 Agent 역할을 하나 이상 선택하세요.",
    { exact: true },
  )).toBeVisible();
  await expect(rebindRoleGroup).toBeFocused();
  for (const role of specialistRoleLabels) {
    await editor.getByRole("checkbox", { name: new RegExp(role, "u") }).check();
  }
  await editor.getByRole("button", { name: "변경 및 구성 재고정" }).click();
  await expect(editor).toBeHidden();
  expect(mock.requests.update).toHaveLength(2);
  expect(mock.requests.update[1]).toMatchObject({
    expectedVersion: 2,
    bindingUpdate: {
      mode: "refresh",
      specialistRoles: specialistRoleIds,
    },
  });
  await expect.poll(() => mock.detailReads).toBeGreaterThan(detailReadsBeforeRefresh);
  await expect(panel.getByText("Refreshed Ari Main Agent", { exact: false }).first())
    .toBeVisible();
  await expect(panel.getByText("GPT-5.6-Sol", { exact: false }).first())
    .toBeVisible();

  const activate = panel.getByRole("button", { name: "활성화", exact: true });
  await activate.click();
  let transition = page.getByRole("dialog", { name: "예약 업무 활성화" });
  await transition.getByRole("button", { name: "취소" }).click();
  await expect(activate).toBeFocused();
  await activate.click();
  transition = page.getByRole("dialog", { name: "예약 업무 활성화" });
  await transition.getByRole("button", { name: "예약 업무 활성화", exact: true }).click();
  await expect(transition).toBeHidden();
  await expect(panel.getByRole("button", { name: "일시정지", exact: true })).toBeVisible();
  expect(mock.requests.activate[0]).toMatchObject({ expectedVersion: 3 });
  expect(mock.requests.activate[0]).not.toHaveProperty("requestedAt");

  await panel.getByRole("button", { name: "일시정지", exact: true }).click();
  transition = page.getByRole("dialog", { name: "예약 업무 일시정지" });
  await transition.getByRole("button", { name: "예약 업무 일시정지", exact: true }).click();
  await expect(panel.getByRole("button", { name: "활성화", exact: true })).toBeVisible();
  expect(mock.requests.pause[0]).toMatchObject({ expectedVersion: 4 });

  mock.conflictOnNextUpdate = true;
  await panel.getByRole("button", { name: "수정", exact: true }).click();
  editor = page.getByRole("dialog", { name: "예약 업무 수정" });
  await editor.getByLabel("이름").fill("충돌한 로컬 초안");
  await editor.getByRole("button", { name: "새 구성으로 다시 고정" }).click();
  await editor.getByRole("button", { name: "변경 및 구성 재고정" }).click();
  await expect(editor.getByRole("alert")).toContainText("변경 충돌");
  await expect(editor.getByLabel("이름")).toHaveValue("충돌한 로컬 초안");
  await expect(editor.getByRole("button", { name: "새 구성으로 다시 고정" }))
    .toHaveAttribute("aria-pressed", "true");
  expect(mock.requests.update[2]).toMatchObject({
    expectedVersion: 5,
    bindingUpdate: {
      mode: "refresh",
      specialistRoles: specialistRoleIds,
    },
  });
  await editor.getByRole("button", { name: "예약 업무 편집기 닫기" }).click();
  await page.getByRole("dialog", { name: "예약 업무 변경 취소" })
    .getByRole("button", { name: "변경 버리기" }).click();
  await expect(panel.getByRole("heading", { name: "서버에서 변경된 일정" }))
    .toBeVisible();

  await panel.getByRole("button", { name: "보관", exact: true }).click();
  transition = page.getByRole("dialog", { name: "예약 업무 보관" });
  await transition.getByRole("button", { name: "예약 업무 보관", exact: true }).click();
  await expect(panel.getByText("표시할 예약 업무가 없습니다")).toBeVisible();
  await panel.getByRole("combobox", { name: "상태" }).selectOption("archived");
  if ((page.viewportSize()?.width ?? 1000) <= 600) {
    await panel.getByRole("button", { name: /서버에서 변경된 일정/ }).click();
  }
  await expect(panel.getByRole("heading", { name: "서버에서 변경된 일정" }))
    .toBeVisible();

  const restore = panel.getByRole("button", { name: "복원", exact: true });
  await restore.click();
  transition = page.getByRole("dialog", { name: "예약 업무 복원" });
  await expect(transition.getByText(
    "복원 직후에는 일시정지 상태이며 자동 실행되지 않습니다.",
    { exact: false },
  )).toBeVisible();
  await expect(transition.getByText(
    "다음 실행 시각을 계산하거나 Work를 큐에 넣지 않습니다.",
    { exact: false },
  )).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(transition).toBeHidden();
  await expect(restore).toBeFocused();

  mock.failNextRestore = true;
  await restore.click();
  transition = page.getByRole("dialog", { name: "예약 업무 복원" });
  const confirmRestore = transition.getByRole("button", {
    name: "일시정지 상태로 복원",
    exact: true,
  });
  await confirmRestore.click();
  await expect(transition.getByRole("alert")).toContainText(
    "복원 상태를 확인하지 못했습니다.",
  );
  await confirmRestore.click();
  await expect(transition).toBeHidden();
  await expect(panel.getByRole("combobox", { name: "상태" }))
    .toHaveValue("current");
  const restoredHeading = panel.getByRole("heading", {
    name: "서버에서 변경된 일정",
  });
  await expect(restoredHeading).toBeVisible();
  await expect(restoredHeading).toBeFocused();
  await expect(panel.getByLabel("예약 업무 상세", { exact: true })
    .getByText("일시정지", { exact: true })).toBeVisible();
  await expect(panel.getByRole("status").filter({
    hasText: "예약 업무를 일시정지 상태로 복원했습니다. 자동 실행되지 않으며, 실행하려면 별도로 활성화하세요.",
  })).toBeVisible();
  await expect(panel.getByRole("button", { name: "활성화", exact: true }))
    .toBeVisible();
  expect(mock.requests.restore).toHaveLength(2);
  expect(mock.requests.restore[0]).toEqual(mock.requests.restore[1]);
  expect(mock.requests.restore[0]).toMatchObject({ expectedVersion: 7 });
  expect(mock.requests.restore[0]).not.toHaveProperty("requestedAt");
  expect(Object.keys(mock.requests.restore[0] ?? {}).sort()).toEqual([
    "expectedVersion",
    "operationId",
  ]);

  await panel.getByRole("button", { name: "보관", exact: true }).click();
  transition = page.getByRole("dialog", { name: "예약 업무 보관" });
  await transition.getByRole("button", { name: "예약 업무 보관", exact: true }).click();
  await expect(panel.getByText("표시할 예약 업무가 없습니다")).toBeVisible();

  await panel.getByRole("combobox", { name: "상태" }).selectOption("archived");
  if ((page.viewportSize()?.width ?? 1000) <= 600) {
    await panel.getByRole("button", { name: /서버에서 변경된 일정/ }).click();
  }
  mock.restoreAuthoritativeState = "active";
  await panel.getByRole("button", { name: "복원", exact: true }).click();
  transition = page.getByRole("dialog", { name: "예약 업무 복원" });
  await transition.getByRole("button", {
    name: "일시정지 상태로 복원",
    exact: true,
  }).click();
  await expect(transition).toBeHidden();
  await expect(panel.getByRole("combobox", { name: "상태" }))
    .toHaveValue("current");
  await expect(panel.getByRole("heading", { name: "서버에서 변경된 일정" }))
    .toBeFocused();
  await expect(panel.getByLabel("예약 업무 상세", { exact: true })
    .getByText("활성", { exact: true })).toBeVisible();
  await expect(panel.getByRole("status").filter({
    hasText: "복원은 처리됐지만 이후 상태가 변경되어 최신 상태를 표시합니다.",
  })).toBeVisible();
  await expect(panel.getByRole("button", { name: "일시정지", exact: true }))
    .toBeVisible();

  await panel.getByRole("button", { name: "일시정지", exact: true }).click();
  transition = page.getByRole("dialog", { name: "예약 업무 일시정지" });
  await transition.getByRole("button", {
    name: "예약 업무 일시정지",
    exact: true,
  }).click();
  await panel.getByRole("button", { name: "보관", exact: true }).click();
  transition = page.getByRole("dialog", { name: "예약 업무 보관" });
  await transition.getByRole("button", {
    name: "예약 업무 보관",
    exact: true,
  }).click();
  await panel.getByRole("combobox", { name: "상태" }).selectOption("archived");
  if ((page.viewportSize()?.width ?? 1000) <= 600) {
    await panel.getByRole("button", { name: /서버에서 변경된 일정/ }).click();
  }
  mock.restoreAuthoritativeState = "archived";
  await panel.getByRole("button", { name: "복원", exact: true }).click();
  transition = page.getByRole("dialog", { name: "예약 업무 복원" });
  await transition.getByRole("button", {
    name: "일시정지 상태로 복원",
    exact: true,
  }).click();
  await expect(transition).toBeHidden();
  await expect(panel.getByRole("combobox", { name: "상태" }))
    .toHaveValue("archived");
  await expect(panel.getByRole("heading", { name: "서버에서 변경된 일정" }))
    .toBeFocused();
  await expect(panel.getByLabel("예약 업무 상세", { exact: true })
    .getByText("보관", { exact: true })).toBeVisible();
  await expect(panel.getByRole("status").filter({
    hasText: "복원은 처리됐지만 이후 상태가 변경되어 최신 상태를 표시합니다.",
  })).toBeVisible();
  await expect(panel.getByRole("button", { name: "복원", exact: true }))
    .toBeVisible();

  await panel.getByRole("combobox", { name: "상태" }).selectOption("current");
  await expect(panel.getByText("표시할 예약 업무가 없습니다")).toBeVisible();
  await newSchedule.click();
  editor = page.getByRole("dialog", { name: "새 예약 업무" });
  await editor.getByLabel("이름").fill("충돌 범위 검증 일정");
  await editor.getByLabel("프로젝트", { exact: true })
    .selectOption(fixture.project.id);
  await editor.getByLabel("대화", { exact: true })
    .selectOption(fixture.thread.id);
  await editor.getByLabel("Work 지시").fill("충돌 시 목록과 포커스를 검증해줘.");
  await editor.getByRole("button", { name: "일시정지 상태로 저장" }).click();
  await expect(panel.getByRole("heading", { name: "충돌 범위 검증 일정" }))
    .toBeVisible();

  mock.conflictOnNextUpdate = true;
  mock.archiveOnNextConflict = true;
  await panel.getByRole("button", { name: "수정", exact: true }).click();
  editor = page.getByRole("dialog", { name: "예약 업무 수정" });
  await editor.getByLabel("이름").fill("보관 충돌 로컬 초안");
  await editor.getByRole("button", { name: "변경사항 저장" }).click();
  await expect(editor.getByRole("alert")).toContainText("변경 충돌");
  await expect(editor.getByLabel("이름")).toHaveValue("보관 충돌 로컬 초안");
  await editor.getByRole("button", { name: "예약 업무 편집기 닫기" }).click();
  await page.getByRole("dialog", { name: "예약 업무 변경 취소" })
    .getByRole("button", { name: "변경 버리기" }).click();
  await expect(panel.getByText("표시할 예약 업무가 없습니다")).toBeVisible();
  await expect(newSchedule).toBeFocused();
  await panel.getByRole("combobox", { name: "상태" }).selectOption("archived");
  if ((page.viewportSize()?.width ?? 1000) <= 600) {
    await panel.getByRole("button", { name: /다른 실행에서 보관된 일정/ }).click();
  }
  await expect(panel.getByRole("heading", { name: "다른 실행에서 보관된 일정" }))
    .toBeVisible();

  const editorOverflow = await page.evaluate(() => ({
    body: document.body.scrollWidth - document.body.clientWidth,
  }));
  expect(editorOverflow.body).toBeLessThanOrEqual(1);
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

async function createWorkFixture(request: APIRequestContext) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const projectResponse = await request.post("/api/projects", {
    data: {
      name: `Schedule mutation ${suffix}`,
      sensitivity: "internal",
    },
  });
  expect(projectResponse.status()).toBe(201);
  const project = (await projectResponse.json() as { project: ProjectRecord }).project;
  const threadResponse = await request.post("/api/threads", {
    data: {
      projectId: project.id,
      mode: "work",
      title: "Schedule Work",
    },
  });
  expect(threadResponse.status()).toBe(201);
  const thread = (await threadResponse.json() as { thread: ThreadRecord }).thread;
  const publicProjectResponse = await request.post("/api/projects", {
    data: {
      name: `Schedule public ${suffix}`,
      sensitivity: "public",
    },
  });
  expect(publicProjectResponse.status()).toBe(201);
  const publicProject = (await publicProjectResponse.json() as {
    project: ProjectRecord;
  }).project;
  const confidentialProjectResponse = await request.post("/api/projects", {
    data: {
      name: `Schedule confidential ${suffix}`,
      sensitivity: "confidential",
    },
  });
  expect(confidentialProjectResponse.status()).toBe(201);
  const confidentialProject = (await confidentialProjectResponse.json() as {
    project: ProjectRecord;
  }).project;
  const archivedProjectResponse = await request.post("/api/projects", {
    data: {
      name: `Schedule archived ${suffix}`,
      sensitivity: "internal",
    },
  });
  expect(archivedProjectResponse.status()).toBe(201);
  const archivedProject = (await archivedProjectResponse.json() as {
    project: ProjectRecord;
  }).project;
  return {
    project,
    thread,
    publicProject,
    confidentialProject,
    archivedProject,
  };
}

async function mockScheduleMutationApi(
  page: Page,
  fixture: {
    project: ProjectRecord;
    thread: ThreadRecord;
    confidentialProject: ProjectRecord;
    archivedProject: ProjectRecord;
  },
) {
  type Body = Record<string, unknown>;
  const requests = {
    preview: [] as Body[],
    create: [] as Body[],
    update: [] as Body[],
    activate: [] as Body[],
    pause: [] as Body[],
    archive: [] as Body[],
    restore: [] as Body[],
  };
  const control = {
    requests,
    conflictOnNextUpdate: false,
    archiveOnNextConflict: false,
    failNextRestore: false,
    restoreAuthoritativeState: undefined as "active" | "archived" | undefined,
    detailReads: 0,
  };
  let schedule: ReturnType<typeof mutationSchedule> | undefined;
  let refreshedComposition = false;
  let currentSpecialistRoles: SpecialistRoleId[] = ["researcher"];

  await page.route(/\/api\/bootstrap(?:\?.*)?$/u, async (route) => {
    const response = await route.fetch();
    const body = await response.json() as {
      projects: ProjectRecord[];
      [key: string]: unknown;
    };
    await route.fulfill({
      response,
      json: {
        ...body,
        projects: body.projects.map((project) =>
          project.id === fixture.archivedProject.id
            ? { ...project, status: "archived" }
            : project
        ),
      },
    });
  });

  await page.route(/\/api\/assistant\/schedules(?:\/.*)?(?:\?.*)?$/u, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = decodeURIComponent(url.pathname);
    const method = request.method();
    const json = async () => await request.postDataJSON() as Body;
    const respond = async (status: number, body: unknown) => route.fulfill({
      status,
      contentType: "application/json",
      headers: { "cache-control": "no-store" },
      body: JSON.stringify(body),
    });

    if (method === "GET" && pathname === "/api/assistant/schedules") {
      const requestedProject = url.searchParams.get("projectId");
      const states = url.searchParams.getAll("state");
      const visible = schedule &&
        (!requestedProject || requestedProject === schedule.projectId) &&
        (states.length === 0 || states.includes(schedule.state));
      await respond(200, { schedules: visible ? [schedule] : [] });
      return;
    }
    if (method === "GET" && pathname.endsWith("/history")) {
      await respond(200, { entries: [] });
      return;
    }
    if (method === "GET") {
      control.detailReads += 1;
      await respond(schedule ? 200 : 404, schedule
        ? {
            schedule: scheduleDetail(
              schedule,
              "available",
              refreshedComposition ? "refreshed" : "initial",
              currentSpecialistRoles,
            ),
          }
        : { error: "예약 업무를 찾을 수 없습니다." });
      return;
    }
    if (method === "POST" && pathname === "/api/assistant/schedules/preview") {
      const body = await json();
      requests.preview.push(body);
      await respond(200, {
        schemaVersion: 1,
        evaluatedAt: "2026-08-05T03:00:00.000Z",
        nextRunAt: "2099-01-01T00:00:00.000Z",
      });
      return;
    }
    if (method === "POST" && pathname === "/api/assistant/schedules") {
      const body = await json();
      requests.create.push(body);
      currentSpecialistRoles = readSpecialistRoles(body.specialistRoles);
      schedule = mutationSchedule(fixture, body);
      refreshedComposition = false;
      await respond(200, { schedule });
      return;
    }
    if (method === "PATCH") {
      const body = await json();
      requests.update.push(body);
      if (!schedule) {
        await respond(404, { error: "예약 업무를 찾을 수 없습니다." });
        return;
      }
      if (control.conflictOnNextUpdate) {
        control.conflictOnNextUpdate = false;
        const archiveOnConflict = control.archiveOnNextConflict;
        control.archiveOnNextConflict = false;
        schedule = {
          ...schedule,
          version: schedule.version + 1,
          displayName: archiveOnConflict
            ? "다른 실행에서 보관된 일정"
            : "서버에서 변경된 일정",
          ...(archiveOnConflict
            ? { state: "archived" as const, nextRunAt: undefined }
            : {}),
          updatedAt: "2026-08-05T02:00:00.000Z",
        };
        await respond(409, { error: "예약 업무가 변경되었습니다." });
        return;
      }
      schedule = {
        ...schedule,
        version: schedule.version + 1,
        displayName: String(body.displayName ?? schedule.displayName),
        trigger: (body.trigger ?? schedule.trigger) as typeof schedule.trigger,
        misfirePolicy: (body.misfirePolicy ?? schedule.misfirePolicy) as "skip" | "run-once",
        updatedAt: "2026-08-05T01:00:00.000Z",
      };
      if (
        typeof body.bindingUpdate === "object" &&
        body.bindingUpdate !== null &&
        (body.bindingUpdate as Record<string, unknown>).mode === "refresh"
      ) {
        currentSpecialistRoles = readSpecialistRoles(
          (body.bindingUpdate as Record<string, unknown>).specialistRoles,
        );
        refreshedComposition = true;
      }
      await respond(200, { schedule });
      return;
    }

    const action = pathname.split("/").at(-1) as
      | "activate"
      | "pause"
      | "archive"
      | "restore";
    const body = await json();
    requests[action].push(body);
    if (!schedule) {
      await respond(404, { error: "예약 업무를 찾을 수 없습니다." });
      return;
    }
    if (action === "restore" && control.failNextRestore) {
      control.failNextRestore = false;
      await respond(503, { error: "복원 상태를 확인하지 못했습니다." });
      return;
    }
    const transitioned: ReturnType<typeof mutationSchedule> = {
      ...schedule,
      version: schedule.version + 1,
      state: action === "activate"
        ? "active"
        : action === "archive"
          ? "archived"
          : "paused",
      ...(action === "activate"
        ? { nextRunAt: "2099-01-01T00:00:00.000Z" }
        : { nextRunAt: undefined }),
      updatedAt: "2026-08-05T03:00:00.000Z",
    };
    schedule = action === "restore" && control.restoreAuthoritativeState
      ? {
          ...transitioned,
          version: transitioned.version + 1,
          state: control.restoreAuthoritativeState,
          ...(control.restoreAuthoritativeState === "active"
            ? { nextRunAt: "2099-01-02T00:00:00.000Z" }
            : { nextRunAt: undefined }),
          updatedAt: "2026-08-05T03:00:01.000Z",
        }
      : transitioned;
    control.restoreAuthoritativeState = undefined;
    await respond(200, { schedule });
  });
  return control;
}

function mutationSchedule(
  fixture: { project: ProjectRecord; thread: ThreadRecord },
  body: Record<string, unknown>,
) {
  return {
    schemaVersion: 1 as const,
    scheduleId: "schedule:web:mutation-test",
    version: 1,
    displayName: String(body.displayName),
    projectId: fixture.project.id,
    threadId: fixture.thread.id,
    mode: "work" as const,
    trigger: body.trigger as Record<string, unknown>,
    state: "paused" as "paused" | "active" | "completed" | "archived",
    misfirePolicy: (body.misfirePolicy ?? "skip") as "skip" | "run-once",
    overlapPolicy: "skip" as const,
    compositionStatus: "captured" as const,
    createdAt: "2026-08-05T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
  };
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
      const older = url.searchParams.get("cursor") === "history-older";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify({
          entries: older
            ? [
                {
                  schemaVersion: 2,
                  scheduleId: "schedule:research",
                  scheduleVersion: 4,
                  action: "paused",
                  occurredAt: "2026-08-04T01:00:00.000Z",
                },
                {
                  schemaVersion: 2,
                  scheduleId: "schedule:research",
                  scheduleVersion: 2,
                  action: "activated",
                  occurredAt: "2026-08-03T00:00:00.000Z",
                  nextRunAt: "2026-08-04T00:00:00.000Z",
                  activation: {
                    schemaVersion: 1,
                    kind: "initial",
                    activationOrdinal: 1,
                    startedFromVersion: 1,
                  },
                },
              ]
            : [
                {
                  schemaVersion: 3,
                  scheduleId: "schedule:research",
                  scheduleVersion: 10,
                  action: "activated",
                  occurredAt: "2026-08-05T00:00:00.000Z",
                  nextRunAt: "2026-08-06T00:00:00.000Z",
                  activation: {
                    schemaVersion: 2,
                    kind: "archive-restore",
                    activationOrdinal: 4,
                    activatedFromVersion: 9,
                    archiveVersion: 7,
                    archivedAt: "2026-08-04T05:00:00.000Z",
                    restoreVersion: 8,
                    restoredAt: "2026-08-04T06:00:00.000Z",
                  },
                },
                {
                  schemaVersion: 3,
                  scheduleId: "schedule:research",
                  scheduleVersion: 8,
                  action: "restored",
                  occurredAt: "2026-08-04T06:00:00.000Z",
                },
                {
                  schemaVersion: 2,
                  scheduleId: "schedule:research",
                  scheduleVersion: 7,
                  action: "dispatched",
                  occurredAt: "2026-08-05T00:00:01.000Z",
                  scheduledFor: "2026-08-05T00:00:00.000Z",
                  nextRunAt: "2026-08-06T00:00:00.000Z",
                },
                {
                  schemaVersion: 2,
                  scheduleId: "schedule:research",
                  scheduleVersion: 6,
                  action: "activated",
                  occurredAt: "2026-08-04T03:00:00.000Z",
                  nextRunAt: "2026-08-05T00:00:00.000Z",
                  activation: {
                    schemaVersion: 1,
                    kind: "resume",
                    activationOrdinal: 2,
                    resumedFromVersion: 5,
                    pauseVersion: 4,
                    pausedAt: "2026-08-04T01:00:00.000Z",
                    pauseCause: "manual",
                  },
                },
              ],
          ...(older ? {} : { nextCursor: "history-older" }),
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
            ? scheduleDetail(weeklySchedule(options.sourceProjectId), "missing")
            : id === transition.scheduleId
              ? scheduleDetail(transition, "legacy")
              : scheduleDetail(researchSchedule(options.sourceProjectId)),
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
    version: 10,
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

function scheduleDetail<T extends object>(
  schedule: T,
  status: "available" | "legacy" | "missing" = "available",
  identity: "initial" | "refreshed" = "initial",
  selectedSpecialistRoles: readonly SpecialistRoleId[] = ["researcher"],
) {
  if (status !== "available") {
    return {
      ...schedule,
      compositionSummaryStatus: status,
    };
  }
  return {
    ...schedule,
    compositionSummaryStatus: "available" as const,
    compositionSummary: {
      schemaVersion: 1 as const,
      capturedAt: identity === "refreshed"
        ? "2026-08-05T01:00:00.000Z"
        : "2026-08-01T00:00:00.000Z",
      routingPolicy: identity === "refreshed"
        ? "quality" as const
        : "balanced" as const,
      assignments: [
        {
          role: "main",
          agentDisplayName: identity === "refreshed"
            ? "Refreshed Ari Main Agent"
            : "Ari Main Agent",
          agentDefinitionRevision: identity === "refreshed" ? 8 : 7,
          ownerKind: "runtime" as const,
          ownerDisplayName: "Codex CLI",
          ownerRevision: identity === "refreshed" ? 5 : 4,
          modelDisplayName: identity === "refreshed"
            ? "GPT-5.6-Sol"
            : "GPT-5.6-Terra",
          modelProfileRevision: identity === "refreshed" ? 4 : 3,
          reasoningEffort: identity === "refreshed"
            ? "high" as const
            : "medium" as const,
        },
        ...selectedSpecialistRoles.map((role, index) => ({
          role,
          agentDisplayName: `${role} Agent`,
          agentDefinitionRevision: 5 + index,
          ownerKind: "provider" as const,
          ownerDisplayName: "all4land LLM",
          ownerRevision: 2,
          modelDisplayName: "Research Model",
          modelProfileRevision: 8,
          reasoningEffort: "high" as const,
        })),
        {
          role: "verifier",
          agentDisplayName: "Quality Verification Agent",
          agentDefinitionRevision: 6,
          ownerKind: "runtime" as const,
          ownerDisplayName: "Codex CLI",
          ownerRevision: 4,
          modelDisplayName: "GPT-5.6-Terra",
          modelProfileRevision: 3,
          reasoningEffort: "medium" as const,
        },
      ],
    },
  };
}

function readSpecialistRoles(value: unknown): SpecialistRoleId[] {
  if (!Array.isArray(value)) return ["researcher"];
  const selected = specialistRoleIds.filter((role) => value.includes(role));
  return selected.length > 0 ? [...selected] : ["researcher"];
}
