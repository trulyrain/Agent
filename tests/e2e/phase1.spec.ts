import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

function desktopOnly(projectName: string) {
  test.skip(projectName !== "desktop-chromium", "Mutating lifecycle scenarios run once on desktop; responsive coverage has its own test.");
}

async function showProjectActions(page: Page, projectName: string) {
  const row = page.locator(".project-row").filter({
    has: page.getByRole("button", { name: projectName, exact: true }),
  });
  await row.hover();
  return row;
}

test("browser payloads expose provider state without secrets or private environment names", async ({ page, request }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const bootstrapResponse = await request.get("/api/bootstrap");
  expect(bootstrapResponse.ok()).toBeTruthy();
  const bootstrapText = await bootstrapResponse.text();
  await page.goto("/");
  const browserText = `${await page.content()}\n${await page.locator("body").innerText()}`;
  const exposed = `${bootstrapText}\n${browserText}`;
  for (const privateName of [
    "LOCAL_LLM_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "CODEX_WORKER_ENABLED",
    "ANTIGRAVITY_WORKER_ENABLED",
    "ARI_DATA_DIR",
  ]) {
    expect(exposed).not.toContain(privateName);
  }
  expect(exposed).not.toMatch(/\bsk-[A-Za-z0-9_-]{12,}\b/);
});

test("mutation APIs distinguish invalid input and missing resources", async ({ request }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const invalid = await request.patch("/api/projects/validation-target", { data: {} });
  expect(invalid.status()).toBe(400);
  const missing = await request.patch("/api/projects/00000000-0000-4000-8000-000000000000", {
    data: { name: "Missing project" },
  });
  expect(missing.status()).toBe(404);
});

test("Project lifecycle is connected through accessible menus and archive", async ({ page }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const name = `E2E project ${Date.now()}`;
  const renamed = `${name} renamed`;

  await page.goto("/");
  await page.getByRole("button", { name: "프로젝트 추가" }).click();
  await page.getByRole("dialog", { name: "새 프로젝트" }).getByLabel("프로젝트 이름").fill(name);
  await page.getByRole("button", { name: "프로젝트 만들기" }).click();
  await showProjectActions(page, name);
  await expect(page.getByRole("button", { name: `${name} 프로젝트 메뉴` })).toBeVisible();

  await page.getByRole("button", { name: `${name} 프로젝트 메뉴` }).click();
  await page.getByRole("menuitem", { name: "프로젝트 이름 변경" }).click();
  await page.getByRole("dialog", { name: "프로젝트 이름 변경" }).getByLabel("프로젝트 이름").fill(renamed);
  await page.getByRole("dialog", { name: "프로젝트 이름 변경" }).getByRole("button", { name: "저장" }).click();
  await showProjectActions(page, renamed);
  await expect(page.getByRole("button", { name: `${renamed} 프로젝트 메뉴` })).toBeVisible();

  await page.getByRole("button", { name: `${renamed} 프로젝트 메뉴` }).click();
  await page.getByRole("menuitem", { name: "프로젝트 고정" }).click();
  await showProjectActions(page, renamed);
  await page.getByRole("button", { name: `${renamed} 프로젝트 메뉴` }).click();
  await page.getByRole("menuitem", { name: "작업 보관" }).click();
  await expect(page.getByRole("button", { name: `${renamed} 프로젝트 메뉴` })).toHaveCount(0);

  await page.getByRole("button", { name: "보관함" }).click();
  await showProjectActions(page, renamed);
  await page.getByRole("button", { name: `${renamed} 프로젝트 메뉴` }).click();
  await page.getByRole("menuitem", { name: "프로젝트 복원" }).click();
  await page.getByRole("button", { name: "프로젝트로 돌아가기" }).click();
  await showProjectActions(page, renamed);
  await page.getByRole("button", { name: `${renamed} 프로젝트 메뉴` }).click();
  await page.getByRole("menuitem", { name: "제거하기" }).click();
  await page.getByRole("dialog", { name: "프로젝트 제거 확인" }).getByRole("button", { name: "제거하기" }).click();
  await expect(page.getByRole("button", { name: `${renamed} 프로젝트 메뉴` })).toHaveCount(0);
});

