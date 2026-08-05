import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

function desktopOnly(projectName: string) {
  test.skip(projectName !== "desktop-chromium", "Registry mutations run once against the isolated E2E store.");
}

test("Registry API creates, updates and disables separate records without exposing secrets", async ({ page, request }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const marker = Date.now();

  const rejectedCrossOrigin = await request.post("/api/registry/providers", {
    headers: { origin: "https://malicious.example" },
    data: {
      displayName: "Cross-origin provider",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9999/v1",
    },
  });
  expect(rejectedCrossOrigin.status()).toBe(409);

  const rejectedSecret = await request.post("/api/registry/providers", {
    data: {
      displayName: "Unsafe provider",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9999",
      apiKey: "test-secret-canary",
    },
  });
  expect(rejectedSecret.status()).toBe(400);

  const rejectedDiscoveryCredential = await request.post("/api/registry/connections/discover", {
    data: {
      surface: "api",
      kind: "openai-compatible",
      providerId: "provider:user:not-present",
      baseUrl: "http://127.0.0.1:9999/v1",
      credential: "general-discovery-secret-canary",
    },
  });
  expect(rejectedDiscoveryCredential.status()).toBe(400);
  expect(await rejectedDiscoveryCredential.text()).not.toContain("general-discovery-secret-canary");

  const providerResponse = await request.post("/api/registry/providers", {
    data: {
      displayName: `E2E provider ${marker}`,
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9999/v1",
      enabled: false,
      networkPolicy: "local-only",
      discovery: "configured",
    },
  });
  expect(providerResponse.status()).toBe(201);
  let registry = (await providerResponse.json()).registry;
  const provider = registry.providerConnections.find((item: { displayName: string }) => item.displayName === `E2E provider ${marker}`);
  expect(provider).toBeTruthy();

  const credentialResponse = await request.put(`/api/registry/providers/${encodeURIComponent(provider.id)}/credential`, {
    data: { credential: "test-only-credential-canary" },
  });
  expect(credentialResponse.ok()).toBeTruthy();
  expect(await credentialResponse.text()).not.toContain("test-only-credential-canary");

  const modelResponse = await request.post("/api/registry/models", {
    data: {
      displayName: `E2E model ${marker}`,
      ownerType: "provider",
      ownerId: provider.id,
      modelId: `e2e-model-${marker}`,
      enabled: false,
      capabilities: ["chat", "json"],
      reasoningEfforts: ["low", "medium"],
    },
  });
  expect(modelResponse.status()).toBe(201);
  registry = (await modelResponse.json()).registry;
  const model = registry.modelProfiles.find((item: { modelId: string }) => item.modelId === `e2e-model-${marker}`);

  const runtimeResponse = await request.post("/api/registry/runtimes", {
    data: {
      displayName: `E2E runtime ${marker}`,
      kind: "codex-cli",
      enabled: false,
      supportedRoles: ["custom"],
      capabilities: ["chat"],
      workspaceMode: "none",
      inputProtocol: "argv",
      outputProtocol: "text",
    },
  });
  expect(runtimeResponse.status()).toBe(201);
  registry = (await runtimeResponse.json()).registry;
  const runtime = registry.runtimeProfiles.find((item: { displayName: string }) => item.displayName === `E2E runtime ${marker}`);

  const agentResponse = await request.post("/api/registry/agents", {
    data: {
      displayName: `E2E agent ${marker}`,
      roles: ["custom"],
      enabled: false,
      allowedRuntimeIds: [runtime.id],
      allowedModelIds: [model.id],
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
      defaultReasoning: "medium",
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    },
  });
  expect(agentResponse.status()).toBe(201);
  registry = (await agentResponse.json()).registry;
  const agent = registry.agentDefinitions.find((item: { displayName: string }) => item.displayName === `E2E agent ${marker}`);

  for (const [collection, id] of [["providers", provider.id], ["models", model.id], ["runtimes", runtime.id], ["agents", agent.id]]) {
    const updated = await request.patch(`/api/registry/${collection}/${encodeURIComponent(id)}`, { data: { enabled: true } });
    expect(updated.ok()).toBeTruthy();
  }

  const publicResponse = await request.get("/api/registry");
  expect(publicResponse.ok()).toBeTruthy();
  const publicText = await publicResponse.text();
  expect(publicText).not.toContain("test-secret-canary");
  expect(publicText).not.toContain("test-only-credential-canary");
  expect(publicText).not.toMatch(/"(?:secretRef|apiKey|accessToken|password)"/i);

  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "공급자 및 Agent", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "설정 섹션" })).toContainText("공급자 및 Agent");
  await expect(page.getByText(`E2E provider ${marker}`, { exact: true })).toBeVisible();
  await expect(page.getByText(`E2E runtime ${marker}`, { exact: true })).toBeVisible();
  const providerRow = page.locator(".registry-item").filter({ hasText: `E2E provider ${marker}` });
  await expect(providerRow).toHaveCount(1);
  await expect(providerRow.getByText("확인 필요", { exact: true })).toBeVisible();
  await providerRow.click();
  await expect(page.getByText("OpenAI 호환 서버", { exact: true })).toBeVisible();
  await expect(page.getByText("모델 ID", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "인증정보 저장 후 연결 확인" })).toBeVisible();
  await page.getByRole("button", { name: "편집기 닫기" }).click();
  await page.getByRole("tab", { name: "Agent 구성" }).click();
  await expect(page.getByText(`E2E agent ${marker}`, { exact: true })).toBeVisible();

  const credentialRemoved = await request.delete(`/api/registry/providers/${encodeURIComponent(provider.id)}/credential`);
  expect(credentialRemoved.ok()).toBeTruthy();

  const removed = await request.delete(`/api/registry/agents/${encodeURIComponent(agent.id)}`);
  expect(removed.ok()).toBeTruthy();
  const removedRegistry = (await removed.json()).registry;
  expect(removedRegistry.agentDefinitions.find((item: { id: string }) => item.id === agent.id)?.enabled).toBe(false);
});

