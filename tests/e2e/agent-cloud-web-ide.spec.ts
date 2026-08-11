import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("AC06 pane tree supports keyboard split, resize, tab move, merge, close, maximize and restore", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-chromium",
    "The complete keyboard pane workflow runs once on desktop.",
  );
  await page.goto("/");
  await expect(page.locator(".agent-workbench")).toBeVisible();
  await expect(page.getByRole("button", { name: "새 작업" })).toBeEnabled();

  await page.keyboard.press("Alt+4");
  await expect(page.locator(".workbench-tab.active")).toContainText("Terminal");

  await page.keyboard.press("Control+Shift+\\");
  await expect(page.locator(".workbench-pane")).toHaveCount(2);
  await expect(page.locator(".terminal-panel")).toHaveCount(2);

  const separator = page.getByRole("separator", {
    name: "좌우 pane 크기 조절",
  });
  await expect(separator).toHaveAttribute("aria-valuenow", "50");
  await separator.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(separator).toHaveAttribute("aria-valuenow", "45");

  await page.keyboard.press("Alt+3");
  await expect(
    page.locator(".workbench-pane.active .workbench-tab.active"),
  ).toContainText("Files");
  await page.keyboard.press("Alt+Shift+ArrowLeft");
  await expect(page.locator(".workbench-pane")).toHaveCount(2);
  await expect(
    page.locator(".workbench-pane").first().getByRole("tab", { name: "Files" }),
  ).toBeVisible();

  await page.keyboard.press("Alt+Shift+M");
  await expect(page.locator(".workbench-tree")).toHaveClass(/maximized/);
  await page.keyboard.press("Alt+Shift+M");
  await expect(page.locator(".workbench-tree")).not.toHaveClass(/maximized/);

  await page.keyboard.press("Control+Shift+W");
  await expect(
    page.locator(".workbench-pane").first().getByRole("tab", { name: "Files" }),
  ).toHaveCount(0);
  await expect(page.locator(".workbench-pane")).toHaveCount(2);

  const stored = await page.evaluate(() =>
    Object.keys(localStorage).find((key) =>
      key.startsWith("ari:workbench-layout:v1:"),
    ),
  );
  expect(stored).toBeTruthy();
  await page.reload();
  await expect(page.locator(".workbench-pane")).toHaveCount(2);

  await page.getByRole("button", { name: "pane 합치기" }).first().click();
  await expect(page.locator(".workbench-pane")).toHaveCount(1);
  await page.keyboard.press("Control+Shift+\\");
  await expect(page.locator(".workbench-pane")).toHaveCount(2);

  await page.getByRole("button", { name: "새 작업" }).click();
  await expect(page.locator(".workbench-pane")).toHaveCount(2);
});

test("AC06 Agents panel distinguishes available configurations from user registrations", async ({ page }) => {
  await page.goto("/");
  if ((page.viewportSize()?.width ?? 0) <= 850) {
    await page.getByRole("button", { name: "실행 패널 전환" }).click();
  }
  await page.getByRole("button", { name: "IDE 에이전트 화면" }).click();
  const panel = page.getByRole("region", { name: "Agents pane" });
  await expect(panel).toBeVisible();
  await expect(panel.getByText("구성", { exact: true })).toBeVisible();
  await expect(panel.getByText("등록", { exact: true })).toHaveCount(0);
  await expect(panel.getByText("Ari 기본 제공", { exact: true }).first()).toBeVisible();
  const dimensions = await panel.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth);
  const accessibility = await new AxeBuilder({ page })
    .include('[aria-label="Agents pane"]')
    .analyze();
  expect(
    accessibility.violations.filter(
      (item) => item.impact === "critical" || item.impact === "serious",
    ),
  ).toEqual([]);
});

