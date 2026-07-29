import AxeBuilder from "@axe-core/playwright";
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

test("collapsed panels leave the tab order and the permission picker has complete keyboard behavior", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Keyboard and inert behavior is verified once on desktop.");
  await page.goto("/");

  const sidebar = page.locator(".sidebar");
  const inspector = page.locator(".inspector");
  await page.getByRole("button", { name: "사이드바 닫기" }).click();
  await expect(sidebar).toHaveAttribute("aria-hidden", "true");
  await expect(sidebar).toHaveAttribute("inert", "");
  await page.getByRole("button", { name: "사이드바 열기" }).click();
  await expect(sidebar).toHaveAttribute("aria-hidden", "false");
  await expect(sidebar).not.toHaveAttribute("inert", "");

  await page.getByRole("button", { name: "실행 패널 전환" }).click();
  await expect(inspector).toHaveAttribute("aria-hidden", "true");
  await expect(inspector).toHaveAttribute("inert", "");
  await page.getByRole("button", { name: "실행 패널 전환" }).click();
  await expect(inspector).toHaveAttribute("aria-hidden", "false");

  const permissionTrigger = page.locator(".composer-pill:not(.model-pill)");
  await permissionTrigger.click();
  const permissionMenu = page.getByRole("menu", { name: "로컬 도구 승인 방식" });
  await expect(permissionMenu).toBeVisible();
  await expect(permissionMenu.getByRole("menuitemradio", { checked: true })).toBeFocused();
  await page.keyboard.press("End");
  await expect(permissionMenu.getByRole("menuitemradio").last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(permissionMenu).toBeHidden();
  await expect(permissionTrigger).toBeFocused();

  await permissionTrigger.click();
  await page.locator(".topbar").click();
  await expect(permissionMenu).toBeHidden();
});

test("switching Chat and Work from an existing conversation starts an explicit new draft", async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Immutable thread mode is verified once on desktop.");
  const bootstrapResponse = await request.get("/api/bootstrap");
  expect(bootstrapResponse.ok()).toBeTruthy();
  const bootstrap = await bootstrapResponse.json();
  const now = new Date().toISOString();
  const project = {
    ...(bootstrap.projects[0] ?? {}),
    id: "immutable-mode-project",
    name: "Immutable mode project",
    status: "active",
    sensitivity: "internal",
    updatedAt: now,
  };
  const thread = {
    id: "immutable-chat-thread",
    projectId: project.id,
    title: "기존 Chat 대화",
    mode: "chat",
    status: "active",
    temporary: false,
    createdAt: now,
    updatedAt: now,
  };
  await page.route("**/api/bootstrap*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...bootstrap,
        projects: [project],
        threads: [thread],
        messages: [{
          id: "immutable-message",
          threadId: thread.id,
          role: "user",
          content: "이 대화의 모드는 바뀌면 안 됩니다.",
          status: "completed",
          createdAt: now,
        }],
        runs: [],
        settings: {
          ...bootstrap.settings,
          ui: { ...bootstrap.settings?.ui, lastActiveProjectId: project.id },
        },
      }),
    });
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: thread.title })).toBeVisible();
  const work = page.getByRole("button", { name: "Work" });
  await expect(work).toHaveAttribute("title", "현재 대화는 유지하고 Work 새 대화를 시작합니다.");
  await work.click();
  await expect(page.getByRole("heading", { name: "어떤 일을 맡겨볼까요?" })).toBeVisible();
  await expect(page.getByRole("heading", { name: thread.title })).toHaveCount(0);
  await expect(work).toHaveClass(/active/);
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

test("settings modal paints the bootstrap snapshot while diagnostics refresh in the background", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Initial settings paint is verified once on desktop.");
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "GET") {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    await route.continue();
  });

  await page.goto("/");
  const refreshed = page.waitForResponse((response) =>
    response.request().method() === "GET"
    && new URL(response.url()).pathname === "/api/settings",
  );
  await page.getByRole("button", { name: "Ari 설정 열기" }).click();
  const dialog = page.getByRole("dialog", { name: "Ari 설정" });

  await expect(dialog.getByRole("navigation", { name: "설정 섹션" })).toBeVisible({ timeout: 1_500 });
  await expect(dialog.getByRole("tab", { name: "모델 공급자" })).toBeVisible({ timeout: 1_500 });
  await expect(dialog.getByText("설정을 준비하고 있습니다", { exact: true })).toHaveCount(0);
  await refreshed;
});