test("unsupported reasoning is rejected before dispatch selection is saved", async ({ request }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const response = await request.patch("/api/settings", {
    data: { modelSelection: { providerId: "demo", model: "demo-simulator", reasoningEffort: "ultra" } },
  });
  expect([400, 409]).toContain(response.status());
});

test("embedded Registry mutations refresh the main composer catalog immediately", async ({ page, request }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const [bootstrapResponse, settingsResponse] = await Promise.all([
    request.get("/api/bootstrap"),
    request.get("/api/settings"),
  ]);
  expect(bootstrapResponse.ok()).toBeTruthy();
  expect(settingsResponse.ok()).toBeTruthy();
  const bootstrap = await bootstrapResponse.json();
  const settingsPayload = await settingsResponse.json();
  const now = new Date().toISOString();
  const providerId = "provider:user:e2e-registry-refresh";
  const providerLabel = "Registry Refresh E2E AI";
  const modelId = "registry-refresh-e2e-model";
  const provider = {
    schemaVersion: 1,
    id: providerId,
    revision: 1,
    displayName: providerLabel,
    enabled: true,
    managedBy: "user",
    createdAt: now,
    updatedAt: now,
    kind: "openai-compatible",
    secretConfigured: true,
    networkPolicy: "local-only",
    discovery: "endpoint",
    health: "ready",
    credentialKind: "windows-dpapi",
    originConfigured: true,
    origin: "http://127.0.0.1:9999",
    editableBaseUrl: "http://127.0.0.1:9999/v1",
  };
  const model = {
    schemaVersion: 1,
    id: "model:user:e2e-registry-refresh",
    revision: 1,
    displayName: "Registry Refresh E2E Model",
    enabled: true,
    managedBy: "user",
    createdAt: now,
    updatedAt: now,
    providerConnectionId: providerId,
    modelId,
    capabilities: ["chat"],
    reasoningEfforts: ["medium"],
    contextWindowSource: "unknown",
    availability: "verified",
    usageSource: "unavailable",
  };
  const catalog = [{
    id: providerId,
    label: providerLabel,
    ownerType: "provider",
    kind: "openai-compatible",
    source: "registered",
    maxSensitivity: "confidential",
    models: [{ id: modelId, label: model.displayName, reasoningEfforts: ["medium"], modes: ["chat"] }],
  }];
  const registryWithProvider = {
    ...settingsPayload.registry,
    providerConnections: [...settingsPayload.registry.providerConnections, provider],
    modelProfiles: [...settingsPayload.registry.modelProfiles, model],
  };
  const registryWithoutProvider = {
    ...registryWithProvider,
    providerConnections: registryWithProvider.providerConnections.filter((item: { id: string }) => item.id !== providerId),
    modelProfiles: registryWithProvider.modelProfiles.filter((item: { providerConnectionId?: string }) => item.providerConnectionId !== providerId),
  };
  let removed = false;
  let bootstrapRequests = 0;

  await page.route("**/api/bootstrap*", async (route) => {
    bootstrapRequests += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...bootstrap,
        modelCatalog: removed ? [] : catalog,
        defaultModelSelection: removed ? undefined : {
          providerId,
          model: modelId,
          reasoningEffort: "medium",
          source: "settings",
        },
        settings: {
          ...bootstrap.settings,
          modelSelection: { providerId, model: modelId, reasoningEffort: "medium" },
        },
      }),
    });
  });
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...settingsPayload,
        modelCatalog: catalog,
        registry: registryWithProvider,
      }),
    });
  });
  await page.route("**/api/registry/providers/**", async (route) => {
    if (route.request().method() !== "DELETE") {
      await route.continue();
      return;
    }
    removed = true;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ registry: registryWithoutProvider }),
    });
  });

  await page.goto("/");
  await expect(page.locator(".model-pill")).toContainText(model.displayName);
  expect(bootstrapRequests).toBe(1);
  await page.getByRole("button", { name: "Ari 설정 열기" }).click();
  const dialog = page.getByRole("dialog", { name: "Ari 설정" });
  await expect(dialog.getByText(providerLabel, { exact: true })).toBeVisible();
  await dialog.locator(".registry-item").filter({ hasText: providerLabel }).click();
  page.once("dialog", (confirmation) => confirmation.accept());
  await dialog.getByRole("button", { name: "제거", exact: true }).click();

  await expect.poll(() => bootstrapRequests).toBeGreaterThan(1);
  // onRegistry -> SettingsApp updateRegistry -> AriApp onSaved must refresh even
  // before the Settings modal is closed.
  await expect(page.locator(".model-pill")).toContainText("모델 선택 필요");
  await page.getByRole("button", { name: "설정 닫기" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".composer-note")).toHaveText("설정에서 사용 가능한 모델 공급자를 등록해야 대화를 시작할 수 있습니다.");
});