test("AC09 Tool and Browser workbench surface stays accessible without horizontal overflow", async ({ page }) => {
  await page.route("**/api/managed-browser/sessions*", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions: [] }) });
  });
  await page.route("**/api/managed-tools/invocations*", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ invocations: [] }) });
  });
  await page.goto("/");
  if ((page.viewportSize()?.width ?? 0) <= 850) {
    await page.getByRole("button", { name: "실행 패널 전환" }).click();
  }
  await page.getByRole("button", { name: "IDE Managed Browser 화면" }).click();
  const panel = page.locator(".managed-browser-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByText("Tools & Browser", { exact: true })).toBeVisible();
  const dimensions = await page.evaluate(() => ({ viewport: window.innerWidth, body: document.body.scrollWidth }));
  expect(dimensions.body).toBeLessThanOrEqual(dimensions.viewport);
  const result = await new AxeBuilder({ page }).include(".managed-browser-panel").analyze();
  expect(result.violations.filter((item) => item.impact === "critical" || item.impact === "serious")).toEqual([]);
});

test("AC09 Chat Tool evidence opens the exact Host invocation ledger", async ({ page, request }) => {
  const bootstrap = await (await request.get("/api/bootstrap")).json();
  const now = new Date().toISOString();
  const project = {
    ...(bootstrap.projects[0] ?? {}),
    id: "ac09-chat-tool-project",
    name: "AC09 Chat Tool project",
    status: "active",
    sensitivity: "internal",
    updatedAt: now,
  };
  const thread = {
    id: "ac09-chat-tool-thread",
    projectId: project.id,
    title: "Chat Tool evidence",
    mode: "chat",
    status: "active",
    temporary: false,
    createdAt: now,
    updatedAt: now,
  };
  const runId = "chat-tool:message-tool-assistant";
  const messages = [
    { id: "message-tool-user", threadId: thread.id, role: "user", content: "릴리스를 확인해줘", status: "completed", createdAt: now, updatedAt: now },
    { id: "message-tool-assistant", threadId: thread.id, role: "assistant", content: "검증된 릴리스입니다.", status: "completed", provider: "codex", model: "gpt-5.4-mini", metadata: { managedToolRunId: runId, managedToolInvocationCount: 1, managedToolModelRequestCount: 2 }, createdAt: now, updatedAt: now },
  ];
  let requestedRunId = "";
  await page.route("**/api/bootstrap*", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      ...bootstrap,
      projects: [project],
      threads: [thread],
      messages,
      runs: [],
      settings: { ...bootstrap.settings, ui: { ...bootstrap.settings?.ui, lastActiveProjectId: project.id } },
    }) });
  });
  await page.route("**/api/managed-browser/sessions*", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions: [] }) });
  });
  await page.route("**/api/managed-tools/invocations*", async (route) => {
    requestedRunId = new URL(route.request().url()).searchParams.get("runId") ?? "";
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ invocations: [{
      invocationId: "tool-invocation:chat:1",
      version: 3,
      toolId: "builtin:release",
      configurationRevision: 1,
      runtimeRevision: 2,
      capabilityRegistryRevision: 3,
      provenance: { taskId: "chat-tool-task:message-tool-assistant", attemptId: "chat-tool-attempt:message-tool-assistant", packageDigestSha256: "a".repeat(64) },
      operation: "release.lookup",
      risk: "R0",
      approvalRequired: false,
      approved: false,
      state: "completed",
      resultByteCount: 64,
      resultMediaType: "application/json",
      usageSource: "unavailable",
      createdAt: now,
      updatedAt: now,
    }] }) });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Tool 1" }).click();
  const panel = page.locator(".managed-browser-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByText("builtin:release", { exact: true })).toBeVisible();
  await expect.poll(() => requestedRunId).toBe(runId);
  const dimensions = await page.evaluate(() => ({ viewport: window.innerWidth, body: document.body.scrollWidth }));
  expect(dimensions.body).toBeLessThanOrEqual(dimensions.viewport);
});