test("Thread body search, rename, move, archive, restore and delete remain in one session", async ({ page, request }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const marker = `body-marker-${Date.now()}`;
  const renamed = `Renamed conversation ${Date.now()}`;
  const targetName = `Move target ${Date.now()}`;
  const bootstrap = await (await request.get("/api/bootstrap")).json();
  const sourceProject = bootstrap.projects.find((project: { status: string }) => project.status === "active");
  expect(sourceProject).toBeTruthy();
  const targetResponse = await request.post("/api/projects", { data: { name: targetName } });
  expect(targetResponse.ok()).toBeTruthy();

  await page.goto("/");
  await page.locator(".project-picker").click();
  await page.getByRole("menuitem", { name: sourceProject.name }).click();
  await page.getByRole("button", { name: "새 작업" }).click();
  await page.locator("textarea").fill("새 대화의 첫 메시지입니다");
  await page.getByRole("button", { name: "메시지 보내기" }).click();
  await expect(page.getByText("데모 모드 응답입니다. 실제 모델은 호출되지 않았습니다.")).toBeVisible({ timeout: 30_000 });
  await page.locator("textarea").fill(`두 번째 메시지 본문 ${marker}`);
  await page.getByRole("button", { name: "메시지 보내기" }).click();
  await expect(page.getByText(`두 번째 메시지 본문 ${marker}`, { exact: true })).toBeVisible();

  await page.keyboard.press("Control+K");
  const search = page.getByRole("dialog", { name: "대화 검색" });
  await search.getByLabel("검색어").fill(marker);
  await search.getByLabel("프로젝트").selectOption({ label: sourceProject.name });
  await search.getByLabel("모드").selectOption("chat");
  await expect(search.getByRole("listbox", { name: "검색 결과" }).getByRole("option")).toHaveCount(1);
  await search.getByLabel("검색어").press("Enter");
  await expect(page.getByText(`두 번째 메시지 본문 ${marker}`, { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "대화 메뉴" }).click();
  await page.getByRole("menuitem", { name: "대화 이름 변경" }).click();
  await page.getByRole("dialog", { name: "대화 이름 변경" }).getByLabel("대화 이름").fill(renamed);
  await page.getByRole("dialog", { name: "대화 이름 변경" }).getByRole("button", { name: "저장" }).click();
  await expect(page.getByRole("heading", { name: renamed })).toBeVisible();

  await page.getByRole("button", { name: "대화 메뉴" }).click();
  await page.getByRole("menuitem", { name: "대화 고정" }).click();
  await page.getByRole("button", { name: "대화 메뉴" }).click();
  await page.getByRole("menuitem", { name: "다른 프로젝트로 이동" }).click();
  await page.getByRole("dialog", { name: "대화 이동" }).getByLabel("대상 프로젝트").selectOption({ label: targetName });
  await page.getByRole("dialog", { name: "대화 이동" }).getByRole("button", { name: "이동" }).click();
  await expect(page.locator(".project-picker")).toContainText(targetName);

  const threadMenu = page.getByRole("button", { name: "대화 메뉴" });
  await expect(threadMenu).toHaveAttribute("aria-expanded", "false");
  await threadMenu.click();
  await page.getByRole("menuitem", { name: "대화 보관" }).click();
  await expect(threadMenu).toHaveAttribute("aria-expanded", "false");
  await threadMenu.click();
  await page.getByRole("menuitem", { name: "대화 복원" }).click();
  await expect(threadMenu).toHaveAttribute("aria-expanded", "false");
  await threadMenu.click();
  await expect(threadMenu).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("menuitem", { name: "대화 삭제" }).click();
  await page.getByRole("dialog", { name: "대화 삭제 확인" }).getByRole("button", { name: "삭제" }).click();
  await expect(page.getByRole("heading", { name: renamed })).toHaveCount(0);
});

test("Temporary Chat is omitted from search/export and can be explicitly closed", async ({ page, request }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const marker = `temporary-marker-${Date.now()}`;
  await page.goto("/");
  await expect(page.locator(".project-picker")).toBeVisible();
  const temporaryCreated = page.waitForResponse((response) =>
    response.url().endsWith("/api/threads") && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Temporary Chat" }).click();
  const temporary = await (await temporaryCreated).json() as { thread: { id: string } };
  await expect(page.getByText("TEMPORARY CHAT")).toBeVisible();
  await page.locator("textarea").fill(marker);
  await page.getByRole("button", { name: "메시지 보내기" }).click();
  await expect(page.getByText("데모 모드 응답입니다. 실제 모델은 호출되지 않았습니다.")).toBeVisible({ timeout: 30_000 });

  await page.keyboard.press("Control+K");
  const search = page.getByRole("dialog", { name: "대화 검색" });
  await search.getByLabel("검색어").fill(marker);
  await expect(search.getByText("검색 결과가 없습니다.")).toBeVisible();
  const exportResponse = await request.get(`/api/data/export?scope=thread&id=${temporary.thread.id}&format=json`);
  expect(exportResponse.status()).toBe(400);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "임시 대화 종료" }).click();
  await expect(page.getByRole("button", { name: "임시 대화 종료" })).toHaveCount(0);
});