test("a new conversation shows progress before delayed thread creation finishes", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "First-message progress is verified once on desktop.");
  await page.route("**/api/threads", async (route) => {
    if (route.request().method() === "POST") {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    await route.continue();
  });

  await page.goto("/");
  await page.getByRole("button", { name: "새 작업" }).click();
  await page.getByPlaceholder("Ari에게 메시지 보내기").fill("첫 메시지 진행 상태 회귀 테스트");
  await page.getByRole("button", { name: "메시지 보내기" }).click();

  const pending = page.getByRole("status").filter({ hasText: "Ari가 요청을 시작하고 있습니다" });
  await expect(pending).toBeVisible({ timeout: 750 });
  await expect(pending.locator("time")).toContainText("초");
  await expect(page.getByText("데모 모드 응답입니다. 실제 모델은 호출되지 않았습니다.")).toBeVisible({ timeout: 30_000 });
});

test("stops an in-flight Chat response without leaving an error banner", async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Chat stop behavior is verified once on desktop.");
  const bootstrapResponse = await request.get("/api/bootstrap");
  expect(bootstrapResponse.ok()).toBeTruthy();
  const bootstrap = await bootstrapResponse.json();
  const now = new Date().toISOString();
  const project = {
    ...(bootstrap.projects[0] ?? {}),
    id: "cancel-project",
    name: "Cancel project",
    status: "active",
    sensitivity: "internal",
    updatedAt: now,
  };
  const thread = {
    id: "cancel-thread",
    projectId: project.id,
    title: "Cancelable response",
    mode: "chat",
    status: "active",
    temporary: false,
    createdAt: now,
    updatedAt: now,
  };
  const catalog = [{
    id: "cancel-provider",
    label: "Cancel Provider",
    ownerType: "provider",
    kind: "test",
    source: "registered",
    maxSensitivity: "confidential",
    models: [{ id: "cancel-model", label: "Cancel Model", reasoningEfforts: ["medium"], modes: ["chat"] }],
  }];
  let messages: Array<Record<string, unknown>> = [];
  let messageBody: Record<string, unknown> | undefined;
  let releaseMessage!: () => void;
  const messageRelease = new Promise<void>((resolve) => {
    releaseMessage = resolve;
  });

  await page.route("**/api/bootstrap*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...bootstrap,
        projects: [project],
        threads: [thread],
        messages,
        runs: [],
        modelCatalog: catalog,
        defaultModelSelection: {
          providerId: catalog[0].id,
          model: catalog[0].models[0].id,
          reasoningEffort: "medium",
          source: "settings",
        },
        settings: {
          ...bootstrap.settings,
          modelSelection: {
            providerId: catalog[0].id,
            model: catalog[0].models[0].id,
            reasoningEffort: "medium",
          },
          ui: { ...bootstrap.settings?.ui, lastActiveProjectId: project.id },
        },
      }),
    });
  });
  await page.route("**/api/threads/*/messages", async (route) => {
    messageBody = route.request().postDataJSON() as Record<string, unknown>;
    messages = [
      { id: "cancel-user", threadId: thread.id, role: "user", content: messageBody.content, status: "completed", createdAt: now },
      { id: "cancel-assistant", threadId: thread.id, role: "assistant", content: "", status: "pending", metadata: { startedAt: now }, createdAt: now },
    ];
    await messageRelease;
    await route.fulfill({
      status: 499,
      contentType: "application/json",
      body: JSON.stringify({ error: "cancelled" }),
    }).catch(() => undefined);
  });
  await page.route("**/api/threads/*/cancel-response", async (route) => {
    const body = route.request().postDataJSON() as { responseId?: string };
    expect(body.responseId).toBe(messageBody?.responseId);
    messages = messages.map((message) => message.id === "cancel-assistant"
      ? {
          ...message,
          content: "응답 생성을 중지했습니다.",
          error: "응답 생성을 중지했습니다.",
          status: "failed",
          metadata: { ...(message.metadata as object), cancelled: true, cancelledAt: new Date().toISOString() },
        }
      : message);
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({ cancellationRequested: true, message: messages[1] }),
    });
    setTimeout(releaseMessage, 100);
  });

  await page.goto("/");
  await page.getByPlaceholder("Ari에게 메시지 보내기").fill("길게 답변해줘");
  await page.getByRole("button", { name: "메시지 보내기" }).click();
  await expect(page.getByRole("button", { name: "응답 생성 중지" })).toBeVisible();
  await page.getByRole("button", { name: "응답 생성 중지" }).click();
  await expect(page.getByText("응답 생성을 중지했습니다.", { exact: true })).toBeVisible();
  await expect(page.locator(".message-content.cancelled")).toBeVisible();
  await expect(page.locator(".error-banner")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "응답 생성 중지" })).toHaveCount(0);
});