test("Provider and Agent settings stay viewport-safe and have no serious accessibility violations", async ({ page }) => {
  await page.goto("/settings");
  const registry = page.locator(".registry-settings");
  await expect(registry).toBeVisible();
  const readiness = page.locator(".ac05-readiness");
  await expect(readiness.getByRole("heading", { name: "실제 Agent 업무 준비" })).toBeVisible();
  await expect(readiness.locator(".ac05-readiness-check")).toHaveCount(3);
  const settingsNavigation = page.getByRole("navigation", { name: "설정 섹션" });
  await expect(settingsNavigation).toBeVisible();
  await expect(settingsNavigation.getByRole("button")).toHaveCount(8);
  await expect(settingsNavigation).toContainText("알림");

  // The category header is the sole large title for this surface. Registry controls must not
  // repeat it with another h1/h2 and consume the first portion of the working viewport.
  const contentHeadings = page.locator(".settings-content h1:visible, .settings-content h2:visible");
  await expect(contentHeadings).toHaveCount(1);
  await expect(contentHeadings.first()).toHaveText("공급자 및 Agent");
  await expect(page.locator(".settings-content-scroll h1:visible, .settings-content-scroll h2:visible")).toHaveCount(0);

  const layout = await page.evaluate(() => {
    function rect(selector: string) {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) throw new Error(`Missing layout element: ${selector}`);
      const box = element.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, width: box.width, height: box.height };
    }
    const footer = document.querySelector<HTMLElement>(".settings-form-actions");
    const footerHasContent = Boolean(footer?.querySelector("button, .settings-feedback > span, .settings-feedback > small"));
    const footerBox = footer?.getBoundingClientRect();
    return {
      content: rect(".settings-content"),
      scroll: rect(".settings-content-scroll"),
      section: rect(".settings-registry-section"),
      panel: rect(".registry-master-detail"),
      footerHasContent,
      footerHeight: footerBox?.height ?? 0,
      footerVisible: Boolean(footerBox && footerBox.width > 0 && footerBox.height > 0),
    };
  });
  expect(layout.section.bottom).toBeLessThanOrEqual(layout.scroll.bottom + 1);
  expect(layout.scroll.bottom - layout.panel.bottom).toBeLessThanOrEqual(40);
  expect(layout.panel.height).toBeGreaterThanOrEqual(layout.scroll.height * 0.58);
  if (!layout.footerHasContent) {
    expect(layout.footerVisible ? layout.footerHeight : 0).toBeLessThanOrEqual(2);
    expect(layout.content.bottom - layout.scroll.bottom).toBeLessThanOrEqual(2);
  }

  const overflow = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.body.scrollWidth }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.width);
  const result = await new AxeBuilder({ page }).analyze();
  const blocking = result.violations
    .filter((violation) => violation.impact === "critical" || violation.impact === "serious")
    .map((violation) => ({ id: violation.id, impact: violation.impact, nodes: violation.nodes.map((node) => node.target) }));
  expect(blocking).toEqual([]);
});