test("Work plan can be revised, approved and separately rejected", async ({ page }, testInfo) => {
  desktopOnly(testInfo.project.name);
  await page.goto("/");
  await page.getByTitle("Work 모드").click();
  await page.locator("textarea").fill("검증 가능한 세 단계 업무 계획을 만들어줘");
  await page.getByRole("button", { name: "메시지 보내기" }).click();
  await expect(page.getByRole("heading", { name: "실행 계획을 준비했습니다" })).toBeVisible({ timeout: 60_000 });

  await page.getByRole("button", { name: "수정 요청" }).click();
  const revise = page.getByRole("dialog", { name: "계획 수정 요청" });
  await revise.getByLabel("피드백").fill("두 번째 단계를 먼저 수행하고 검증 기준을 명확히 해줘");
  await revise.getByRole("button", { name: "수정 요청" }).click();
  await expect(page.getByRole("heading", { name: "실행 계획을 준비했습니다" })).toBeVisible({ timeout: 30_000 });

  await page.getByRole("button", { name: "승인하고 실행" }).click();
  await expect(page.getByRole("heading", { name: "업무를 완료했습니다" })).toBeVisible({ timeout: 60_000 });
  const revisedTaskTitles = await page.locator(".work-card .task-item strong").allTextContents();
  expect(new Set(revisedTaskTitles).size).toBe(revisedTaskTitles.length);

  await page.getByRole("button", { name: "새 작업" }).click();
  await page.locator("textarea").fill("이번 계획은 별도로 거절할 수 있게 준비해줘");
  await page.getByRole("button", { name: "메시지 보내기" }).click();
  await expect(page.getByRole("heading", { name: "실행 계획을 준비했습니다" })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "거절" }).click();
  const reject = page.getByRole("dialog", { name: "계획 거절" });
  await reject.getByLabel("피드백").fill("요구사항이 변경되어 이번 실행을 취소합니다");
  await reject.getByRole("button", { name: "계획 거절" }).click();
  await expect(page.getByRole("heading", { name: "업무가 취소되었습니다" })).toBeVisible();
});