test("restores a pending Chat after refresh and still allows it to be stopped", async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Refresh recovery is verified once on desktop.");
  const bootstrapResponse = await request.get("/api/bootstrap");
  expect(bootstrapResponse.ok()).toBeTruthy();
  const bootstrap = await bootstrapResponse.json();
  const now = new Date().toISOString();
  const project = {
    ...(bootstrap.projects[0] ?? {}),
    id: "refresh-cancel-project",
    name: "Refresh cancel project",
    status: "active",
    sensitivity: "internal",
    updatedAt: now,
  };
  const thread = {
    id: "refresh-cancel-thread",
    projectId: project.id,
    title: "Refresh pending response",
    mode: "chat",
    status: "active",
    temporary: false,
    createdAt: now,
    updatedAt: now,
  };
  const catalog = [{
    id: "refresh-cancel-provider",
    label: "Refresh Provider",
    ownerType: "provider",
    kind: "test",
    source: "registered",
    maxSensitivity: "confidential",
    models: [{ id: "refresh-cancel-model", label: "Refresh Model", reasoningEfforts: [], modes: ["chat"] }],
  }];
  let messagePosts = 0;
  let messages: Array<Record<string, unknown>> = [
    { id: "refresh-user", threadId: thread.id, role: "user", content: "아직 답변 중", status: "completed", createdAt: now },
    { id: "refresh-assistant", threadId: thread.id, role: "assistant", content: "", status: "pending", metadata: { startedAt: now }, createdAt: now },
  ];

  await page.route("**/api/bootstrap*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...bootstrap,
        projects: [project],
        threads: [thread],
        messages,
        runs: [],
        modelCatalog: catalog,
        defaultModelSelection: {
          providerId: catalog[0].id,
          model: catalog[0].models[0].id,
          reasoningEffort: "auto",
          source: "settings",
        },
        settings: {
          ...bootstrap.settings,
          modelSelection: {
            providerId: catalog[0].id,
            model: catalog[0].models[0].id,
            reasoningEffort: "auto",
          },
          ui: { ...bootstrap.settings?.ui, lastActiveProjectId: project.id },
        },
      }),
    });
  });
  await page.route("**/api/threads/*/messages", async (route) => {
    messagePosts += 1;
    await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "duplicate" }) });
  });
  await page.route("**/api/threads/*/cancel-response", async (route) => {
    messages = messages.map((message) => message.id === "refresh-assistant"
      ? {
          ...message,
          content: "응답 생성을 중지했습니다.",
          error: "응답 생성을 중지했습니다.",
          status: "failed",
          metadata: { ...(message.metadata as object), cancelled: true, cancelledAt: new Date().toISOString() },
        }
      : message);
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({ cancellationRequested: true, message: messages[1] }),
    });
  });

  await page.goto("/");
  await page.reload();
  await expect(page.getByRole("button", { name: "응답 생성 중지" })).toBeVisible();
  await page.getByPlaceholder("Ari에게 메시지 보내기").fill("중복 요청 금지");
  await page.getByPlaceholder("Ari에게 메시지 보내기").press("Enter");
  await expect.poll(() => messagePosts).toBe(0);
  await page.getByRole("button", { name: "응답 생성 중지" }).click();
  await expect(page.locator(".message-content.cancelled")).toContainText("응답 생성을 중지했습니다.");
  await page.reload();
  await expect(page.locator(".message-content.cancelled")).toContainText("응답 생성을 중지했습니다.");
  await expect(page.getByRole("button", { name: "응답 생성 중지" })).toHaveCount(0);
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