test("AC-05 readiness checks open the exact Coder and Forge editors", async ({ page }, testInfo) => {
  desktopOnly(testInfo.project.name);
  await page.goto("/settings");
  const readiness = page.locator(".ac05-readiness");

  await readiness.locator("button").filter({ hasText: "Coder 실행 정책" }).click();
  await expect(page.getByRole("tab", { name: /Agent 구성/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Agent 이름")).toHaveValue("Coder Agent");
  await expect(page.getByLabel("Workspace 권한")).toHaveValue("git-worktree");

  await readiness.locator("button").filter({ hasText: "Forge 연결" }).click();
  await expect(page.getByRole("tab", { name: /Git 저장소/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: "GitHub 연결" })).toBeVisible();
  await expect(page.getByLabel("Forge Base URL")).toHaveValue("https://github.com");
});

test("Codex registration exposes package, account and catalog stages before model selection", async ({ page, request }) => {
  const registryResponse = await request.get("/api/registry");
  expect(registryResponse.ok()).toBeTruthy();
  const { registry } = await registryResponse.json();
  let commitBody: Record<string, unknown> | undefined;
  await page.route("**/api/registry/connections/discover", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    expect(body).toMatchObject({ surface: "cli", kind: "codex-cli" });
    expect(body).not.toHaveProperty("credential");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "ready",
        detail: "2개 Codex 모델과 추론 강도를 조회했습니다.",
        version: "codex-cli 1.2.3-test",
        modelDiscovery: "provider",
        setup: {
          runtime: { status: "ready", detail: "서버 PC에서 Codex CLI 패키지를 확인했습니다." },
          authentication: { status: "ready", detail: "Codex CLI 계정 로그인을 확인했습니다." },
          catalog: { status: "ready", detail: "Codex model catalog를 확인했습니다." },
        },
        models: [
          { modelId: "gpt-test-sol", displayName: "GPT Test Sol", reasoningEfforts: ["low", "medium", "high"], reasoningSource: "provider", capabilities: ["chat", "json", "tools"] },
          { modelId: "gpt-test-luna", displayName: "GPT Test Luna", reasoningEfforts: ["low"], reasoningSource: "provider", capabilities: ["chat", "json", "tools"] },
        ],
      }),
    });
  });
  await page.route("**/api/registry/connections/runtimes/commit", async (route) => {
    commitBody = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ registry }),
    });
  });
  await page.goto("/settings");
  await expect(page.getByText("서버에서 감지됨", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "모델 공급자 추가" }).click();
  await page.locator(".provider-kind-grid").getByRole("button", { name: /Codex CLI/ }).click();
  await expect(page.getByRole("radio", { name: /^내부/ })).toBeChecked();
  await expect(page.getByText("외부 전송 허용 범위가 확대됩니다.", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Ari 서버 PC의 CLI 준비" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "연결 확인과 모델" })).toBeVisible();
  const setup = page.locator(".setup-check-list");
  await expect(setup.getByText("CLI 패키지", { exact: true })).toBeVisible();
  await expect(setup.getByText("계정 인증", { exact: true })).toBeVisible();
  await expect(setup.getByText("모델 catalog", { exact: true })).toBeVisible();
  await expect(page.getByText("npm install --global @openai/codex", { exact: true })).toBeVisible();
  await expect(page.getByText("codex login", { exact: true })).toBeVisible();
  await expect(page.getByText("사용할 모델", { exact: true })).toHaveCount(0);
  const cancel = page.getByRole("button", { name: "취소" });
  const actions = page.locator(".editor-actions");
  const [cancelBox, actionsBox] = await Promise.all([cancel.boundingBox(), actions.boundingBox()]);
  expect(cancelBox).not.toBeNull();
  expect(actionsBox).not.toBeNull();
  expect(cancelBox!.height).toBeGreaterThanOrEqual(36);
  expect(cancelBox!.height).toBeLessThanOrEqual(48);
  expect(actionsBox!.x).toBeGreaterThanOrEqual(0);
  expect(actionsBox!.x + actionsBox!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.getByRole("button", { name: "설치·로그인 상태 확인" }).click();
  await expect(setup.getByText("확인됨", { exact: true })).toHaveCount(3);
  await expect(page.getByRole("heading", { name: "사용할 모델" })).toBeVisible();
  await expect(page.getByText("GPT Test Sol", { exact: true })).toBeVisible();
  await expect(page.getByText("추론 강도 · 낮음 / 보통 / 높음", { exact: true })).toBeVisible();
  const modelSearch = page.getByRole("search").filter({ has: page.getByPlaceholder("모델 이름 또는 ID 검색") });
  const [modelSearchIconBox, modelSearchInputBox] = await Promise.all([
    modelSearch.locator("svg").boundingBox(),
    modelSearch.getByRole("textbox", { name: "모델 검색" }).boundingBox(),
  ]);
  expect(modelSearchIconBox).not.toBeNull();
  expect(modelSearchInputBox).not.toBeNull();
  expect(Math.abs((modelSearchIconBox!.y + modelSearchIconBox!.height / 2) - (modelSearchInputBox!.y + modelSearchInputBox!.height / 2))).toBeLessThanOrEqual(2);
  await page.getByRole("button", { name: "공급자 등록" }).click();
  await expect.poll(() => commitBody).toBeDefined();
  expect(commitBody).toMatchObject({
    kind: "codex-cli",
    selectedModelIds: ["gpt-test-sol"],
    enabled: true,
    maxSensitivity: "internal",
  });
});

test("GitHub Forge registration separates authentication probe from approved remote writes", async ({ page, request }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const registryResponse = await request.get("/api/registry");
  expect(registryResponse.ok()).toBeTruthy();
  const { registry } = await registryResponse.json();
  let commitBody: Record<string, unknown> | undefined;
  let probeCount = 0;

  await page.route("**/api/registry/forge/prepare", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    probeCount += 1;
    expect(body).toMatchObject({
      displayName: "GitHub E2E",
      kind: "github",
      baseUrl: "https://github.com",
    });
    expect(body).toHaveProperty("credential");
    if (probeCount === 1) {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({
          status: "unauthorized",
          detail: "인증정보가 거부되었습니다.",
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "ready",
        detail: "연결과 인증을 확인했습니다.",
        authenticatedAccountId: "e2e-account",
        setupToken: "22222222-2222-4222-8222-222222222222",
      }),
    });
  });
  await page.route("**/api/registry/forge/commit", async (route) => {
    commitBody = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        registry,
        probe: {
          status: "ready",
          detail: "연결과 인증을 확인했습니다.",
        },
      }),
    });
  });

  await page.goto("/settings");
  await page.getByRole("tab", { name: "Git 저장소" }).click();
  await expect(page.getByRole("complementary", { name: "Forge 연결 목록" })).toBeVisible();
  await page.getByRole("button", { name: "GitHub 또는 GitLab 추가" }).click();
  await page.locator(".provider-kind-grid").getByRole("button", { name: /GitHub/ }).click();

  await expect(page.getByText("Fine-grained Personal Access Token", { exact: true })).toBeVisible();
  await expect(page.getByText("side effect 0", { exact: true })).toBeVisible();
  await page.getByLabel("표시 이름").fill("GitHub E2E");
  const token = page.getByLabel(/Access Token/);
  await token.fill("test-only-rejected-forge-token");
  await page.getByRole("button", { name: "인증정보 저장 후 연결 확인" }).click();
  await expect(page.getByText("인증이 거부됨", { exact: true })).toBeVisible();

  await token.fill("test-only-ready-forge-token");
  await page.getByRole("button", { name: "인증정보 저장 후 연결 확인" }).click();
  await expect(page.getByText("인증 확인됨", { exact: true })).toBeVisible();
  await expect(token).toHaveValue("");
  await expect(page.getByText(/계정 ID e2e-account/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Forge 등록" })).toBeEnabled();
  await page.getByRole("button", { name: "Forge 등록" }).click();
  await expect.poll(() => commitBody).toBeDefined();
  expect(commitBody).toEqual({
    setupToken: "22222222-2222-4222-8222-222222222222",
    enabled: true,
  });
  expect(JSON.stringify(commitBody)).not.toContain("test-only-ready-forge-token");
});