test("a new project delegates research to the Research Agent and restores its history", async ({ page, request }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const name = `Cesium research ${Date.now()}`;
  await page.goto("/");
  const createdResponse = page.waitForResponse((response) =>
    response.url().endsWith("/api/projects") && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "프로젝트 추가" }).click();
  await page.getByRole("dialog", { name: "새 프로젝트" }).getByLabel("프로젝트 이름").fill(name);
  await page.getByRole("button", { name: "프로젝트 만들기" }).click();
  const created = await (await createdResponse).json() as { project: { id: string } };

  const workspaces = await (await request.get(`/api/workspaces?projectId=${created.project.id}`)).json() as {
    workspaces: Array<{ kind: string; status: string }>;
  };
  expect(workspaces.workspaces).toEqual([
    expect.objectContaining({ kind: "managed", status: "ready" }),
  ]);

  await page.getByTitle("Work 모드").click();
  await page.locator("textarea").fill(
    "CesiumJS 2026 Release Notes 사전 리서치를 수행해줘. 실시간 Web 조회가 없다면 확인했다고 주장하지 말고 공식 출처 후보와 검증 절차를 제시해줘.",
  );
  await page.getByRole("button", { name: "메시지 보내기" }).click();
  await expect(page.getByRole("heading", { name: "실행 계획을 준비했습니다" })).toBeVisible({ timeout: 60_000 });
  const workCard = page.locator(".work-card");
  await expect(workCard.getByText("정보 정리", { exact: true })).toBeVisible();
  await expect(workCard.getByText("Research Agent", { exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: "승인하고 실행" }).click();
  await expect(page.getByRole("heading", { name: "업무를 완료했습니다" })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Research Agent", { exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: "Agent 실행 결과 보기" }).click();
  const inspector = page.locator(".run-inspector");
  await expect(inspector.getByText("Main Agent", { exact: true })).toBeVisible();
  await expect(inspector.getByText("하위 Agent", { exact: true })).toBeVisible();
  await expect(inspector.getByText("Research Agent", { exact: true }).first()).toBeVisible();
  await expect(inspector.getByText("demo", { exact: true }).first()).toBeVisible();
  await expect(inspector.getByText("ari-demo-v1", { exact: true }).first()).toBeVisible();
  await inspector.locator(".agent-execution-card").filter({ hasText: "정보 정리" }).locator("summary").click();
  await expect(inspector.getByText(/데모 조사 결과/)).toBeVisible();
  await expect(inspector.getByText("품질 검증", { exact: true })).toBeVisible();
  await expect(inspector.getByText("검증 통과", { exact: true })).toBeVisible();
  await expect(inspector.getByText("최종 결과", { exact: true })).toBeVisible();

  const bootstrap = await (await request.get("/api/bootstrap")).json() as {
    runs: Array<{
      projectId: string;
      status: string;
      tasks?: Array<{
        role: string;
        agent?: string;
        provider?: string;
        model?: string;
        status: string;
      }>;
    }>;
  };
  const run = bootstrap.runs
    .filter((candidate) => candidate.projectId === created.project.id)
    .at(-1);
  expect(run).toMatchObject({ status: "completed" });
  expect(run?.tasks).toContainEqual(expect.objectContaining({
    role: "researcher",
    agent: "Research Agent",
    provider: "demo",
    model: "ari-demo-v1",
    status: "completed",
  }));

  await page.reload();
  await expect(page.getByRole("heading", { name: "업무를 완료했습니다" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Research Agent", { exact: true }).first()).toBeVisible();
});

test("Settings persist visual preferences and import requires preview approval", async ({ page, request }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const before = await (await request.get("/api/bootstrap")).json();
  const sourceProject = before.projects.find((project: { status: string }) => project.status === "active");
  const exportedResponse = await request.get(`/api/data/export?scope=project&id=${sourceProject.id}&format=json`);
  expect(exportedResponse.ok()).toBeTruthy();
  const exported = await exportedResponse.json();

  await page.goto("/settings");
  const settingsNavigation = page.getByRole("navigation", { name: "설정 섹션" });
  await settingsNavigation.getByRole("button", { name: /일반/ }).click();
  await page.getByLabel("테마").selectOption("dark");
  await page.getByLabel("시간대").fill("Asia/Seoul");
  await page.getByLabel("글자 크기").selectOption("larger");
  await page.getByRole("button", { name: "변경사항 저장" }).click();
  await expect(page.getByRole("status")).toContainText("다음 실행에도 동일하게 적용");
  await page.reload();
  await page.getByRole("navigation", { name: "설정 섹션" }).getByRole("button", { name: /일반/ }).click();
  await expect(page.getByLabel("테마")).toHaveValue("dark");
  await expect(page.getByLabel("시간대")).toHaveValue("Asia/Seoul");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("html")).toHaveAttribute("data-font-scale", "larger");

  await page.getByRole("navigation", { name: "설정 섹션" }).getByRole("button", { name: /데이터/ }).click();
  await page.getByLabel("JSON 선택").setInputFiles({
    name: "ari-export.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(exported)),
  });
  await expect(page.getByText("가져오기 파일을 검증했습니다")).toBeVisible();
  await expect(page.getByRole("button", { name: "검증된 변경 승인" })).toBeVisible();
  await page.getByRole("button", { name: "검증된 변경 승인" }).click();
  await expect(page.getByText(/가져오기를 완료/)).toBeVisible();
  const after = await (await request.get("/api/bootstrap")).json();
  expect(after.projects.length).toBe(before.projects.length + 1);
});

test("keyboard dialog flow, responsive panels and serious accessibility gate", async ({ page, request }) => {
  const themeResponse = await request.patch("/api/settings", {
    data: { theme: "light", accessibility: { fontScale: "normal" } },
  });
  expect(themeResponse.ok()).toBeTruthy();
  await page.goto("/");
  const compact = (page.viewportSize()?.width ?? 1000) <= 850;
  const projectPicker = page.locator(".project-picker");
  await projectPicker.click();
  const projectMenu = page.getByRole("menu", { name: "프로젝트 선택" });
  await expect(projectMenu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(projectPicker).toBeFocused();
  if (compact) await page.getByRole("button", { name: "사이드바 열기" }).click();
  const searchButton = page.getByRole("button", { name: "검색" });
  await searchButton.click();
  const dialog = page.getByRole("dialog", { name: "대화 검색" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(searchButton).toBeFocused();

  if (compact) {
    const viewportWidth = page.viewportSize()?.width ?? 360;
    await page.getByRole("button", { name: "사이드바 닫기" }).last().click({ position: { x: viewportWidth - 8, y: 100 } });
    await page.getByRole("button", { name: "사이드바 열기" }).click();
    await expect(page.getByRole("button", { name: "사이드바 닫기" }).first()).toBeVisible();
    await page.getByRole("button", { name: "사이드바 닫기" }).last().click({ position: { x: viewportWidth - 8, y: 100 } });
    await page.getByRole("button", { name: "실행 패널 전환" }).click();
    await expect(page.getByRole("button", { name: "실행 패널 닫기" }).first()).toBeVisible();
    await page.getByRole("button", { name: "실행 패널 닫기" }).last().click({ position: { x: 8, y: 100 } });
  }

  const result = await new AxeBuilder({ page }).analyze();
  const blocking = result.violations
    .filter((violation) => violation.impact === "critical" || violation.impact === "serious")
    .map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      nodes: violation.nodes.map((node) => node.target),
    }));
  expect(blocking).toEqual([]);
});