test("composer exposes only the server-filtered registered model catalog", async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Model catalog behavior is verified once on desktop.");
  const bootstrapResponse = await request.get("/api/bootstrap");
  expect(bootstrapResponse.ok()).toBeTruthy();
  const bootstrap = await bootstrapResponse.json();
  const catalog = [{
    id: "provider:user:e2e-composer",
    label: "Registered E2E AI",
    ownerType: "provider",
    kind: "openai-compatible",
    source: "registered",
    maxSensitivity: "confidential",
    models: [
      { id: "registered-e2e-model", label: "Registered E2E Model", reasoningEfforts: ["low", "medium"], modes: ["chat"] },
      { id: "work-only-model", label: "Work-only Model", reasoningEfforts: [], modes: ["work"] },
    ],
  }, {
    id: "provider:user:e2e-public-only",
    label: "Public-only Registered AI",
    ownerType: "provider",
    kind: "openai-api",
    source: "registered",
    maxSensitivity: "public",
    models: [{ id: "public-only-model", label: "Public-only Model", reasoningEfforts: [], modes: ["chat", "work"] }],
  }];
  let messageBody: Record<string, unknown> | undefined;
  let failNextModelSave = false;
  let modelSaveCount = 0;
  let savedModelSelection = {
    providerId: catalog[0].id,
    model: catalog[0].models[0].id,
    reasoningEffort: "medium",
  };

  await page.route("**/api/bootstrap*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...bootstrap,
        // The diagnostic list intentionally still contains all built-in Gateway adapters.
        // None of those entries may leak into the composer catalog.
        modelCatalog: catalog,
        defaultModelSelection: {
          ...savedModelSelection,
          source: "settings",
        },
        settings: {
          ...bootstrap.settings,
          modelSelection: savedModelSelection,
        },
      }),
    });
  });
  await page.route("**/api/settings", async (route) => {
    const modelSelection = (route.request().postDataJSON() as { modelSelection?: Record<string, unknown> } | null)?.modelSelection;
    if (route.request().method() === "PATCH") {
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      if (failNextModelSave) {
        failNextModelSave = false;
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ error: "Model selection save rejected for E2E." }),
        });
        return;
      }
      if (modelSelection) {
        modelSaveCount += 1;
        savedModelSelection = modelSelection as typeof savedModelSelection;
      }
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        settings: {
          ...bootstrap.settings,
          modelSelection: savedModelSelection,
        },
      }),
    });
  });
  await page.route("**/api/threads/*/messages", async (route) => {
    messageBody = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mode: "chat" }) });
  });

  await page.goto("/");
  await page.getByPlaceholder("Ari에게 메시지 보내기").fill("등록한 모델로 전달할 요청입니다.");
  await expect(page.locator(".model-pill")).toContainText("Registered E2E AI · Registered E2E Model · 보통");
  await page.locator(".model-pill").click();
  const modelMenu = page.getByRole("dialog", { name: "모델 설정" });
  const registeredProvider = modelMenu.getByRole("option", { name: /Registered E2E AI/ });
  await expect(registeredProvider).toBeVisible();
  await expect(registeredProvider).toContainText("1/2개 사용 가능");
  await registeredProvider.click();
  await expect(modelMenu.getByRole("option", { name: /Registered E2E Model/ })).toBeVisible();
  const workOnlyModel = modelMenu.getByRole("option", { name: /Work-only Model/ });
  await expect(workOnlyModel).toBeDisabled();
  await expect(workOnlyModel).toContainText("현재 Chat 모드를 지원하지 않는 모델입니다.");
  await expect(workOnlyModel).toHaveAttribute("title", "현재 Chat 모드를 지원하지 않는 모델입니다.");

  await modelMenu.getByRole("button", { name: "공급자 목록으로 돌아가기" }).click();
  const publicOnlyProvider = modelMenu.getByRole("option", { name: /Public-only Registered AI/ });
  await expect(publicOnlyProvider).toBeVisible();
  await expect(publicOnlyProvider).toContainText("현재 정책에서 사용 불가");
  await publicOnlyProvider.click();
  const publicOnlyModel = modelMenu.getByRole("option", { name: /Public-only Model/ });
  await expect(publicOnlyModel).toBeDisabled();
  await expect(publicOnlyModel).toContainText(
    "프로젝트는 내부(internal) 데이터지만 이 공급자는 공개(public) 데이터까지만 허용됩니다.",
  );
  await expect(publicOnlyModel).toHaveAttribute(
    "title",
    "프로젝트는 내부(internal) 데이터지만 이 공급자는 공개(public) 데이터까지만 허용됩니다.",
  );
  for (const unregistered of ["Local LLM", "OpenAI Responses", "Gemini Native", "Codex CLI", "Antigravity CLI", "Demo (no external model)"]) {
    await expect(modelMenu.getByText(unregistered, { exact: true })).toHaveCount(0);
  }

  await modelMenu.getByRole("button", { name: "공급자 목록으로 돌아가기" }).click();
  await modelMenu.getByRole("option", { name: /Registered E2E AI/ }).click();
  await modelMenu.getByRole("radio", { name: "낮음" }).click();
  await modelMenu.getByRole("button", { name: "적용" }).click();
  await expect(page.locator(".model-pill")).toContainText("Registered E2E AI · Registered E2E Model · 낮음", { timeout: 500 });
  await expect(page.locator(".composer-note")).toContainText("저장 중", { timeout: 500 });
  await expect(page.locator(".send-button")).toBeDisabled();
  await expect(page.locator(".composer-note")).toContainText("다음 메시지부터 적용됩니다.", { timeout: 5_000 });
  await expect(modelMenu).toBeHidden();
  expect(modelSaveCount).toBe(1);
  await expect(page.locator(".send-button")).toBeEnabled();
  await page.getByRole("button", { name: "메시지 보내기" }).click();
  await expect.poll(() => messageBody).toBeDefined();
  expect({
    preferredProvider: messageBody?.preferredProvider,
    preferredModel: messageBody?.preferredModel,
    reasoningEffort: messageBody?.reasoningEffort,
  }).toEqual({
    preferredProvider: "provider:user:e2e-composer",
    preferredModel: "registered-e2e-model",
    reasoningEffort: "low",
  });

  failNextModelSave = true;
  await page.locator(".model-pill").click();
  await modelMenu.getByRole("option", { name: /Registered E2E AI/ }).click();
  await modelMenu.getByRole("radio", { name: "보통" }).click();
  await modelMenu.getByRole("button", { name: "적용" }).click();
  await expect(page.locator(".model-pill")).toContainText("Registered E2E AI · Registered E2E Model · 보통", { timeout: 500 });
  await expect(page.locator(".error-banner")).toContainText("Model selection save rejected for E2E.", { timeout: 5_000 });
  await expect(modelMenu).toBeVisible();
  await expect(modelMenu.locator(".model-picker-error")).toContainText("Model selection save rejected for E2E.");
  await expect(page.locator(".model-pill")).toContainText("Registered E2E AI · Registered E2E Model · 낮음");
  expect(modelSaveCount).toBe(1);
});