test("Forge settings remain viewport-safe and accessible", async ({ page }) => {
  await page.goto("/settings");
  await page.getByRole("tab", { name: "Git 저장소" }).click();
  const master = page.getByRole("complementary", { name: "Forge 연결 목록" });
  await expect(master).toBeVisible();
  await page.getByRole("button", { name: "GitHub 또는 GitLab 추가" }).click();

  const singlePane = page.viewportSize()!.width <= 1180;
  if (singlePane) {
    await expect(master).toBeHidden();
    await expect(page.getByRole("button", { name: "목록으로 돌아가기" })).toBeVisible();
  }
  await page.locator(".provider-kind-grid").getByRole("button", { name: /GitHub/ }).click();
  await expect(page.getByRole("button", { name: "취소" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Forge 등록" })).toBeVisible();

  const layout = await page.evaluate(() => {
    const actions = document.querySelector<HTMLElement>(".editor-actions")?.getBoundingClientRect();
    const detail = document.querySelector<HTMLElement>(".registry-detail")?.getBoundingClientRect();
    if (!actions || !detail) throw new Error("Forge editor layout is incomplete.");
    return {
      actionsBottom: actions.bottom,
      detailBottom: detail.bottom,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
    };
  });
  expect(layout.actionsBottom).toBeLessThanOrEqual(layout.detailBottom + 1);
  expect(layout.actionsBottom).toBeLessThanOrEqual(layout.viewportHeight);
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.viewportWidth);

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

test("completed Work requires an exact Forge payload review before creating a Draft PR", async ({ page, request }) => {
  const bootstrapResponse = await request.get("/api/bootstrap");
  expect(bootstrapResponse.ok()).toBeTruthy();
  const bootstrap = await bootstrapResponse.json();
  const now = new Date().toISOString();
  const project = {
    ...(bootstrap.projects[0] ?? {}),
    id: "10000000-0000-4000-8000-000000000001",
    name: "Forge Work project",
    status: "active",
    sensitivity: "internal",
    updatedAt: now,
  };
  const thread = {
    id: "20000000-0000-4000-8000-000000000002",
    projectId: project.id,
    title: "Forge 승인 테스트",
    mode: "work",
    status: "active",
    temporary: false,
    createdAt: now,
    updatedAt: now,
  };
  const run = {
    id: "30000000-0000-4000-8000-000000000003",
    projectId: project.id,
    threadId: thread.id,
    objective: "검증된 결과를 Draft PR로 공유",
    status: "completed",
    tasks: [],
    result: "verified",
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  };
  const registry = {
    ...bootstrap.registry,
    forgeConnections: [{
      schemaVersion: 1,
      id: "forge:user:e2e-work",
      revision: 4,
      displayName: "GitHub E2E Work",
      enabled: true,
      managedBy: "user",
      kind: "github",
      baseUrl: "https://github.com",
      secretConfigured: true,
      credentialKind: "windows-dpapi",
      health: "ready",
      createdAt: now,
      updatedAt: now,
    }],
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
          id: "40000000-0000-4000-8000-000000000004",
          threadId: thread.id,
          role: "user",
          content: "검증된 결과를 Draft PR로 공유해줘",
          status: "completed",
          createdAt: now,
          updatedAt: now,
        }],
        runs: [run],
        registry,
        terminalWorkspaces: [{
          id: "workspace-forge-e2e",
          revision: 7,
          displayName: "Forge E2E workspace",
          projectId: project.id,
          kind: "managed",
          access: "write",
          status: "ready",
          enabled: true,
        }],
        settings: {
          ...bootstrap.settings,
          ui: {
            ...bootstrap.settings?.ui,
            lastActiveProjectId: project.id,
          },
        },
      }),
    });
  });
  const preparedActions: Record<string, unknown>[] = [];
  await page.route(`**/api/runs/${run.id}/forge-actions/prepare`, async (route) => {
    const body = route.request().postDataJSON() as {
      connectionId: string;
      action: Record<string, unknown>;
    };
    preparedActions.push(body.action);
    expect(body.connectionId).toBe("forge:user:e2e-work");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        schemaVersion: 1,
        runId: run.id,
        projectId: project.id,
        connection: {
          id: "forge:user:e2e-work",
          revision: 4,
          kind: "github",
          displayName: "GitHub E2E Work",
          baseUrl: "https://github.com",
        },
        action: body.action,
        payloadHash:
          body.action.kind === "push"
            ? "c".repeat(64)
            : "d".repeat(64),
        riskLevel: "R2",
        executable: true,
      }),
    });
  });
  const executionBodies: Record<string, unknown>[] = [];
  await page.route(`**/api/runs/${run.id}/forge-actions/execute`, async (route) => {
    const executionBody =
      route.request().postDataJSON() as Record<string, unknown>;
    executionBodies.push(executionBody);
    const executionAction =
      executionBody.action as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        schemaVersion: 1,
        action: {
          actionId: executionBody.actionId,
          state: "applied",
          externalObjectId:
            executionAction.kind === "push"
              ? executionAction.branch
              : "77",
        },
      }),
    });
  });

  await page.goto("/");
  const threadHeading = page.getByRole("heading", { name: thread.title });
  await expect(threadHeading).toBeVisible();
  const closeSidebar = page
    .locator(".sidebar")
    .getByRole("button", { name: "사이드바 닫기" });
  if (await closeSidebar.isVisible()) await closeSidebar.click();
  await page.getByRole("button", { name: "Draft PR/MR 준비" }).click();
  const dialog = page.getByRole("dialog", { name: "Draft PR/MR 준비" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/별도의 exact R2 payload 승인/)).toBeVisible();
  await dialog.getByLabel("Repository").fill("trulyrain/Agent");
  await dialog.getByLabel("Source branch").fill("ari/ac05-canary");
  await dialog
    .getByLabel("서버 workspace의 commit을 먼저 push")
    .check();
  await dialog
    .getByLabel("저장소 상대경로")
    .fill("worktrees/task-one");
  await dialog
    .getByLabel("Source commit SHA")
    .fill("b".repeat(40));
  await dialog
    .getByRole("button", { name: "Push payload 확인" })
    .click();
  await expect(dialog.getByText("Exact R2 payload", { exact: true })).toBeVisible();
  await expect(dialog.getByText("c".repeat(64), { exact: true })).toBeVisible();
  expect(preparedActions[0]).toMatchObject({
    kind: "push",
    repositoryExternalId: "trulyrain/Agent",
    branch: "ari/ac05-canary",
    sourceSha: "b".repeat(40),
    protectedBranch: false,
  });

  await dialog
    .getByRole("button", { name: "승인하고 branch push" })
    .click();
  await expect(dialog.getByText(/Branch push가 applied 상태/)).toBeVisible();
  expect(executionBodies[0]).toMatchObject({
    connectionId: "forge:user:e2e-work",
    connectionRevision: 4,
    action: preparedActions[0],
    approvedPayloadHash: "c".repeat(64),
    confirmation: "approve-exact-r2",
    workspaceId: "workspace-forge-e2e",
    workspaceRevision: 7,
    repositoryRelativePath: "worktrees/task-one",
  });
  expect(JSON.stringify(executionBodies[0])).not.toMatch(
    /credential|password|token|[A-Z]:\\/i,
  );

  await dialog
    .getByRole("button", { name: "Draft payload 확인" })
    .click();
  await expect(dialog.getByText("d".repeat(64), { exact: true })).toBeVisible();
  expect(preparedActions[1]).toMatchObject({
    kind: "draft-change-request",
    repositoryExternalId: "trulyrain/Agent",
    sourceBranch: "ari/ac05-canary",
    targetBranch: "main",
    targetProtected: true,
  });

  await dialog.getByRole("button", { name: "승인하고 Draft PR/MR 생성" }).click();
  await expect(dialog.getByText(/Forge action이 applied 상태/)).toBeVisible();
  expect(executionBodies[1]).toMatchObject({
    connectionId: "forge:user:e2e-work",
    connectionRevision: 4,
    action: preparedActions[1],
    approvedPayloadHash: "d".repeat(64),
    confirmation: "approve-exact-r2",
  });
  expect(JSON.stringify(executionBodies[1])).not.toMatch(
    /credential|password|token/i,
  );
  const link = dialog.getByRole("link", { name: "변경 요청 열기" });
  await expect(link).toHaveAttribute(
    "href",
    "https://github.com/trulyrain/Agent/pull/77",
  );

  const layout = await dialog.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
    };
  });
  expect(layout.left).toBeGreaterThanOrEqual(0);
  expect(layout.right).toBeLessThanOrEqual(layout.viewportWidth);
  expect(layout.bottom).toBeLessThanOrEqual(layout.viewportHeight);
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.viewportWidth);
});