test("AC06 Inbox approves the exact Run and returns to its conversation without a mouse", async ({
  page,
  request,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-chromium",
    "Inbox mutation is verified once on desktop.",
  );
  const bootstrap = await (await request.get("/api/bootstrap")).json();
  const now = new Date().toISOString();
  const project = {
    ...(bootstrap.projects[0] ?? {}),
    id: "ac06-inbox-project",
    name: "AC06 Inbox project",
    status: "active",
    sensitivity: "internal",
    updatedAt: now,
  };
  const thread = {
    id: "ac06-inbox-thread",
    projectId: project.id,
    title: "승인 대기 대화",
    mode: "work",
    status: "active",
    temporary: false,
    createdAt: now,
    updatedAt: now,
  };
  let runStatus = "awaiting_approval";
  let approvedRunId = "";
  const run = () => ({
    id: "ac06-inbox-run",
    threadId: thread.id,
    objective: "해양 디지털트윈 조사 계획",
    status: runStatus,
    plan: {
      summary: "공식 출처 조사 후 검증",
      tasks: [
        {
          id: "research",
          title: "공식 출처 조사",
          role: "research",
          status: "pending",
          dependsOn: [],
        },
      ],
    },
    createdAt: now,
    updatedAt: now,
  });
  await page.route("**/api/bootstrap*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...bootstrap,
        projects: [project],
        threads: [thread],
        messages: [],
        runs: [run()],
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
  await page.route("**/api/runs/ac06-inbox-run/approve", async (route) => {
    approvedRunId = "ac06-inbox-run";
    runStatus = "queued";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ run: run() }),
    });
  });

  await page.goto("/");
  const inboxNavigation = page.getByRole("button", { name: "IDE 받은 요청 화면" });
  await inboxNavigation.focus();
  await page.keyboard.press("Enter");
  const inboxPane = page.getByRole("region", { name: "Inbox pane" });
  await expect(inboxPane).toBeVisible();
  await expect(inboxPane.getByText("해양 디지털트윈 조사 계획")).toBeVisible();
  const approve = page.getByRole("button", { name: "승인하고 실행" });
  await approve.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => approvedRunId).toBe("ac06-inbox-run");
  await expect(page.getByText("실행 상태", { exact: true })).toBeVisible();
  await expect(page.getByText("해양 디지털트윈 조사 계획")).toBeVisible();
});