test("model picker stays compact, single-surface and keyboard accessible", async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Responsive picker behavior is verified once on Chromium.");
  const bootstrapResponse = await request.get("/api/bootstrap");
  expect(bootstrapResponse.ok()).toBeTruthy();
  const bootstrap = await bootstrapResponse.json();
  const providerId = "provider:user:e2e-compact-picker";
  const models = Array.from({ length: 20 }, (_, index) => ({
    id: `compact-model-${index + 1}`,
    label: `긴 모델 이름 ${String(index + 1).padStart(2, "0")} · Compact reasoning model`,
    reasoningEfforts: ["low", "medium", "high"],
    modes: ["chat", "work"],
  }));
  const selection = {
    providerId,
    model: models[0].id,
    reasoningEffort: "medium",
  };

  await page.route("**/api/bootstrap*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...bootstrap,
        modelCatalog: [{
          id: providerId,
          label: "Compact E2E Provider",
          ownerType: "provider",
          kind: "openai-compatible",
          source: "registered",
          maxSensitivity: "confidential",
          models,
        }],
        defaultModelSelection: { ...selection, source: "settings" },
        settings: { ...bootstrap.settings, modelSelection: selection },
      }),
    });
  });

  await page.goto("/");
  const trigger = page.locator(".model-pill");

  for (const viewport of [{ width: 768, height: 720 }, { width: 360, height: 720 }]) {
    await page.setViewportSize(viewport);
    await trigger.click();
    const picker = page.getByRole("dialog", { name: "모델 설정" });
    await expect(picker).toBeVisible();
    const providerList = picker.getByRole("listbox", { name: "등록된 모델 공급자" });
    await expect(providerList).toBeVisible();
    const providerRow = providerList.getByRole("option", { name: /Compact E2E Provider/ });
    const providerAlignment = await providerRow.evaluate((element) => {
      const row = element.getBoundingClientRect();
      const arrow = element.lastElementChild?.getBoundingClientRect();
      return {
        display: getComputedStyle(element).display,
        trailingGap: arrow ? row.right - arrow.right : Number.POSITIVE_INFINITY,
      };
    });
    expect(providerAlignment.display).toBe("grid");
    expect(providerAlignment.trailingGap).toBeLessThanOrEqual(12);

    const rootLayout = await picker.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
        viewportWidth: document.documentElement.clientWidth,
        viewportHeight: document.documentElement.clientHeight,
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(rootLayout.left).toBeGreaterThanOrEqual(0);
    expect(rootLayout.right).toBeLessThanOrEqual(rootLayout.viewportWidth + 1);
    expect(rootLayout.bottom).toBeLessThanOrEqual(rootLayout.viewportHeight + 1);
    expect(rootLayout.width).toBeLessThanOrEqual(344.5);
    expect(rootLayout.height).toBeLessThanOrEqual(420.5);
    expect(rootLayout.overflowX).toBe(0);

    await providerRow.click();
    await expect(providerList).toHaveCount(0);
    const modelList = picker.getByRole("listbox", { name: "Compact E2E Provider 모델" });
    await expect(modelList).toBeVisible();
    const modelLayout = await modelList.evaluate((element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      hiddenProviderButtons: document.querySelectorAll("[data-model-provider-id]").length,
    }));
    expect(modelLayout.scrollHeight).toBeGreaterThan(modelLayout.clientHeight);
    expect(modelLayout.hiddenProviderButtons).toBe(0);

    if (viewport.width === 360) {
      const result = await new AxeBuilder({ page }).include(".model-popover").analyze();
      expect(result.violations.filter((violation) => ["critical", "serious"].includes(violation.impact ?? ""))).toEqual([]);
    }

    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await expect(trigger).toBeFocused();
  }

  await trigger.click();
  await page.locator(".topbar").click();
  await expect(page.getByRole("dialog", { name: "모델 설정" })).toBeHidden();
});