test("changing an API provider name after connection verification requires a fresh check", async ({ page, request }) => {
  const registryResponse = await request.get("/api/registry");
  expect(registryResponse.ok()).toBeTruthy();
  const { registry } = await registryResponse.json();
  let commitBody: Record<string, unknown> | undefined;
  await page.route("**/api/registry/connections/providers/prepare", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    expect(body).toMatchObject({
      displayName: "Initial API provider",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9998/v1",
    });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "ready",
        detail: "1개 모델을 조회했습니다.",
        setupToken: "11111111-1111-4111-8111-111111111111",
        modelDiscovery: "provider",
        setup: {
          runtime: { status: "not-applicable", detail: "별도 CLI 패키지가 필요하지 않습니다." },
          authentication: { status: "ready", detail: "공급자 인증 상태를 확인했습니다." },
          catalog: { status: "ready", detail: "모델 catalog를 확인했습니다." },
        },
        models: [{
          modelId: "api-test-model",
          displayName: "API Test Model",
          reasoningEfforts: ["medium"],
          reasoningSource: "provider-default",
          capabilities: ["chat"],
        }],
        excludedModels: [{
          modelId: "b200/bge-m3",
          category: "embedding",
          detail: "Embedding·검색 모델은 Chat 응답 모델로 사용할 수 없습니다.",
        }],
      }),
    });
  });
  await page.route("**/api/registry/connections/providers/commit", async (route) => {
    commitBody = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ registry }),
    });
  });

  await page.goto("/settings");
  await page.getByRole("button", { name: "모델 공급자 추가" }).click();
  await page.locator(".provider-kind-grid").getByRole("button", { name: /사내 \/ OpenAI 호환 API/ }).click();
  const displayName = page.getByLabel("표시 이름");
  await displayName.fill("Initial API provider");
  await page.getByLabel("API Base URL").fill("http://127.0.0.1:9998/v1");
  await page.getByRole("button", { name: "인증정보 저장 후 연결 확인" }).click();
  await expect(page.getByRole("heading", { name: "사용할 모델" })).toBeVisible();
  await expect(page.getByText("1개 Chat 후보 · 1개 제외 · 1개 선택", { exact: true })).toBeVisible();
  const excludedModels = page.getByText("Chat에 사용하지 않는 모델 1개", { exact: true });
  await expect(excludedModels).toBeVisible();
  await excludedModels.click();
  await expect(page.getByText("b200/bge-m3", { exact: true })).toBeVisible();
  await expect(page.getByText("Embedding·검색 모델은 Chat 응답 모델로 사용할 수 없습니다.", { exact: true })).toBeVisible();

  await displayName.fill("Renamed after verification");
  await expect(page.getByText("아직 확인하지 않았습니다", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "사용할 모델" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "공급자 등록" })).toBeDisabled();

  await displayName.fill("Initial API provider");
  await page.getByRole("button", { name: "인증정보 저장 후 연결 확인" }).click();
  await page.getByRole("radio", { name: /^기밀/ }).check();
  await expect(page.getByText("프로젝트의 기밀 데이터가 이 API endpoint 또는 CLI 계정의 모델 서비스로 전송될 수 있습니다.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "공급자 등록" }).click();
  await expect.poll(() => commitBody).toBeDefined();
  expect(commitBody).toMatchObject({
    setupToken: "11111111-1111-4111-8111-111111111111",
    selectedModelIds: ["api-test-model"],
    enabled: true,
    maxSensitivity: "confidential",
  });
});

