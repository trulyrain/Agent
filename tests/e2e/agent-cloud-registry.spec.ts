import { expect, test } from "@playwright/test";

function desktopOnly(projectName: string) {
  test.skip(projectName !== "desktop-chromium", "Registry mutations run once against the isolated E2E store.");
}

test("Registry API creates, updates and disables separate records without exposing secrets", async ({ page, request }, testInfo) => {
  desktopOnly(testInfo.project.name);
  const marker = Date.now();

  const rejectedSecret = await request.post("/api/registry/providers", {
    data: {
      displayName: "Unsafe provider",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9999",
      apiKey: "test-secret-canary",
    },
  });
  expect(rejectedSecret.status()).toBe(400);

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
  expect(publicText).not.toMatch(/"(?:secretRef|apiKey|accessToken|password)"/i);

  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Agent Registry" })).toBeVisible();
  await expect(page.getByText(`E2E provider ${marker}`, { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Models" }).click();
  await expect(page.getByText(`E2E model ${marker}`, { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Runtimes" }).click();
  await expect(page.getByText(`E2E runtime ${marker}`, { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Agents" }).click();
  await expect(page.getByText(`E2E agent ${marker}`, { exact: true })).toBeVisible();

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