test("switches across registered providers and models with exact visible execution provenance", async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Mixed model dispatch behavior is verified once on desktop.");
  const projectResponse = await request.post("/api/projects", {
    data: {
      name: `Mixed model E2E ${Date.now()}`,
      description: "Isolated mixed model browser test",
      sensitivity: "internal",
    },
  });
  expect(projectResponse.status()).toBe(201);
  const { project } = await projectResponse.json();
  const threadResponse = await request.post("/api/threads", {
    data: { projectId: project.id, mode: "chat", title: "Mixed model E2E" },
  });
  expect(threadResponse.status()).toBe(201);
  const { thread } = await threadResponse.json();
  const bootstrapResponse = await request.get("/api/bootstrap");
  expect(bootstrapResponse.ok()).toBeTruthy();
  const bootstrap = await bootstrapResponse.json();
  const catalog = [{
    id: "provider:user:mixed-a",
    label: "Mixed Provider A",
    ownerType: "provider",
    kind: "openai-compatible",
    source: "registered",
    maxSensitivity: "confidential",
    models: [
      { id: "mixed-a1", label: "Mixed A1", reasoningEfforts: ["low", "high"], modes: ["chat"] },
      { id: "mixed-a2", label: "Mixed A2", reasoningEfforts: ["medium"], modes: ["chat"] },
    ],
  }, {
    id: "provider:user:mixed-b",
    label: "Mixed Provider B",
    ownerType: "provider",
    kind: "openai-api",
    source: "registered",
    maxSensitivity: "confidential",
    models: [
      { id: "mixed-b1", label: "Mixed B1", reasoningEfforts: ["medium"], modes: ["chat"] },
      { id: "mixed-b2", label: "Mixed B2", reasoningEfforts: [], modes: ["chat"] },
    ],
  }];
  let selection = {
    providerId: catalog[0].id,
    model: catalog[0].models[0].id,
    reasoningEffort: "low",
  };
  const messageBodies: Record<string, unknown>[] = [];
  const mixedMessages: Array<Record<string, unknown>> = [];
  let timestamp = Date.now();

  await page.route("**/api/bootstrap*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...bootstrap,
        threads: [...bootstrap.threads.filter((item: { id: string }) => item.id !== thread.id), thread],
        messages: [
          ...bootstrap.messages.filter((item: { threadId: string }) => item.threadId !== thread.id),
          ...mixedMessages,
        ],
        modelCatalog: catalog,
        defaultModelSelection: { ...selection, source: "settings" },
        settings: {
          ...bootstrap.settings,
          modelSelection: selection,
          ui: { ...bootstrap.settings?.ui, lastActiveProjectId: project.id },
        },
      }),
    });
  });
  await page.route("**/api/settings", async (route) => {
    const next = (route.request().postDataJSON() as { modelSelection?: typeof selection } | null)?.modelSelection;
    if (next) selection = next;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        settings: {
          ...bootstrap.settings,
          modelSelection: selection,
          ui: { ...bootstrap.settings?.ui, lastActiveProjectId: project.id },
        },
      }),
    });
  });
  await page.route("**/api/threads/*/messages", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    messageBodies.push(body);
    const requestNumber = messageBodies.length;
    const provider = String(body.preferredProvider);
    const model = String(body.preferredModel);
    const reasoningEffort = String(body.reasoningEffort);
    timestamp += 1_000;
    const createdAt = new Date(timestamp).toISOString();
    mixedMessages.push(
      {
        id: `mixed-user-${requestNumber}`,
        threadId: thread.id,
        role: "user",
        content: body.content,
        status: "completed",
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: `mixed-assistant-${requestNumber}`,
        threadId: thread.id,
        role: "assistant",
        content: `응답 ${requestNumber}: ${model}`,
        status: "completed",
        provider,
        model,
        metadata: { reasoningEffort, actualProvider: provider, actualModel: model },
        createdAt,
        updatedAt: createdAt,
      },
    );
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        mode: "chat",
        provider,
        model,
        executionSnapshot: {
          requestedProviderId: provider,
          resolvedProviderId: provider,
          requestedModel: model,
          resolvedModel: model,
          requestedReasoning: reasoningEffort,
          resolvedReasoning: reasoningEffort,
        },
      }),
    });
  });

  await page.goto("/");
  await expect(page.locator(".model-pill")).toContainText("Mixed A1 · 낮음");

  async function selectAndSend(input: {
    provider: string;
    model: string;
    effort: "자동" | "낮음" | "보통" | "높음";
    pill: string;
    content: string;
  }) {
    const currentLabel = await page.locator(".model-pill").innerText();
    if (!currentLabel.includes(input.pill)) {
      await page.locator(".model-pill").click();
      const menu = page.getByRole("dialog", { name: "모델 설정" });
      await menu.getByRole("option", { name: new RegExp(input.provider) }).click();
      await menu.getByRole("option", { name: new RegExp(input.model) }).click();
      await menu.getByRole("radio", { name: input.effort, exact: true }).click();
      await menu.getByRole("button", { name: "적용" }).click();
      await expect(page.locator(".model-pill")).toContainText(input.pill);
    }

    await page.getByPlaceholder("Ari에게 메시지 보내기").fill(input.content);
    await page.getByRole("button", { name: "메시지 보내기" }).click();
    const expectedIndex = messageBodies.length;
    await expect(page.locator(".message.assistant").last()).toContainText(`응답 ${expectedIndex}:`);
    await expect(page.locator(".message.assistant").last().locator(".message-meta"))
      .toContainText(`${selection.providerId} / ${selection.model}`);
    await expect(page.locator(".message.assistant").last().locator(".message-meta"))
      .toContainText(`추론 ${input.effort}`);
  }

  await selectAndSend({ provider: "Mixed Provider A", model: "Mixed A1", effort: "낮음", pill: "Mixed A1 · 낮음", content: "A1 low 요청" });
  await selectAndSend({ provider: "Mixed Provider A", model: "Mixed A2", effort: "자동", pill: "Mixed A2 · 자동", content: "A2 auto 요청" });
  await selectAndSend({ provider: "Mixed Provider B", model: "Mixed B1", effort: "보통", pill: "Mixed B1 · 보통", content: "B1 medium 요청" });
  await selectAndSend({ provider: "Mixed Provider A", model: "Mixed A1", effort: "높음", pill: "Mixed A1 · 높음", content: "A1 high 요청" });

  expect(messageBodies.map((body) => ({
    content: body.content,
    preferredProvider: body.preferredProvider,
    preferredModel: body.preferredModel,
    reasoningEffort: body.reasoningEffort,
  }))).toEqual([
    { content: "A1 low 요청", preferredProvider: "provider:user:mixed-a", preferredModel: "mixed-a1", reasoningEffort: "low" },
    { content: "A2 auto 요청", preferredProvider: "provider:user:mixed-a", preferredModel: "mixed-a2", reasoningEffort: "auto" },
    { content: "B1 medium 요청", preferredProvider: "provider:user:mixed-b", preferredModel: "mixed-b1", reasoningEffort: "medium" },
    { content: "A1 high 요청", preferredProvider: "provider:user:mixed-a", preferredModel: "mixed-a1", reasoningEffort: "high" },
  ]);

  await page.reload();
  await expect(page.locator(".model-pill")).toContainText("Mixed A1 · 높음");
  await expect(page.locator(".message.assistant")).toHaveCount(4);
  await expect(page.locator(".message.assistant").nth(1).locator(".message-meta")).toContainText("mixed-a2");
  await expect(page.locator(".message.assistant").nth(2).locator(".message-meta")).toContainText("mixed-b1");
});