test("responsive provider settings switch between master list and detail without horizontal overflow", async ({ page }) => {
  await page.goto("/settings");
  const master = page.getByRole("complementary", { name: "등록된 공급자 목록" });
  await expect(master).toBeVisible();
  const providerSearch = page.getByRole("search").filter({ has: page.getByPlaceholder("이름 또는 타입 검색") });
  const [searchIconBox, searchInputBox] = await Promise.all([
    providerSearch.locator("svg").boundingBox(),
    providerSearch.getByRole("textbox", { name: "등록된 공급자 검색" }).boundingBox(),
  ]);
  expect(searchIconBox).not.toBeNull();
  expect(searchInputBox).not.toBeNull();
  expect(Math.abs((searchIconBox!.y + searchIconBox!.height / 2) - (searchInputBox!.y + searchInputBox!.height / 2))).toBeLessThanOrEqual(2);
  await page.getByRole("button", { name: "모델 공급자 추가" }).click();

  const singlePane = page.viewportSize()!.width <= 1180;
  if (singlePane) {
    await expect(master).toBeHidden();
    await expect(page.getByRole("button", { name: "목록으로 돌아가기" })).toBeVisible();
  } else {
    await expect(master).toBeVisible();
    await expect(page.getByRole("button", { name: "목록으로 돌아가기" })).toBeHidden();
    const detailBox = await page.locator(".registry-detail").boundingBox();
    expect(detailBox).not.toBeNull();
    expect(detailBox!.width).toBeGreaterThanOrEqual(780);
  }

  const overflow = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.body.scrollWidth }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.width);

  await page.locator(".provider-kind-grid").getByRole("button", { name: /Codex CLI/ }).click();
  const editorActions = page.locator(".editor-actions");
  await expect(editorActions).toBeVisible();
  const [actionsBox, detailBox] = await Promise.all([
    editorActions.boundingBox(),
    page.locator(".registry-detail").boundingBox(),
  ]);
  expect(actionsBox).not.toBeNull();
  expect(detailBox).not.toBeNull();
  expect(actionsBox!.y).toBeGreaterThanOrEqual(detailBox!.y - 1);
  expect(actionsBox!.y + actionsBox!.height).toBeLessThanOrEqual(detailBox!.y + detailBox!.height + 1);
  expect(actionsBox!.y + actionsBox!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  await expect(page.getByRole("button", { name: "취소" })).toBeVisible();
  await expect(page.getByRole("button", { name: "공급자 등록" })).toBeVisible();

  const isolatedEditorScroll = await page.evaluate(async () => {
    const editor = document.querySelector<HTMLElement>(".editor-form");
    const editorHeader = document.querySelector<HTMLElement>(".editor-header");
    const editorActions = document.querySelector<HTMLElement>(".editor-actions");
    const settingsHeader = document.querySelector<HTMLElement>(".settings-content-header");
    const sidebar = document.querySelector<HTMLElement>(".settings-sidebar");
    const settingsScroll = document.querySelector<HTMLElement>(".settings-content-scroll");
    if (!editor || !editorHeader || !editorActions || !settingsHeader || !sidebar || !settingsScroll) {
      throw new Error("Provider editor scroll structure is incomplete.");
    }
    const position = (element: HTMLElement) => {
      const box = element.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom };
    };
    const before = {
      editorHeader: position(editorHeader),
      editorActions: position(editorActions),
      settingsHeader: position(settingsHeader),
      sidebar: position(sidebar),
      settingsScrollTop: settingsScroll.scrollTop,
      windowScrollY: window.scrollY,
    };
    const spacer = document.createElement("div");
    spacer.dataset.e2eScrollSpacer = "true";
    spacer.style.height = "1200px";
    spacer.style.flex = "0 0 1200px";
    spacer.setAttribute("aria-hidden", "true");
    editor.append(spacer);
    editor.scrollTop = editor.scrollHeight;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const after = {
      editorHeader: position(editorHeader),
      editorActions: position(editorActions),
      settingsHeader: position(settingsHeader),
      sidebar: position(sidebar),
      settingsScrollTop: settingsScroll.scrollTop,
      windowScrollY: window.scrollY,
    };
    return {
      overflowY: getComputedStyle(editor).overflowY,
      editorScrollTop: editor.scrollTop,
      before,
      after,
    };
  });
  expect(["auto", "scroll"]).toContain(isolatedEditorScroll.overflowY);
  expect(isolatedEditorScroll.editorScrollTop).toBeGreaterThan(0);
  expect(isolatedEditorScroll.after.settingsScrollTop).toBe(isolatedEditorScroll.before.settingsScrollTop);
  expect(isolatedEditorScroll.after.windowScrollY).toBe(isolatedEditorScroll.before.windowScrollY);
  for (const key of ["editorHeader", "editorActions", "settingsHeader", "sidebar"] as const) {
    expect(Math.abs(isolatedEditorScroll.after[key].top - isolatedEditorScroll.before[key].top)).toBeLessThanOrEqual(1);
    expect(Math.abs(isolatedEditorScroll.after[key].bottom - isolatedEditorScroll.before[key].bottom)).toBeLessThanOrEqual(1);
  }

  if (page.viewportSize()!.width >= 768) {
    const largerTextLayout = await page.evaluate(async () => {
      document.documentElement.dataset.fontScale = "larger";
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const action = document.querySelector<HTMLElement>(".editor-actions")?.getBoundingClientRect();
      const shell = document.querySelector<HTMLElement>(".settings-shell")?.getBoundingClientRect();
      if (!action || !shell) throw new Error("Scaled Settings layout is incomplete.");
      return {
        actionBottom: action.bottom,
        shellBottom: shell.bottom,
        shellRight: shell.right,
        viewportHeight: window.innerHeight,
        viewportWidth: window.innerWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
      };
    });
    expect(largerTextLayout.actionBottom).toBeLessThanOrEqual(largerTextLayout.viewportHeight);
    expect(largerTextLayout.shellBottom).toBeLessThanOrEqual(largerTextLayout.viewportHeight);
    expect(largerTextLayout.shellRight).toBeLessThanOrEqual(largerTextLayout.viewportWidth);
    expect(largerTextLayout.documentScrollWidth).toBeLessThanOrEqual(largerTextLayout.viewportWidth);
  }

  const close = singlePane
    ? page.getByRole("button", { name: "목록으로 돌아가기" })
    : page.getByRole("button", { name: "편집기 닫기" });
  await close.click();
  await expect(master).toBeVisible();
});