test("AC06 Review and Run surfaces show DAG, immutable provenance, artifacts and usage source", async ({
  page,
  request,
}) => {
  const bootstrap = await (await request.get("/api/bootstrap")).json();
  const now = new Date().toISOString();
  const project = {
    ...(bootstrap.projects[0] ?? {}),
    id: "ac06-review-project",
    name: "AC06 Review project",
    status: "active",
    sensitivity: "internal",
    updatedAt: now,
  };
  const thread = {
    id: "ac06-review-thread",
    projectId: project.id,
    title: "Agent 검토 대화",
    mode: "work",
    status: "active",
    temporary: false,
    createdAt: now,
    updatedAt: now,
  };
  const tasks = [
    {
      id: "task-research",
      title: "Cesium 공식 출처 조사",
      role: "researcher",
      agent: "Research Agent",
      status: "completed",
      dependsOn: [],
      provider: "All4land",
      model: "research-model",
      reasoningEffort: "medium",
      result: "공식 출처를 확인했습니다.",
    },
    {
      id: "task-code",
      title: "Release note 작성",
      role: "coder",
      agent: "Coder Agent",
      status: "completed",
      dependsOn: ["task-research"],
      provider: "Codex",
      model: "gpt-5.6-terra",
      reasoningEffort: "high",
      result: "문서를 작성했습니다.",
      worktreeResult: {
        attemptId: "attempt-code",
        branchName: "ari/run/ac06-release-note",
        baseSha: "1".repeat(40),
        commitSha: "2".repeat(40),
        artifacts: [
          {
            artifactId: "artifact-release-note",
            path: "docs/cesium-release-note.md",
            contentSha256: "3".repeat(64),
            byteCount: 2048,
            mediaType: "text/markdown",
          },
        ],
      },
    },
    {
      id: "task-deploy",
      title: "배포 준비 상태 검토",
      role: "deployer",
      agent: "Deployment Readiness Agent",
      status: "completed",
      dependsOn: ["task-code"],
      provider: "Codex",
      model: "gpt-5.6-terra",
      reasoningEffort: "high",
      result: "배포 전 검토 항목을 정리했습니다.",
    },
  ];
  const run = {
    id: "ac06-review-run",
    threadId: thread.id,
    objective: "Cesium 2026 Release Note 작성",
    status: "completed",
    tasks,
    completion: {
      outcome: "completed",
      planOrigin: "model",
      verification: {
        status: "passed",
        notes: ["공식 출처 링크와 산출물 hash를 확인했습니다."],
        agent: "Quality Agent",
      },
      totalTasks: 3,
      completedTasks: 3,
      failedTasks: 0,
      skippedTasks: 0,
      notes: [],
    },
    result: "검증된 Release Note를 생성했습니다.",
    deploymentProposal: {
      schemaVersion: 1,
      kind: "deployment-readiness",
      state: "ready-for-review",
      generatedAt: now,
      mutation: { status: "not-authorized", executable: false },
      readiness: { status: "ready-for-review", blockers: [] },
      evidence: {
        deployerTaskStatus: "completed",
        verificationStatus: "passed",
        currentRunArtifacts: 1,
        verifiedCompletedRuns: 1,
        projectWorktreeResultTasks: 1,
        artifactIntegrityStatus: "verified",
        artifactEvidenceCommitment: "e".repeat(64),
      },
      requiredChecks: [
        { id: "rollback-plan", status: "verified", evidenceCount: 1 },
        { id: "pre-deploy-health", status: "verified", evidenceCount: 1 },
        { id: "post-deploy-health", status: "missing", evidenceCount: 0 },
        { id: "exact-payload-approval", status: "user-action-required", evidenceCount: 0 },
      ],
      allowedNextActions: ["review", "prepare-r2-forge"],
      blockedActions: ["deploy", "merge", "delete"],
      source: {
        role: "deployer",
        agent: "Deployment Readiness Agent",
        provider: "Codex",
        model: "gpt-5.6-terra",
      },
    },
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  };
  const registry = {
    ...bootstrap.registry,
    forgeConnections: [
      {
        schemaVersion: 1,
        id: "forge-review-github",
        revision: 2,
        displayName: "GitHub Review",
        enabled: true,
        managedBy: "user",
        createdAt: now,
        updatedAt: now,
        kind: "github",
        baseUrl: "https://github.com",
        secretConfigured: true,
        health: "ready",
      },
    ],
    providerConnections: [
      {
        id: "provider-codex",
        revision: 2,
        displayName: "Codex CLI",
      },
    ],
    modelProfiles: [
      {
        id: "model-terra",
        revision: 4,
        modelId: "gpt-5.6-terra",
      },
    ],
    runtimeProfiles: [
      {
        id: "runtime-codex",
        revision: 3,
        displayName: "Codex Runtime",
      },
    ],
    agentDefinitions: [
      {
        id: "agent-coder",
        revision: 5,
        displayName: "Coder Agent",
      },
    ],
  };
  const orchestration = {
    schemaVersion: 1,
    run: {
      runId: run.id,
      state: "completed",
      revisionNumber: 7,
      budgetReservedMicrousd: 0,
      budgetSettledMicrousd: 0,
    },
    tasks: tasks.map((task) => ({
      taskId: task.id,
      role: task.role,
      state: task.status,
      currentAttemptNumber: 1,
      maxAttempts: 2,
    })),
    attempts: [
      {
        attemptId: "attempt-code",
        taskId: "task-code",
        attemptNumber: 1,
        agentDefinitionId: "agent-coder",
        agentDefinitionRevision: 5,
        providerConnectionId: "provider-codex",
        providerConnectionRevision: 2,
        modelProfileId: "model-terra",
        modelProfileRevision: 4,
        runtimeProfileId: "runtime-codex",
        runtimeProfileRevision: 3,
        reasoningEffort: "high",
        state: "completed",
        createdAt: now,
        updatedAt: now,
        terminalAt: now,
      },
    ],
    usage: [
      {
        attemptId: "attempt-code",
        source: "runtime",
        state: "settled",
        inputTokens: 120,
        outputTokens: 80,
        totalTokens: 200,
      },
    ],
  };
  await page.route("**/api/bootstrap*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...bootstrap,
        projects: [project],
        threads: [thread],
        messages: [],
        runs: [run],
        registry,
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
  await page.route(
    "**/api/runs/ac06-review-run/orchestration",
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ orchestration }),
      });
    },
  );
  await page.route(
    "**/api/runs/ac06-review-run/forge-actions",
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          schemaVersion: 1,
          runId: run.id,
          actions: [{
            actionId: "forge-action-reviewed",
            actionKind: "draft-change-request",
            riskLevel: "R2",
            state: "applied",
            version: 3,
            forge: { kind: "github", displayName: "GitHub Review" },
            approval: { payloadHash: "a".repeat(64) },
            receipt: {
              hash: "b".repeat(64),
              externalObjectId: "42",
            },
            createdAt: now,
            updatedAt: now,
            terminalAt: now,
          }],
        }),
      });
    },
  );
  let healthExecutions: Array<Record<string, unknown>> = [];
  const healthInvocationId = "deployment-health:" + "d".repeat(48);
  await page.route(
    "**/api/runs/ac06-review-run/deployment-health",
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          schemaVersion: 1,
          runId: run.id,
          executions: healthExecutions,
        }),
      });
    },
  );
  await page.route(
    "**/api/runs/ac06-review-run/deployment-health/prepare",
    async (route) => {
      expect(route.request().postDataJSON()).toEqual({ phase: "pre-deploy" });
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          schemaVersion: 1,
          kind: "deployment-health-approval",
          runId: run.id,
          phase: "pre-deploy",
          expectedCommitSha: "4".repeat(40),
          invocation: {
            invocationId: healthInvocationId,
            version: 1,
            state: "awaiting-approval",
          },
          approval: {
            risk: "R2",
            required: true,
            payloadHash: "5".repeat(64),
            confirmation: "approve-exact-r2-health",
          },
        }),
      });
    },
  );
  await page.route(
    "**/api/runs/ac06-review-run/deployment-health/execute",
    async (route) => {
      expect(route.request().postDataJSON()).toEqual({
        phase: "pre-deploy",
        invocationId: healthInvocationId,
        expectedVersion: 1,
        approvedPayloadHash: "5".repeat(64),
        confirmation: "approve-exact-r2-health",
      });
      healthExecutions = [{
        invocationId: healthInvocationId,
        version: 3,
        state: "completed",
        approved: true,
        phase: "pre-deploy",
        status: "passed",
        commitSha: "4".repeat(40),
        commitment: "6".repeat(64),
        checks: [
          { id: "git-head-match", status: "passed", durationMs: 1 },
          { id: "web-loopback-health", status: "passed", durationMs: 2 },
          { id: "agent-host-loopback-health", status: "passed", durationMs: 3 },
        ],
        bundleId: "deployment-health-1.0.1-win32-x64",
        bundleManifestHash: "7".repeat(64),
        usageSource: "unavailable",
        createdAt: now,
        updatedAt: now,
      }];
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          schemaVersion: 1,
          kind: "deployment-health-attestation",
          runId: run.id,
          invocation: {
            invocationId: healthInvocationId,
            version: 3,
            state: "completed",
          },
          usageTelemetry: "unavailable",
        }),
      });
    },
  );

  await page.goto("/");
  if ((page.viewportSize()?.width ?? 0) <= 850) {
    await page.getByRole("button", { name: "실행 패널 전환" }).click();
  }
  await page.getByRole("button", { name: "IDE 검토 화면" }).click();
  await expect(page.getByText("Git provenance")).toBeVisible();
  await expect(page.getByText("docs/cesium-release-note.md")).toBeVisible();
  await expect(page.getByText("Codex CLI / gpt-5.6-terra")).toBeVisible();
  await expect(page.getByText("120 / 80")).toBeVisible();
  await expect(page.getByText("runtime", { exact: true })).toBeVisible();
  await expect(page.getByText("Deployment Readiness", { exact: true })).toBeVisible();
  await expect(page.getByText("검토 준비", { exact: true })).toBeVisible();
  await expect(page.getByText("Rollback 계획 · 검증 근거 1", { exact: true })).toBeVisible();
  await expect(page.getByText("배포 전 Health check · 검증 근거 1", { exact: true })).toBeVisible();
  await expect(page.getByText("배포 후 Health check · 배포 후 확인", { exact: true })).toBeVisible();
  await page.getByText("검증 가능한 증거 파일 형식", { exact: true }).click();
  await expect(page.getByText(/ops\/rollback-plan\.json/)).toBeVisible();
  await expect(page.getByText("Exact payload 승인 · 사용자 승인 필요", { exact: true })).toBeVisible();
  await expect(page.getByText("Forge 승인 이력", { exact: true })).toBeVisible();
  await expect(page.getByText("Draft PR/MR", { exact: true })).toBeVisible();
  await expect(page.getByText("외부 객체 42", { exact: true })).toBeVisible();
  await expect(
    page.getByText(/외부 변경은 아직 승인되지 않았습니다/),
  ).toBeVisible();
  const healthRegion = page.getByRole("region", { name: "Trusted Health Runner" });
  await expect(healthRegion).toBeVisible();
  await expect(healthRegion.getByText("이 Run의 health 실행 이력이 없습니다.", { exact: true })).toBeVisible();
  await healthRegion.getByRole("button", { name: "배포 전 검사 준비" }).click();
  await expect(healthRegion.getByText("배포 전 검사 승인 대기", { exact: true })).toBeVisible();
  await expect(healthRegion.getByText("444444444444", { exact: true })).toBeVisible();
  await expect(healthRegion.getByText("555555555555", { exact: true })).toBeVisible();
  await healthRegion.getByRole("button", { name: "승인 후 실행" }).click();
  await expect(healthRegion.getByText("배포 전", { exact: true })).toBeVisible();
  await expect(healthRegion.getByText("통과", { exact: true })).toBeVisible();
  await expect(healthRegion.getByText(/deployment-health-1\.0\.1-win32-x64/)).toBeVisible();
  await expect(healthRegion.getByText(/attestation 666666666666/)).toBeVisible();
  const prepareDraft = page.getByRole("button", { name: "Draft PR/MR 준비" });
  await expect(prepareDraft).toBeEnabled();
  await prepareDraft.click();
  const forgeDialog = page.getByRole("dialog", { name: "Draft PR/MR 준비" });
  await expect(forgeDialog).toBeVisible();
  await expect(
    forgeDialog.getByText(/이 서버 제안은 실행 승인이 아닙니다/),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(forgeDialog).toBeHidden();

  await page.getByRole("button", { name: "IDE 실행 화면" }).click();
  await expect(page.getByText("Task DAG")).toBeVisible();
  await expect(page.getByText("Stage 1")).toBeVisible();
  await expect(page.getByText("Stage 2")).toBeVisible();
  await expect(page.getByText("Research Agent · 역할 리서치", { exact: true }))
    .toBeVisible();
  await expect(page.getByText("Coder Agent · 역할 코드 구현", { exact: true }))
    .toBeVisible();
  await expect(
    page.getByText("Deployment Readiness Agent · 역할 배포", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByText("Stage 3")).toBeVisible();
  await expect(page.getByText("선행: Cesium 공식 출처 조사")).toBeVisible();
  await expect(page.getByText("Codex Runtime")).toBeVisible();

  const accessibility = await new AxeBuilder({ page })
    .include(".agent-workbench")
    .analyze();
  expect(accessibility.violations).toEqual(
    expect.not.arrayContaining([
      expect.objectContaining({ impact: "critical" }),
      expect.objectContaining({ impact: "serious" }),
    ]),
  );
});