test("message API rejects a browser supplied project-sensitivity override", async ({ request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "The strict message boundary is verified once.");
  const bootstrapResponse = await request.get("/api/bootstrap");
  expect(bootstrapResponse.ok()).toBeTruthy();
  const bootstrap = await bootstrapResponse.json();
  const project = bootstrap.projects[0];
  const threadResponse = await request.post("/api/threads", {
    data: { projectId: project.id, mode: "chat", title: "Sensitivity boundary E2E" },
  });
  expect(threadResponse.status()).toBe(201);
  const { thread } = await threadResponse.json();

  const response = await request.post(`/api/threads/${encodeURIComponent(thread.id)}/messages`, {
    data: { content: "브라우저가 민감도를 낮추려는 요청", sensitivity: "public" },
  });
  expect(response.status()).toBe(400);
  const afterResponse = await request.get("/api/bootstrap");
  const after = await afterResponse.json();
  expect(after.messages.filter((message: { threadId: string }) => message.threadId === thread.id)).toEqual([]);
});

test("stale or empty model catalog blocks dispatch and points to Provider settings", async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Empty catalog behavior is verified once on desktop.");
  const bootstrapResponse = await request.get("/api/bootstrap");
  expect(bootstrapResponse.ok()).toBeTruthy();
  const bootstrap = await bootstrapResponse.json();
  let messageRequests = 0;

  await page.route("**/api/bootstrap*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...bootstrap,
        modelCatalog: [],
        defaultModelSelection: undefined,
        settings: {
          ...bootstrap.settings,
          modelSelection: {
            providerId: "provider:user:removed",
            model: "removed-model",
            reasoningEffort: "high",
          },
        },
      }),
    });
  });
  await page.route("**/api/threads/*/messages", async (route) => {
    messageRequests += 1;
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "dispatch must not run" }) });
  });

  await page.goto("/");
  await expect(page.locator(".model-pill")).toContainText("모델 선택 필요");
  await expect(page.locator(".composer-note")).toHaveText("설정에서 사용 가능한 모델 공급자를 등록해야 대화를 시작할 수 있습니다.");
  await page.locator(".model-pill").click();
  const modelMenu = page.getByRole("dialog", { name: "모델 설정" });
  const emptyCatalog = modelMenu.getByRole("status");
  await expect(emptyCatalog).toContainText("사용할 모델이 없습니다");
  await expect(emptyCatalog).toContainText("설정에서 공급자를 연결하고 모델을 활성화하세요.");
  await expect(emptyCatalog.getByRole("button", { name: "공급자 설정 열기" })).toBeVisible();
  await expect(modelMenu.getByText("removed-model", { exact: true })).toHaveCount(0);

  await page.locator(".model-pill").click();
  const composer = page.getByPlaceholder("Ari에게 메시지 보내기");
  await composer.fill("이 요청은 모델 없이 전송되면 안 됩니다.");
  await expect(page.getByRole("button", { name: "모델을 선택한 뒤 메시지 보내기" })).toBeDisabled();
  await composer.press("Enter");
  await expect(page.locator(".error-banner")).toContainText("사용 가능한 모델을 선택하세요.");
  await expect(page.getByRole("dialog", { name: "모델 설정" })).toBeVisible();
  expect(messageRequests).toBe(0);
});