test("Settings navigation, content, and save actions scroll independently", async ({ page }) => {
  await page.goto("/settings");
  await page.getByRole("navigation", { name: "설정 섹션" }).getByRole("button", { name: /일반/ }).click();
  await page.getByLabel("시간대").fill("Asia/Tokyo");
  const save = page.getByRole("button", { name: "변경사항 저장" });
  await expect(save).toBeVisible();

  const isolatedSettingsScroll = await page.evaluate(async () => {
    const scroll = document.querySelector<HTMLElement>(".settings-content-scroll");
    const section = scroll?.querySelector<HTMLElement>(
      ".settings-section:not([hidden])",
    );
    const header = document.querySelector<HTMLElement>(".settings-content-header");
    const sidebar = document.querySelector<HTMLElement>(".settings-sidebar");
    const actions = document.querySelector<HTMLElement>(".settings-form-actions");
    const content = document.querySelector<HTMLElement>(".settings-content");
    if (!scroll || !section || !header || !sidebar || !actions || !content) {
      throw new Error("Settings scroll structure is incomplete.");
    }
    const position = (element: HTMLElement) => {
      const box = element.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom };
    };
    const before = {
      header: position(header),
      sidebar: position(sidebar),
      actions: position(actions),
      content: position(content),
      windowScrollY: window.scrollY,
    };
    const spacer = document.createElement("div");
    spacer.dataset.e2eScrollSpacer = "true";
    spacer.style.height = "1200px";
    spacer.setAttribute("aria-hidden", "true");
    section.append(spacer);
    scroll.scrollTop = scroll.scrollHeight;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return {
      overflowY: getComputedStyle(scroll).overflowY,
      scrollTop: scroll.scrollTop,
      before,
      after: {
        header: position(header),
        sidebar: position(sidebar),
        actions: position(actions),
        content: position(content),
        windowScrollY: window.scrollY,
      },
    };
  });
  expect(["auto", "scroll"]).toContain(isolatedSettingsScroll.overflowY);
  expect(isolatedSettingsScroll.scrollTop).toBeGreaterThan(0);
  expect(isolatedSettingsScroll.after.windowScrollY).toBe(isolatedSettingsScroll.before.windowScrollY);
  for (const key of ["header", "sidebar", "actions", "content"] as const) {
    expect(Math.abs(isolatedSettingsScroll.after[key].top - isolatedSettingsScroll.before[key].top)).toBeLessThanOrEqual(1);
    expect(Math.abs(isolatedSettingsScroll.after[key].bottom - isolatedSettingsScroll.before[key].bottom)).toBeLessThanOrEqual(1);
  }
  expect(isolatedSettingsScroll.after.actions.top).toBeGreaterThanOrEqual(isolatedSettingsScroll.after.content.top);
  expect(isolatedSettingsScroll.after.actions.bottom).toBeLessThanOrEqual(isolatedSettingsScroll.after.content.bottom + 1);
});

test("Agent editor separates automatic routing from fixed executable model policy", async ({ page }) => {
  await page.goto("/settings");
  await page.getByRole("tab", { name: "Agent 구성" }).click();
  await page.locator(".registry-item").filter({ has: page.getByText("Coding Agent", { exact: true }) }).click();

  await expect(page.locator(".agent-form").getByRole("textbox").first()).toHaveValue(/Coding Agent/);
  await expect(page.getByText("결정론적 자동 선택", { exact: true })).toBeVisible();
  await expect(page.getByRole("radio", { name: /자동 선택/ })).toBeChecked();
  await page.getByRole("radio", { name: /공급자와 모델 고정/ }).check();
  await expect(page.getByText("서버에서 실제 실행 가능한 모델만 선택", { exact: true })).toBeVisible();
  await expect(page.getByLabel("기본 추론 강도")).toHaveValue("auto");
  await expect(page.getByText(/역할별 instructions, Tool·Skill allowlist/)).toBeVisible();
  await expect(page.getByLabel("승인 정책")).toHaveValue("policy:default:ask");
  await expect(page.getByLabel("Workspace 권한")).toHaveValue("read");
  await expect(
    page.getByLabel("Workspace 권한").locator(
      'option[value="git-worktree"]',
    ),
  ).toHaveText("격리 worktree 산출물");
  await page.getByLabel("Workspace 권한").selectOption("git-worktree");
  await expect(
    page.getByText(/LLM은 읽기 전용이며.*Host가 전용 branch에 commit/),
  ).toBeVisible();
});

test("embedded Settings keeps its information architecture inside a closeable modal", async ({ page }) => {
  await page.goto("/");
  const compact = (page.viewportSize()?.width ?? 1000) <= 850;
  if (compact) {
    const openSidebar = page.getByRole("button", { name: "사이드바 열기" });
    await expect(openSidebar).toBeVisible();
    await openSidebar.click();
    await expect(page.locator(".app-shell")).not.toHaveClass(/sidebar-collapsed/);
  }
  await page.getByRole("button", { name: "Ari 설정 열기" }).click();
  const dialog = page.getByRole("dialog", { name: "Ari 설정" });
  await expect(dialog).toBeVisible();
  const navigation = dialog.getByRole("navigation", { name: "설정 섹션" });
  await expect(navigation.getByRole("button")).toHaveCount(8);
  await navigation.getByRole("button", { name: /일반/ }).click();
  await expect(dialog.getByRole("heading", { name: "화면 및 접근성" })).toBeVisible();
  await page.getByRole("button", { name: "설정 닫기" }).click();
  await expect(dialog).toBeHidden();
});
