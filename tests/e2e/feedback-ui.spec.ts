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
        },
      }),
    });
  });
  await page.route("**/api/settings", async (route) => {
    const modelSelection = (route.request().postDataJSON() as { modelSelection?: Record<string, unknown> } | null)?.modelSelection;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        settings: {
          ...bootstrap.settings,
          modelSelection: modelSelection ?? bootstrap.settings.modelSelection,
        },
      }),
    });
  });
  await page.route("**/api/threads/*/messages", async (route) => {
    messageBody = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mode: "chat" }) });
  });

  await page.goto("/");
  await expect(page.locator(".model-pill")).toContainText("Registered E2E Model · 보통");
  await page.locator(".model-pill").click();
  const modelMenu = page.getByRole("menu", { name: "모델 설정" });
  await expect(modelMenu.getByRole("button", { name: /Registered E2E AI/ })).toBeVisible();
  await expect(modelMenu.getByRole("button", { name: "Registered E2E Model" })).toBeVisible();
  await expect(modelMenu.getByText("1/2개 현재 선택 가능", { exact: true })).toBeVisible();
  const workOnlyModel = modelMenu.getByRole("button", { name: /Work-only Model/ });
  await expect(workOnlyModel).toBeDisabled();
  await expect(workOnlyModel).toContainText("현재 Chat 모드를 지원하지 않는 모델입니다.");
  await expect(workOnlyModel).toHaveAttribute("title", "현재 Chat 모드를 지원하지 않는 모델입니다.");

  const publicOnlyProvider = modelMenu.getByRole("button", { name: /Public-only Registered AI/ });
  await expect(publicOnlyProvider).toBeVisible();
  await expect(publicOnlyProvider).toContainText("등록됨 · 현재 정책에서 선택 불가");
  await publicOnlyProvider.hover();
  const publicOnlyModel = modelMenu.getByRole("button", { name: /Public-only Model/ });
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

  await modelMenu.getByRole("button", { name: /Registered E2E AI/ }).hover();
  await modelMenu.getByRole("button", { name: "낮음" }).click();
  await expect(page.locator(".model-pill")).toContainText("Registered E2E Model · 낮음");
  await page.getByPlaceholder("Ari에게 메시지 보내기").fill("등록한 모델로 전달할 요청입니다.");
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
    await page.locator(".model-pill").click();
    let menu = page.getByRole("menu", { name: "모델 설정" });
    await menu.getByRole("button", { name: new RegExp(input.provider) }).hover();
    await menu.getByRole("button", { name: new RegExp(input.model) }).click();
    await expect(page.locator(".model-pill")).toContainText(input.model);
    await page.locator(".model-pill").click();
    menu = page.getByRole("menu", { name: "모델 설정" });
    await menu.getByRole("button", { name: input.effort, exact: true }).click();
    await expect(page.locator(".model-pill")).toContainText(input.pill);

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
  const modelMenu = page.getByRole("menu", { name: "모델 설정" });
  const emptyCatalog = modelMenu.getByRole("status");
  await expect(emptyCatalog).toContainText("등록되어 있고 연결 점검을 통과한 모델이 없습니다.");
  await expect(emptyCatalog.getByRole("button", { name: "모델 공급자 설정 열기" })).toBeVisible();
  await expect(modelMenu.getByText("removed-model", { exact: true })).toHaveCount(0);

  await page.locator(".model-pill").click();
  const composer = page.getByPlaceholder("Ari에게 메시지 보내기");
  await composer.fill("이 요청은 모델 없이 전송되면 안 됩니다.");
  await expect(page.getByRole("button", { name: "모델을 선택한 뒤 메시지 보내기" })).toBeDisabled();
  await composer.press("Enter");
  await expect(page.locator(".error-banner")).toContainText("사용 가능한 모델을 선택하세요.");
  await expect(page.getByRole("menu", { name: "모델 설정" })).toBeVisible();
  expect(messageRequests).toBe(0);
});