test("AC06 Workbench has no blocking overflow at 360, 768 and desktop", async ({
  page,
}) => {
  await page.goto("/");
  if ((page.viewportSize()?.width ?? 0) <= 850) {
    await page.getByRole("button", { name: "실행 패널 전환" }).click();
  }
  await expect(page.locator(".agent-workbench")).toBeVisible();
  const geometry = await page.evaluate(() => {
    const workbench = document.querySelector<HTMLElement>(".agent-workbench")!;
    const commandbar = document.querySelector<HTMLElement>(
      ".workbench-commandbar",
    )!;
    const bounds = workbench.getBoundingClientRect();
    return {
      left: bounds.left,
      right: bounds.right,
      top: bounds.top,
      bottom: bounds.bottom,
      commandOverflow:
        commandbar.scrollWidth > commandbar.clientWidth + 1,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    };
  });
  expect(geometry.left).toBeGreaterThanOrEqual(-1);
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth + 1);
  expect(geometry.top).toBeGreaterThanOrEqual(-1);
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight + 1);
  expect(geometry.commandOverflow).toBeFalsy();
});

test("AC06 Agent editor restores a historical configuration as a new immutable revision", async ({
  page,
  request,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-chromium",
    "Agent revision mutations run once against the isolated E2E store.",
  );
  const marker = Date.now();
  const originalName = `AC06 rollback agent ${marker}`;
  const changedName = `${originalName} changed`;
  const create = await request.post("/api/registry/agents", {
    data: {
      displayName: originalName,
      roles: ["custom"],
      enabled: true,
      selectionMode: "auto",
      allowedRuntimeIds: [],
      allowedModelIds: [],
      requiredCapabilities: ["chat"],
      toolAllowlist: [],
      fallbackPolicy: "policy-routed",
      defaultReasoning: "auto",
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    },
  });
  expect(create.status()).toBe(201);
  const createdRegistry = (await create.json()).registry;
  const revisionOne = createdRegistry.agentDefinitions.find(
    (item: { displayName: string; isCurrent: boolean }) =>
      item.displayName === originalName && item.isCurrent,
  );
  expect(revisionOne).toBeTruthy();

  const update = await request.patch(
    `/api/registry/agents/${encodeURIComponent(revisionOne.id)}`,
    { data: { displayName: changedName } },
  );
  expect(update.ok()).toBeTruthy();

  await page.goto("/settings");
  await page.getByRole("tab", { name: "Agent 구성" }).click();
  await page
    .locator(".registry-item")
    .filter({ has: page.getByText(changedName, { exact: true }) })
    .click();
  await expect(page.getByText("현재 rev 2", { exact: true })).toBeVisible();
  await page.getByText("이전 revision 1개", { exact: true }).click();
  await page
    .getByRole("button", { name: /rev 1.*새 revision으로 복원/ })
    .click();
  await expect(page.locator(".agent-form").getByRole("textbox").first()).toHaveValue(
    originalName,
  );
  await page.getByRole("checkbox", { name: "이 Agent 활성화" }).uncheck();
  await page.getByRole("button", { name: "새 revision 저장" }).click();
  await expect(page.getByText("Agent 구성을 새 revision으로 저장했습니다.")).toBeVisible();

  const latest = await (await request.get("/api/registry")).json();
  const current = latest.registry.agentDefinitions.find(
    (item: { familyId: string; isCurrent: boolean }) =>
      item.familyId === revisionOne.familyId && item.isCurrent,
  );
  expect(current).toMatchObject({
    revision: 3,
    displayName: originalName,
    enabled: false,
  });
  const history = latest.registry.agentDefinitions.filter(
    (item: { familyId: string }) => item.familyId === revisionOne.familyId,
  );
  expect(history).toHaveLength(3);
});
