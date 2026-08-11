import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { ModelResponse, ProviderReadiness, Role } from "@/core/types";
import {
  ALL_ROLES,
  ProviderGateway,
  type CompleteRequest,
  type ModelProvider,
  type ProviderDescriptor,
} from "./providers";
import {
  AriOrchestrator,
  createStorePersistence,
  orchestratorInternals,
  type OrchestratorOptions,
} from "./orchestrator";
import { DeterministicModelRouter } from "./router";
import { AriJsonStore } from "./store";
import type { UsageMonitoringSnapshot } from "./usage-monitoring";
import type { DeploymentReadinessSnapshot } from "./deployment-readiness";

class LifecycleProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor = {
    id: "lifecycle-test",
    label: "Lifecycle test",
    model: "test-model",
    remote: false,
    costClass: 0,
    maxSensitivity: "confidential",
    capabilities: new Set(["text", "json", "workspace"]),
    roles: new Set(ALL_ROLES),
    qualityByRole: Object.fromEntries(ALL_ROLES.map((role) => [role, 100])),
    reasoningEfforts: {
      "test-model": ["high"],
      "selected-work-model": ["high"],
    },
  };
  activeSpecialists = 0;
  maxActiveSpecialists = 0;
  callsByRole = new Map<Role, number>();
  plannerCalls = 0;
  failNextPlanner = false;
  plannerResponseOverride?: string;
  verifierResponse = JSON.stringify({ ok: true, notes: [] });
  synthesizerResponse = "final synthesized result";
  emptySpecialistRole?: Role;
  failOnceRole?: Role;
  private failedOnce = false;
  specialistResponseOverride: Partial<Record<Role, string>> = {};
  requests: CompleteRequest[] = [];
  emitWebSearchEvidence = true;

  async readiness(): Promise<ProviderReadiness> {
    return { id: this.descriptor.id, configured: true, ready: true };
  }

  async complete(request: CompleteRequest): Promise<ModelResponse> {
    this.requests.push(request);
    this.callsByRole.set(request.role, (this.callsByRole.get(request.role) ?? 0) + 1);
    if (request.role === this.failOnceRole && !this.failedOnce) {
      this.failedOnce = true;
      throw new Error("transient specialist failure");
    }
    const text = await this.text(request.role);
    return {
      id: crypto.randomUUID(),
      provider: this.descriptor.id,
      model: request.model ?? this.descriptor.model,
      text,
      finishReason: "stop",
      usage: {
        inputTokens: 10,
        outputTokens: 10,
        totalTokens: 20,
        estimatedCostUsd: 0,
      },
      ...(this.emitWebSearchEvidence && request.toolAllowlist?.includes("web-search")
        ? {
            evidence: [{
              kind: "web-search" as const,
              status: "completed" as const,
              sources: [{
                url: "https://cesium.com/blog/releases/",
                domain: "cesium.com",
              }],
            }],
          }
        : {}),
    };
  }

  private async text(role: Role): Promise<string> {
    if (role === "planner") {
      this.plannerCalls += 1;
      if (this.failNextPlanner) throw new Error("planner revision failed");
      if (this.plannerResponseOverride !== undefined) return this.plannerResponseOverride;
      if (this.plannerCalls > 1) {
        return JSON.stringify({
          summary: "revised test plan",
          tasks: [
            {
              id: "revised-analysis",
              title: "Revised analysis",
              description: "Address the user feedback",
              role: "analyst",
              dependsOn: [],
            },
          ],
        });
      }
      return JSON.stringify({
        summary: "parallel test plan",
        tasks: [
          {
            id: "research",
            title: "Research",
            description: "Research facts",
            role: "researcher",
            dependsOn: [],
          },
          {
            id: "analysis",
            title: "Analyze",
            description: "Analyze options",
            role: "analyst",
            dependsOn: [],
          },
        ],
      });
    }
    if (
      role === "researcher" ||
      role === "analyst" ||
      role === "coder" ||
      role === "tester" ||
      role === "architect" ||
      role === "usage-monitor" ||
      role === "deployer"
    ) {
      this.activeSpecialists += 1;
      this.maxActiveSpecialists = Math.max(
        this.maxActiveSpecialists,
        this.activeSpecialists,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      this.activeSpecialists -= 1;
      if (this.emptySpecialistRole === role) return "   ";
      if (this.specialistResponseOverride[role] !== undefined) {
        return this.specialistResponseOverride[role]!;
      }
      return `${role} result`;
    }
    if (role === "verifier") return this.verifierResponse;
    if (role === "synthesizer") return this.synthesizerResponse;
    return "chat answer";
  }
}

class BlockingProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor;
  calls = 0;
  private started?: () => void;
  readonly startedPromise = new Promise<void>((resolve) => {
    this.started = resolve;
  });

  constructor(id: string, quality: number) {
    this.descriptor = {
      id,
      label: id,
      model: `${id}-model`,
      remote: false,
      costClass: 0,
      maxSensitivity: "confidential",
      capabilities: new Set(["text"]),
      roles: new Set(["main"]),
      qualityByRole: { main: quality },
    };
  }

  async readiness(): Promise<ProviderReadiness> {
    return { id: this.descriptor.id, configured: true, ready: true };
  }

  async complete(request: CompleteRequest): Promise<ModelResponse> {
    this.calls += 1;
    this.started?.();
    return new Promise<ModelResponse>((_resolve, reject) => {
      const abort = () => {
        const error = new Error("provider aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (request.signal?.aborted) abort();
      else request.signal?.addEventListener("abort", abort, { once: true });
    });
  }
}

function modelResponse(text: string, totalTokens: number): ModelResponse {
  return {
    id: crypto.randomUUID(),
    provider: "lifecycle-test",
    model: "test-model",
    text,
    finishReason: "stop",
    usage: {
      inputTokens: totalTokens - 2,
      outputTokens: 2,
      totalTokens,
      estimatedCostUsd: 0,
    },
    usageSource: "provider_reported",
    costSource: "provider_reported",
  };
}

function fixture(
  options: Pick<OrchestratorOptions, "recordApprovalRequiredNotification"> = {},
) {
  const provider = new LifecycleProvider();
  const gateway = new ProviderGateway([provider]);
  const router = new DeterministicModelRouter(gateway, "balanced");
  const orchestrator = new AriOrchestrator({
    gateway,
    router,
    maxParallel: 3,
    ...options,
  });
  return { provider, orchestrator };
}

describe("AriOrchestrator", () => {
  it("returns a routed Chat response", async () => {
    const { orchestrator } = fixture();
    const result = await orchestrator.chat({
      projectId: "project",
      threadId: "thread",
      userMessage: "hello",
      sensitivity: "confidential",
    });
    expect(result.message).toEqual({ role: "assistant", content: "chat answer" });
    expect(result.route.providerId).toBe("lifecycle-test");
  });

  it("executes an exact package-bound Chat Tool once and persists safe evidence", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-chat-tool-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const project = (await store.listProjects())[0]!;
      const thread = await store.createThread({ projectId: project.id, mode: "chat" });
      const provider = new LifecycleProvider();
      const gateway = new ProviderGateway([provider]);
      const first = modelResponse("tool-plan", 11);
      const final = modelResponse("tool-backed chat answer", 13);
      const executeManagedToolRoundTrip = vi.fn(async (input) => ({
        response: {
          ...final,
          usage: {
            inputTokens: 24,
            outputTokens: 6,
            totalTokens: 30,
            estimatedCostUsd: 0,
          },
        },
        toolInvocationIds: ["tool-invocation:chat:1"],
        modelRequestCount: 2,
        modelUsage: [
          { response: first, latencyMs: 3 },
          { response: final, latencyMs: 4 },
        ],
      }));
      const orchestrator = new AriOrchestrator({
        gateway,
        router: new DeterministicModelRouter(gateway, "balanced"),
        persistence: createStorePersistence(store),
        executeManagedToolRoundTrip,
        loadAgentInstructions: async () => "Use the approved read-only release Tool when needed.",
      });
      const selection = {
        agentDefinitionId: "agent:main:chat-tools:v1",
        agentDefinitionRevision: 1,
        agentDisplayName: "Chat Tool Agent",
        providerId: provider.descriptor.id,
        model: provider.descriptor.model,
        reasoningEffort: "auto" as const,
        capabilities: ["chat", "tools"],
        managedToolIds: ["builtin:release"],
        toolAllowlist: [],
        fallbackPolicy: "policy-routed" as const,
        permissionPolicyId: "policy:default:ask",
        retryLimit: 4,
        packageBinding: {
          packageId: "agent.chat-tools",
          version: "1.0.0",
          digestSha256: "a".repeat(64),
          publisherId: "publisher:local",
        },
      };

      const result = await orchestrator.chat({
        projectId: project.id,
        threadId: thread.id,
        userMessage: "Look up the release.",
        preferredProvider: provider.descriptor.id,
        preferredModel: provider.descriptor.model,
        mainAgentSelection: selection,
      });

      expect(result.message.content).toBe("tool-backed chat answer");
      expect(result.managedTools).toMatchObject({
        invocationIds: ["tool-invocation:chat:1"],
        modelRequestCount: 2,
      });
      expect(result.managedTools?.runId).toMatch(/^chat-tool:/u);
      expect(executeManagedToolRoundTrip).toHaveBeenCalledTimes(1);
      expect(executeManagedToolRoundTrip.mock.calls[0]?.[0]).toMatchObject({
        request: { mode: "chat", role: "main" },
        providerId: provider.descriptor.id,
        model: provider.descriptor.model,
        selection,
        reservation: {
          schedulerEpoch: 1,
          managedToolProvenance: {
            attemptGeneration: 1,
            packageDigestSha256: "a".repeat(64),
            policyHashSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
          },
        },
      });
      expect(provider.requests).toHaveLength(0);
      const assistant = (await store.listMessages(thread.id)).find(
        (message) => message.role === "assistant",
      );
      expect(assistant).toMatchObject({
        status: "completed",
        metadata: {
          managedToolRunId: result.managedTools?.runId,
          managedToolInvocationCount: 1,
          managedToolModelRequestCount: 2,
        },
      });
      expect((await store.snapshot()).usageEntries).toHaveLength(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists user cancellation without retrying a fallback provider or usage", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-chat-cancel-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const project = (await store.listProjects())[0];
      const thread = await store.createThread({ projectId: project.id, mode: "chat" });
      const primary = new BlockingProvider("abort-primary", 100);
      const fallback = new BlockingProvider("abort-fallback", 90);
      const gateway = new ProviderGateway([primary, fallback]);
      const orchestrator = new AriOrchestrator({
        gateway,
        router: new DeterministicModelRouter(gateway, "balanced"),
        persistence: createStorePersistence(store),
      });
      const controller = new AbortController();
      const execution = orchestrator.chat({
        projectId: project.id,
        threadId: thread.id,
        userMessage: "cancel this response",
        preferredProvider: primary.descriptor.id,
        preferredModel: primary.descriptor.model,
        signal: controller.signal,
      });

      await primary.startedPromise;
      controller.abort();
      await expect(execution).rejects.toThrow();

      const messages = await store.listMessages(thread.id);
      const assistant = messages.find((message) => message.role === "assistant");
      expect(assistant).toMatchObject({
        status: "failed",
        content: "응답 생성을 중지했습니다.",
        error: "응답 생성을 중지했습니다.",
        metadata: { cancelled: true },
      });
      expect(primary.calls).toBe(1);
      expect(fallback.calls).toBe(0);
      expect((await store.snapshot()).usageEntries).toHaveLength(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("waits for approval then runs independent specialists in parallel", async () => {
    const recordApprovalRequiredNotification = vi.fn(async () => undefined);
    const { provider, orchestrator } = fixture({
      recordApprovalRequiredNotification,
    });
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "test the lifecycle",
      sensitivity: "confidential",
    });
    expect(planned.run.status).toBe("awaiting_approval");
    expect(recordApprovalRequiredNotification).toHaveBeenCalledOnce();
    expect(recordApprovalRequiredNotification).toHaveBeenCalledWith(
      expect.objectContaining({ id: planned.run.id, status: "awaiting_approval" }),
    );
    expect(provider.maxActiveSpecialists).toBe(0);

    const completed = await orchestrator.approveWork({
      runId: planned.run.id,
      approved: true,
    });
    expect(completed.run.status).toBe("completed");
    expect(completed.response?.text).toBe("final synthesized result");
    expect(completed.taskResults).toHaveLength(2);
    expect(provider.maxActiveSpecialists).toBe(2);
  });

  it("delegates architecture and test-evidence review to distinct Agents in parallel", async () => {
    const { provider } = fixture();
    provider.plannerResponseOverride = JSON.stringify({
      summary: "Review the target design and its test evidence",
      tasks: [
        {
          id: "architecture",
          title: "Architecture review",
          description: "Assess boundaries and operational risk",
          role: "architect",
          dependsOn: [],
        },
        {
          id: "test-evidence",
          title: "Test evidence review",
          description: "Assess the test plan and supplied execution evidence",
          role: "tester",
          dependsOn: [],
        },
      ],
    });
    const gateway = new ProviderGateway([provider]);
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
      maxParallel: 2,
      resolveAgentModelSelection: async (role) =>
        role === "architect" || role === "tester" || role === "verifier"
          ? {
              agentDefinitionId: `agent:${role}:v1`,
              agentDefinitionRevision: 1,
              agentDisplayName: `${role} Agent`,
              providerId: provider.descriptor.id,
              model: `${role}-model`,
              reasoningEffort: "auto",
              toolAllowlist: [],
            }
          : undefined,
    });

    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "Review architecture and test evidence",
      preferredProvider: provider.descriptor.id,
    });
    const completed = await orchestrator.approveWork({
      runId: planned.run.id,
      approved: true,
    });

    expect(completed.run.status).toBe("completed");
    expect(completed.taskResults).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: "architect",
        agent: "architect Agent",
        model: "architect-model",
      }),
      expect.objectContaining({
        role: "tester",
        agent: "tester Agent",
        model: "tester-model",
      }),
    ]));
    expect(provider.maxActiveSpecialists).toBe(2);
    const specialistPrompts = provider.requests
      .filter((request) => request.role === "architect" || request.role === "tester")
      .map((request) => ({
        role: request.role,
        prompt: request.messages.find((message) => message.role === "system")?.content,
      }));
    expect(specialistPrompts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: "architect",
        prompt: expect.stringContaining("without claiming implementation changes"),
      }),
      expect.objectContaining({
        role: "tester",
        prompt: expect.stringContaining("only when the runtime result contains direct execution evidence"),
      }),
    ]));
  });

  it("gives the Usage Monitoring Agent only a trusted project aggregate snapshot", async () => {
    const provider = new LifecycleProvider();
    provider.plannerResponseOverride = JSON.stringify({
      summary: "Review project usage telemetry",
      tasks: [{
        id: "usage-review",
        title: "Usage review",
        description: "Report measured and unavailable usage",
        role: "usage-monitor",
        dependsOn: [],
      }],
    });
    const gateway = new ProviderGateway([provider]);
    const loadUsageMonitoringSnapshot = vi.fn(
      async (_projectId: string): Promise<UsageMonitoringSnapshot> => ({
      schemaVersion: 1 as const,
      scope: "project" as const,
      capturedAt: "2026-08-11T00:00:00.000Z",
      status: "available" as const,
      requests: 2,
      measuredRequests: 1,
      unavailableRequests: 1,
      costMeasuredRequests: 0,
      costUnavailableRequests: 2,
      totalTokens: 30,
      tokenSources: ["provider_reported", "unavailable"],
      costSources: ["unavailable"],
      estimates: [],
      byProvider: [],
      byModel: [],
      byAgent: [],
      omittedBreakdownRows: { providers: 0, models: 0, agents: 0 },
      }),
    );
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
      loadUsageMonitoringSnapshot,
      resolveAgentModelSelection: async (role) =>
        role === "usage-monitor" || role === "verifier"
          ? {
              agentDefinitionId: `agent:${role}:v1`,
              agentDefinitionRevision: 1,
              agentDisplayName: `${role} Agent`,
              providerId: provider.descriptor.id,
              model: `${role}-model`,
              reasoningEffort: "auto",
              toolAllowlist: [],
            }
          : undefined,
    });

    const planned = await orchestrator.planWork({
      projectId: "project:usage",
      threadId: "thread:usage",
      objective: "Analyze this project's model usage",
      preferredProvider: provider.descriptor.id,
    });
    const completed = await orchestrator.approveWork({
      runId: planned.run.id,
      approved: true,
    });

    expect(completed.run.status).toBe("completed");
    expect(loadUsageMonitoringSnapshot).toHaveBeenCalledWith("project:usage");
    const request = provider.requests.find(
      (candidate) => candidate.role === "usage-monitor",
    );
    const trustedSnapshotPrompt = request?.messages.find(
      (message) => message.role === "system" &&
        message.content.includes("Trusted server-owned project usage telemetry"),
    )?.content;
    expect(trustedSnapshotPrompt).toContain('"unavailableRequests":1');
    expect(trustedSnapshotPrompt).toContain('"totalTokens":30');
    expect(trustedSnapshotPrompt).not.toContain("thread:usage");
    expect(trustedSnapshotPrompt).not.toContain("Analyze this project's model usage");
    expect(request?.messages.map((message) => message.content).join("\n"))
      .not.toContain("Analyze this project's model usage");
  });

  it("fails a Usage Monitoring task closed when its trusted snapshot is unavailable", async () => {
    const provider = new LifecycleProvider();
    provider.plannerResponseOverride = JSON.stringify({
      summary: "Review project usage telemetry",
      tasks: [{
        id: "usage-review",
        title: "Usage review",
        description: "Report measured and unavailable usage",
        role: "usage-monitor",
        dependsOn: [],
      }],
    });
    const gateway = new ProviderGateway([provider]);
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
      resolveAgentModelSelection: async (role) =>
        role === "usage-monitor" || role === "verifier"
          ? {
              agentDefinitionId: `agent:${role}:v1`,
              agentDefinitionRevision: 1,
              agentDisplayName: `${role} Agent`,
              providerId: provider.descriptor.id,
              model: `${role}-model`,
              reasoningEffort: "auto",
              toolAllowlist: [],
            }
          : undefined,
    });

    const planned = await orchestrator.planWork({
      projectId: "project:usage",
      threadId: "thread:usage",
      objective: "Analyze project usage",
      preferredProvider: provider.descriptor.id,
    });
    const completed = await orchestrator.approveWork({
      runId: planned.run.id,
      approved: true,
    });

    expect(completed.taskResults).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: "usage-monitor",
        status: "failed",
        error: "Usage Monitoring Agent requires a server-owned telemetry snapshot.",
      }),
    ]));
    expect(provider.callsByRole.get("usage-monitor")).toBeUndefined();
  });

  it("gives the Deployment Readiness Agent bounded evidence and strips execution grants", async () => {
    const provider = new LifecycleProvider();
    provider.plannerResponseOverride = JSON.stringify({
      summary: "Assess release readiness",
      tasks: [{
        id: "deployment-readiness",
        title: "Deployment readiness",
        description: "Review rollout, health, and rollback evidence",
        role: "deployer",
        dependsOn: [],
      }],
    });
    const gateway = new ProviderGateway([provider]);
    const snapshot: DeploymentReadinessSnapshot = {
      schemaVersion: 1,
      scope: "project",
      capturedAt: "2026-08-11T00:00:00.000Z",
      status: "ready-for-review",
      project: { status: "active", sensitivity: "internal" },
      workspace: { bindings: 1, ready: 1, writable: 1, gitWorktrees: 1 },
      forge: { connections: 1, ready: 1, credentialReady: 1, kinds: ["github"] },
      runEvidence: {
        completedRuns: 2,
        verifiedCompletedRuns: 2,
        failedRuns: 0,
        activeRuns: 0,
        completedTasks: 4,
        failedTasks: 0,
        worktreeResultTasks: 2,
      },
      executionPolicy: {
        externalMutation: "disabled",
        allowedProposalKinds: ["release-readiness", "forge-push", "draft-change-request"],
        blockedActionKinds: ["deploy", "merge", "delete"],
        requiredEvidence: [
          "completed-and-verified-work",
          "rollback-plan",
          "health-check-plan",
          "exact-payload-approval",
        ],
      },
      blockers: [],
    };
    const loadDeploymentReadinessSnapshot = vi.fn(async () => snapshot);
    const executeManagedToolRoundTrip = vi.fn();
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
      loadDeploymentReadinessSnapshot,
      executeManagedToolRoundTrip,
      resolveAgentModelSelection: async (role) =>
        role === "deployer" || role === "verifier"
          ? {
              agentDefinitionId: `agent:${role}:v1`,
              agentDefinitionRevision: 1,
              agentDisplayName: `${role} Agent`,
              providerId: provider.descriptor.id,
              model: `${role}-model`,
              reasoningEffort: "auto",
              toolAllowlist: ["web-search"],
              managedToolIds: ["mcp:deployment"],
            }
          : undefined,
    });

    const planned = await orchestrator.planWork({
      projectId: "project:deployment",
      threadId: "thread:deployment",
      objective: "Deploy the release now",
      preferredProvider: provider.descriptor.id,
      workspaceDir: "C:\\private\\workspace",
    });
    const completed = await orchestrator.approveWork({
      runId: planned.run.id,
      approved: true,
    });

    expect(completed.run.status).toBe("completed");
    expect(loadDeploymentReadinessSnapshot).toHaveBeenCalledWith(
      "project:deployment",
    );
    const request = provider.requests.find((candidate) => candidate.role === "deployer");
    const transcript = request?.messages.map((message) => message.content).join("\n") ?? "";
    expect(transcript).toContain("Trusted server-owned deployment readiness snapshot");
    expect(transcript).toContain('"externalMutation":"disabled"');
    expect(transcript).not.toContain("C:\\private\\workspace");
    expect(request?.workspaceDir).toBeUndefined();
    expect(request?.toolAllowlist).toEqual([]);
    expect(executeManagedToolRoundTrip).not.toHaveBeenCalled();
    expect(completed.taskResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "deployer", status: "completed" }),
    ]));
    expect(completed.taskResults.find((result) => result.role === "deployer"))
      .not.toHaveProperty("toolGrant");
  });

  it("fails a Deployment Readiness task closed before Provider dispatch when its snapshot is unavailable", async () => {
    const provider = new LifecycleProvider();
    provider.plannerResponseOverride = JSON.stringify({
      summary: "Assess release readiness",
      tasks: [{
        id: "deployment-readiness",
        title: "Deployment readiness",
        description: "Review rollout evidence",
        role: "deployer",
        dependsOn: [],
      }],
    });
    const gateway = new ProviderGateway([provider]);
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
      resolveAgentModelSelection: async (role) =>
        role === "deployer" || role === "verifier"
          ? {
              agentDefinitionId: `agent:${role}:v1`,
              agentDefinitionRevision: 1,
              agentDisplayName: `${role} Agent`,
              providerId: provider.descriptor.id,
              model: `${role}-model`,
              reasoningEffort: "auto",
              toolAllowlist: [],
            }
          : undefined,
    });

    const planned = await orchestrator.planWork({
      projectId: "project:deployment",
      threadId: "thread:deployment",
      objective: "Assess release readiness",
      preferredProvider: provider.descriptor.id,
    });
    const completed = await orchestrator.approveWork({
      runId: planned.run.id,
      approved: true,
    });

    expect(completed.taskResults).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: "deployer",
        status: "failed",
        error: "Deployment Readiness Agent requires a server-owned readiness snapshot.",
      }),
    ]));
    expect(provider.callsByRole.get("deployer")).toBeUndefined();
  });

  it("keeps Work awaiting approval when notification delivery is unavailable", async () => {
    const { orchestrator } = fixture({
      recordApprovalRequiredNotification: async () => {
        throw new Error("notification host unavailable");
      },
    });
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "preserve the approval gate",
    });
    expect(planned.run.status).toBe("awaiting_approval");
    expect(planned.run.error).toBeUndefined();
  });

  it("keeps final verification and synthesis out of specialist plan tasks", async () => {
    const { provider, orchestrator } = fixture();
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "Research a release, verify it, and let Main Agent summarize it",
    });
    await orchestrator.reviseWork({
      runId: planned.run.id,
      feedback: "Keep only work that specialists must perform",
    });

    const plannerRequests = provider.requests.filter(
      (request) => request.role === "planner",
    );
    expect(plannerRequests).toHaveLength(2);
    for (const request of plannerRequests) {
      const systemPrompt = request.messages
        .filter((message) => message.role === "system")
        .map((message) => message.content)
        .join("\n");
      expect(systemPrompt).toContain(
        "Ari performs independent whole-run verification and Main Agent final synthesis",
      );
      expect(systemPrompt).toContain(
        "Do not add a task whose sole purpose is whole-run verification, final reporting, summarization, synthesis, or a Main Agent response.",
      );
    }
  });

  it("removes a terminal Main Agent synthesis task without dropping real analysis", () => {
    const plan = orchestratorInternals.validatePlan({
      summary: "research, analyze, and report",
      tasks: [
        {
          id: "research",
          title: "Release research",
          description: "Collect official release evidence",
          role: "researcher",
          dependsOn: [],
        },
        {
          id: "analysis",
          title: "Impact analysis",
          description: "Analyze compatibility and risk",
          role: "analyst",
          dependsOn: ["research"],
        },
        {
          id: "main-summary",
          title: "최종 한 문장 요약",
          description: "Main Agent가 검증된 결과를 최종 요약한다.",
          role: "analyst",
          dependsOn: ["analysis"],
        },
      ],
    });

    expect(plan.tasks.map((task) => task.id)).toEqual(["research", "analysis"]);
    expect(plan.tasks[1]?.dependsOn).toEqual(["research"]);
  });

  it("enforces Agent concurrency and retry policy during specialist dispatch", async () => {
    const provider = new LifecycleProvider();
    provider.failOnceRole = "researcher";
    const gateway = new ProviderGateway([provider]);
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
      maxParallel: 3,
      resolveAgentModelSelection: async (role) => ({
        agentDefinitionId:
          role === "researcher" || role === "analyst"
            ? "agent:shared-specialist"
            : `agent:${role}`,
        agentDefinitionRevision: 1,
        agentDisplayName: `${role} Agent`,
        providerId: "lifecycle-test",
        model: "test-model",
        reasoningEffort: "auto",
        toolAllowlist: [],
        fallbackPolicy: "none",
        permissionPolicyId: "policy:default:ask",
        concurrency: 1,
        timeoutMs: 5_000,
        retryLimit: 1,
      }),
    });
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "test Agent policy enforcement",
      sensitivity: "confidential",
    });
    const completed = await orchestrator.approveWork({
      runId: planned.run.id,
      approved: true,
    });
    expect(completed.run.status).toBe("completed");
    expect(provider.callsByRole.get("researcher")).toBe(2);
    expect(provider.maxActiveSpecialists).toBe(1);
  });

  it("applies the lower Agent budget before calling a specialist provider", async () => {
    const provider = new LifecycleProvider();
    provider.descriptor.costClass = 1;
    const gateway = new ProviderGateway([provider]);
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
      resolveAgentModelSelection: async (role) => ({
        agentDefinitionId: `agent:${role}`,
        agentDefinitionRevision: 1,
        agentDisplayName: `${role} Agent`,
        providerId: "lifecycle-test",
        model: "test-model",
        reasoningEffort: "auto",
        toolAllowlist: [],
        fallbackPolicy: "none",
        permissionPolicyId: "policy:default:ask",
        concurrency: 1,
        timeoutMs: 5_000,
        retryLimit: 0,
        budgetUsd: 0,
      }),
    });
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "block paid specialist calls",
      sensitivity: "confidential",
    });
    const completed = await orchestrator.approveWork({
      runId: planned.run.id,
      approved: true,
    });
    expect(completed.run.status).toBe("failed");
    expect(provider.callsByRole.get("researcher") ?? 0).toBe(0);
    expect(provider.callsByRole.get("analyst") ?? 0).toBe(0);
  });

  it("cancels a specialist call at the Agent timeout without retrying", async () => {
    const provider = new LifecycleProvider();
    const gateway = new ProviderGateway([provider]);
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
      resolveAgentModelSelection: async (role) => ({
        agentDefinitionId: `agent:${role}`,
        agentDefinitionRevision: 1,
        agentDisplayName: `${role} Agent`,
        providerId: "lifecycle-test",
        model: "test-model",
        reasoningEffort: "auto",
        toolAllowlist: [],
        fallbackPolicy: "none",
        permissionPolicyId: "policy:default:ask",
        concurrency: 2,
        timeoutMs: 5,
        retryLimit: 0,
      }),
    });
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "time-bound specialist calls",
      sensitivity: "confidential",
    });
    const completed = await orchestrator.approveWork({
      runId: planned.run.id,
      approved: true,
    });
    expect(completed.run.status).toBe("failed");
    expect(completed.taskResults.every((item) => item.status === "failed")).toBe(true);
    expect(provider.callsByRole.get("researcher")).toBe(1);
    expect(provider.callsByRole.get("analyst")).toBe(1);
  });

  it("pins package digests in Run tasks so promotion and rollback affect only new Runs", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-package-snapshot-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const project = (await store.listProjects())[0];
      const provider = new LifecycleProvider();
      provider.plannerResponseOverride = JSON.stringify({
        summary: "package snapshot plan",
        tasks: [{
          id: "research",
          title: "Research",
          description: "Research facts",
          role: "researcher",
          dependsOn: [],
        }],
      });
      const gateway = new ProviderGateway([provider]);
      let activeDigest = "a".repeat(64);
      const orchestrator = new AriOrchestrator({
        gateway,
        router: new DeterministicModelRouter(gateway, "balanced"),
        persistence: createStorePersistence(store),
        resolveAgentModelSelection: async (role) => ({
          agentDefinitionId: `agent:package:${role}:${activeDigest.slice(0, 8)}`,
          agentDefinitionRevision: activeDigest === "a".repeat(64) ? 1 : 2,
          agentDisplayName: `${role} package`,
          providerId: "lifecycle-test",
          model: "test-model",
          reasoningEffort: "auto",
          modelProfileId: "model:lifecycle-test",
          modelProfileRevision: 1,
          ownerProfileId: "provider:lifecycle-test",
          ownerProfileRevision: 1,
          capabilities: ["chat"],
          reasoningEfforts: ["auto"],
          maxSensitivity: "confidential",
          local: true,
          toolAllowlist: role === "researcher" ? ["web-search"] : [],
          fallbackPolicy: "none",
          permissionPolicyId: "policy:default:ask",
          concurrency: 2,
          timeoutMs: 90_000,
          retryLimit: 2,
          budgetUsd: 3.5,
          packageBinding: {
            packageId: `ari.${role}`,
            version: activeDigest === "a".repeat(64) ? "1.0.0" : "2.0.0",
            digestSha256: activeDigest,
            publisherId: "publisher:local",
          },
        }),
      });

      async function planAndReadDigest() {
        const thread = await store.createThread({ projectId: project.id, mode: "work" });
        const planned = await orchestrator.planWork({
          projectId: project.id,
          threadId: thread.id,
          objective: "Research a release",
        });
        const task = (await store.listRunTasks(planned.run.id)).find(
          (item) => item.role === "researcher",
        );
        return { runId: planned.run.id, task, digest: task?.metadata?.packageBinding };
      }

      const original = await planAndReadDigest();
      activeDigest = "b".repeat(64);
      const promoted = await planAndReadDigest();
      expect(original.digest).toMatchObject({ digestSha256: "a".repeat(64), version: "1.0.0" });
      expect(promoted.digest).toMatchObject({ digestSha256: "b".repeat(64), version: "2.0.0" });
      expect(original.task?.metadata?.agentPolicy).toEqual({
        fallbackPolicy: "none",
        permissionPolicyId: "policy:default:ask",
        concurrency: 2,
        timeoutMs: 90_000,
        retryLimit: 2,
        budgetUsd: 3.5,
      });

      activeDigest = "a".repeat(64);
      const rolledBack = await planAndReadDigest();
      expect(rolledBack.digest).toMatchObject({ digestSha256: "a".repeat(64), version: "1.0.0" });
      expect((await store.listRunTasks(original.runId))[0]?.metadata?.packageBinding)
        .toEqual(original.digest);
      expect((await store.listRunTasks(promoted.runId))[0]?.metadata?.packageBinding)
        .toEqual(promoted.digest);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists a clarification gate and never stores the answer plaintext", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-work-clarification-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const project = (await store.listProjects())[0];
      const thread = await store.createThread({ projectId: project.id, mode: "work" });
      const provider = new LifecycleProvider();
      provider.plannerResponseOverride = JSON.stringify({
        kind: "clarify",
        question: "Which release channel should be researched?",
      });
      const gateway = new ProviderGateway([provider]);
      const orchestrator = new AriOrchestrator({
        gateway,
        router: new DeterministicModelRouter(gateway, "balanced"),
        persistence: createStorePersistence(store),
      });

      const planned = await orchestrator.planWork({
        projectId: project.id,
        threadId: thread.id,
        objective: "Research release notes",
      });
      expect(planned.plan).toBeUndefined();
      expect(planned.run.status).toBe("planning");
      expect(planned.clarification).toMatchObject({ state: "open", version: 1 });

      provider.plannerResponseOverride = undefined;
      const secretAnswer = "stable-only-secret-canary-7f4a";
      const result = await orchestrator.respondWorkClarification({
        runId: planned.run.id,
        gateId: planned.clarification!.gateId,
        requestHash: planned.clarification!.requestHash,
        expectedVersion: planned.clarification!.version,
        answer: secretAnswer,
      });

      expect(result.run.status).toBe("awaiting_approval");
      expect(result.plan?.tasks).toHaveLength(1);
      expect(result.run.metadata?.pendingClarification).toBeUndefined();
      expect(await readFile(store.filePath, "utf8")).not.toContain(secretAnswer);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reopens a clarification after a failed answer attempt without storing plaintext", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-work-clarification-retry-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const project = (await store.listProjects())[0];
      const thread = await store.createThread({ projectId: project.id, mode: "work" });
      const provider = new LifecycleProvider();
      provider.plannerResponseOverride = JSON.stringify({
        kind: "clarify",
        question: "Which target environment?",
      });
      const gateway = new ProviderGateway([provider]);
      const orchestrator = new AriOrchestrator({
        gateway,
        router: new DeterministicModelRouter(gateway, "balanced"),
        persistence: createStorePersistence(store),
      });
      const planned = await orchestrator.planWork({
        projectId: project.id,
        threadId: thread.id,
        objective: "Prepare deployment",
      });
      provider.plannerResponseOverride = undefined;
      provider.failNextPlanner = true;
      const secretAnswer = "production-secret-canary-e219";

      await expect(orchestrator.respondWorkClarification({
        runId: planned.run.id,
        gateId: planned.clarification!.gateId,
        requestHash: planned.clarification!.requestHash,
        expectedVersion: planned.clarification!.version,
        answer: secretAnswer,
      })).rejects.toThrow("answer was not retained");

      const reopened = await store.getRun(planned.run.id);
      expect(reopened?.status).toBe("planning");
      expect(reopened?.metadata?.pendingClarification).toMatchObject({
        state: "open",
        version: 3,
      });
      expect(await readFile(store.filePath, "utf8")).not.toContain(secretAnswer);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("marks an auto-repaired plan as needs-review instead of completed", async () => {
    const { provider, orchestrator } = fixture();
    provider.plannerResponseOverride = "not valid plan JSON";

    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "Research the release notes",
    });
    expect(planned.run.status).toBe("awaiting_approval");
    expect(planned.run.metadata?.planOrigin).toBe("recovered");

    const result = await orchestrator.approveWork({ runId: planned.run.id, approved: true });
    expect(result.run.status).toBe("failed");
    expect(result.run.metadata?.completionAssessment).toMatchObject({
      outcome: "needs_review",
      planOrigin: "recovered",
      verification: { status: "passed" },
    });
    expect(result.run.error).toContain("자동 복구된 계획");
  });

  it("does not report completion when quality verification rejects the results", async () => {
    const { provider, orchestrator } = fixture();
    provider.verifierResponse = JSON.stringify({
      ok: false,
      notes: ["Official-source evidence is missing."],
    });
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "Produce a verified report",
    });

    const result = await orchestrator.approveWork({ runId: planned.run.id, approved: true });

    expect(result.run.status).toBe("failed");
    expect(result.run.metadata?.completionAssessment).toMatchObject({
      outcome: "needs_review",
      planOrigin: "model",
      verification: {
        status: "failed",
        notes: ["Official-source evidence is missing."],
      },
    });
    expect(result.run.error).toContain("품질 검증을 통과하지 못했습니다");
  });

  it("requires review when the Verification Agent breaks its JSON contract", async () => {
    const { provider, orchestrator } = fixture();
    provider.verifierResponse = "verification passed";
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "Validate the verifier contract",
    });

    const result = await orchestrator.approveWork({ runId: planned.run.id, approved: true });

    expect(result.run.status).toBe("failed");
    expect(result.run.metadata?.completionAssessment).toMatchObject({
      outcome: "needs_review",
      verification: {
        status: "invalid",
        notes: ["Verification Agent returned invalid JSON."],
      },
    });
  });

  it("does not silently use the PM model when no Verification Agent was assigned", async () => {
    const provider = new LifecycleProvider();
    const gateway = new ProviderGateway([provider]);
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
      resolveAgentModelSelection: async (role) =>
        role === "researcher" || role === "analyst"
          ? {
              agentDefinitionId: `agent:${role}`,
              agentDefinitionRevision: 1,
              agentDisplayName: `${role} Agent`,
              providerId: provider.descriptor.id,
              model: `${role}-model`,
              reasoningEffort: "auto",
            }
          : undefined,
    });
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "Use configured Agents only",
    });

    const result = await orchestrator.approveWork({ runId: planned.run.id, approved: true });

    expect(provider.callsByRole.get("verifier")).toBeUndefined();
    expect(result.run.status).toBe("failed");
    expect(result.run.metadata?.completionAssessment).toMatchObject({
      outcome: "needs_review",
      verification: { status: "unavailable" },
    });
  });

  it("fails a specialist task that returns no usable result", async () => {
    const { provider, orchestrator } = fixture();
    provider.emptySpecialistRole = "researcher";
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "Require concrete specialist output",
    });

    const result = await orchestrator.approveWork({ runId: planned.run.id, approved: true });

    expect(result.run.status).toBe("failed");
    expect(result.taskResults).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: "researcher",
        status: "failed",
        error: expect.stringContaining("no usable result"),
      }),
    ]));
    expect(result.run.metadata?.completionAssessment).toMatchObject({
      outcome: "failed",
      failedTasks: 1,
    });
  });

  it("keeps the selected model and reasoning effort throughout a Work run", async () => {
    const { provider, orchestrator } = fixture();
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "use the selected model",
      preferredProvider: "lifecycle-test",
      preferredModel: "selected-work-model",
      reasoningEffort: "high",
    });
    await orchestrator.approveWork({ runId: planned.run.id, approved: true });

    expect(provider.requests.length).toBeGreaterThan(1);
    expect(provider.requests.every((request) => request.model === "selected-work-model")).toBe(true);
    expect(provider.requests.every((request) => request.reasoningEffort === "high")).toBe(true);
    expect(planned.run.executionSnapshot).toMatchObject({
      schemaVersion: 1,
      resolutionStatus: "resolved",
      requestedProviderId: "lifecycle-test",
      requestedModel: "selected-work-model",
      requestedReasoning: "high",
      resolvedProviderId: "lifecycle-test",
      resolvedModel: "selected-work-model",
      resolvedReasoning: "high",
    });
  });

  it("uses a dedicated Planning Agent for planning and keeps Main Agent for final synthesis", async () => {
    const provider = new LifecycleProvider();
    const planningComplete = vi.fn(async (request: CompleteRequest): Promise<ModelResponse> => ({
      id: crypto.randomUUID(),
      provider: "planning-fixture",
      model: request.model ?? "planning-model",
      text: JSON.stringify({
        kind: "plan",
        summary: "dedicated planning result",
        tasks: [{
          id: "analysis",
          title: "Analyze",
          description: "Analyze the requested outcome",
          role: "analyst",
          dependsOn: [],
        }],
        question: null,
      }),
      finishReason: "stop",
      usage: {
        inputTokens: 10,
        outputTokens: 10,
        totalTokens: 20,
        estimatedCostUsd: 0,
      },
    }));
    const planningProvider: ModelProvider = {
      descriptor: {
        id: "planning-fixture",
        label: "Planning fixture",
        model: "planning-model",
        remote: false,
        costClass: 0,
        maxSensitivity: "confidential",
        capabilities: new Set(["text", "json"]),
        roles: new Set(["planner"]),
        qualityByRole: { planner: 100 },
        reasoningEfforts: { "planning-model": ["high"] },
      },
      readiness: async () => ({
        id: "planning-fixture",
        configured: true,
        ready: true,
      }),
      complete: planningComplete,
    };
    const gateway = new ProviderGateway([provider, planningProvider]);
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
    });
    const mainAgentSelection = {
      agentDefinitionId: "agent:main:v1",
      agentDefinitionRevision: 1,
      agentDisplayName: "Main Agent",
      providerId: provider.descriptor.id,
      model: "selected-work-model",
      reasoningEffort: "high" as const,
      toolAllowlist: [],
      managedToolIds: [],
      timeoutMs: 60_000,
    };
    const plannerAgentSelection = {
      agentDefinitionId: "agent:planner:v3",
      agentDefinitionRevision: 3,
      agentDisplayName: "Planning Agent",
      providerId: planningProvider.descriptor.id,
      model: "planning-model",
      reasoningEffort: "high" as const,
      toolAllowlist: [],
      managedToolIds: [],
      timeoutMs: 30_000,
    };

    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "Use a dedicated planner",
      preferredProvider: provider.descriptor.id,
      preferredModel: "selected-work-model",
      reasoningEffort: "high",
      agentDefinitionId: mainAgentSelection.agentDefinitionId,
      agentDefinitionRevision: mainAgentSelection.agentDefinitionRevision,
      agentDisplayName: mainAgentSelection.agentDisplayName,
      mainAgentSelection,
      plannerAgentSelection,
    });
    const completed = await orchestrator.approveWork({
      runId: planned.run.id,
      approved: true,
    });

    expect(planningComplete).toHaveBeenCalledTimes(1);
    expect(planningComplete.mock.calls[0]?.[0]).toMatchObject({
      role: "planner",
      model: "planning-model",
      reasoningEffort: "high",
    });
    expect(provider.callsByRole.get("planner")).toBeUndefined();
    expect(provider.callsByRole.get("synthesizer")).toBe(1);
    expect(completed.run.metadata).toMatchObject({
      mainAgentAssignment: {
        agentDefinitionId: "agent:main:v1",
        providerId: "lifecycle-test",
        model: "selected-work-model",
      },
      plannerAgentAssignment: {
        agentDefinitionId: "agent:planner:v3",
        providerId: "planning-fixture",
        model: "planning-model",
      },
    });
  });

  it("creates a project Work and delegates specialist roles to configured Agent models", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-project-agent-work-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const project = await store.createProject({
        name: "Customer briefing",
        description: "Prepare an evidence-based briefing",
        instructions: "Separate verified facts from assumptions.",
        sensitivity: "internal",
      });
      const thread = await store.createThread({ projectId: project.id, mode: "work" });
      await store.appendMessage({
        threadId: thread.id,
        role: "user",
        content: "The audience is the executive team.",
        status: "completed",
      });
      const provider = new LifecycleProvider();
      const gateway = new ProviderGateway([provider]);
      let specialistModelGeneration = "planned";
      const orchestrator = new AriOrchestrator({
        gateway,
        router: new DeterministicModelRouter(gateway, "balanced"),
        persistence: createStorePersistence(store),
        resolveAgentModelSelection: async (role) =>
          role === "researcher" || role === "analyst" || role === "verifier"
            ? {
                agentDefinitionId: `agent:${role}:v1`,
                agentDefinitionRevision: 1,
                agentDisplayName: `${role} Agent`,
                providerId: provider.descriptor.id,
                model: `${specialistModelGeneration}-${role}-model`,
                reasoningEffort: "auto",
                toolAllowlist: role === "researcher" ? ["web-search"] : [],
              }
            : undefined,
      });

      const planned = await orchestrator.planWork({
        projectId: project.id,
        threadId: thread.id,
        objective: "Create the briefing",
        preferredProvider: provider.descriptor.id,
        preferredModel: "selected-work-model",
        reasoningEffort: "high",
      });
      const assignedBeforeApproval = await store.listRunTasks(planned.run.id);
      expect((await store.getRun(planned.run.id))?.metadata?.verificationAssignment)
        .toMatchObject({
          status: "assigned",
          agentDisplayName: "verifier Agent",
          model: "planned-verifier-model",
        });
      expect(assignedBeforeApproval).toEqual(expect.arrayContaining([
        expect.objectContaining({
          role: "researcher",
          status: "pending",
          agent: "researcher Agent",
          agentDefinitionId: "agent:researcher:v1",
          agentDefinitionRevision: 1,
          provider: provider.descriptor.id,
          model: "planned-researcher-model",
          reasoningEffort: "auto",
          metadata: expect.objectContaining({ toolGrant: ["web-search"] }),
        }),
        expect.objectContaining({
          role: "analyst",
          status: "pending",
          agent: "analyst Agent",
          model: "planned-analyst-model",
        }),
      ]));
      specialistModelGeneration = "changed-after-plan";
      const completed = await orchestrator.approveWork({
        runId: planned.run.id,
        approved: true,
      });

      expect(completed.run.status).toBe("completed");
      expect(completed.taskResults).toEqual(expect.arrayContaining([
        expect.objectContaining({
          role: "researcher",
          agent: "researcher Agent",
          model: "planned-researcher-model",
        }),
        expect.objectContaining({
          role: "analyst",
          agent: "analyst Agent",
          model: "planned-analyst-model",
        }),
      ]));
      const roleModels = provider.requests.map((request) => ({
        role: request.role,
        model: request.model,
      }));
      expect(roleModels).toEqual(expect.arrayContaining([
        { role: "planner", model: "selected-work-model" },
        { role: "researcher", model: "planned-researcher-model" },
        { role: "analyst", model: "planned-analyst-model" },
        { role: "verifier", model: "planned-verifier-model" },
        { role: "synthesizer", model: "selected-work-model" },
      ]));
      expect(JSON.stringify(provider.requests[0]?.messages)).toContain(
        "Separate verified facts from assumptions.",
      );
      expect(JSON.stringify(provider.requests[0]?.messages)).toContain(
        "The audience is the executive team.",
      );
      const tasks = await store.listRunTasks(planned.run.id);
      expect(tasks.map((task) => task.agent)).toEqual([
        "researcher Agent",
        "analyst Agent",
      ]);
      expect(tasks.map((task) => task.agentDefinitionId)).toEqual([
        "agent:researcher:v1",
        "agent:analyst:v1",
      ]);
      const researchTask = tasks.find((task) => task.role === "researcher");
      expect(researchTask?.metadata).toMatchObject({
        toolGrant: ["web-search"],
        evidence: [{
          kind: "web-search",
          status: "completed",
          sources: [{ url: "https://cesium.com/blog/releases/", domain: "cesium.com" }],
        }],
        executionSnapshot: expect.objectContaining({ toolGrant: ["web-search"] }),
      });
      expect(provider.requests.find((request) => request.role === "researcher")?.toolAllowlist)
        .toEqual(["web-search"]);
      expect((await store.listMessages(thread.id)).at(-1)).toMatchObject({
        role: "assistant",
        status: "completed",
        runId: planned.run.id,
        content: "final synthesized result",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("routes a captured Codex specialist revision through the Host Work executor", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-host-work-route-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const project = await store.createProject({
        name: "Host research",
        description: "Research through Agent Host",
        instructions: "Use evidence.",
        sensitivity: "public",
      });
      const thread = await store.createThread({ projectId: project.id, mode: "work" });
      const provider = new LifecycleProvider();
      provider.plannerResponseOverride = JSON.stringify({
        summary: "host research",
        tasks: [{
          id: "research",
          title: "Research",
          description: "Research official sources",
          role: "researcher",
          dependsOn: [],
        }, {
          id: "verify-research",
          title: "Verify research",
          description: "Verify the exact research artifact",
          role: "verifier",
          dependsOn: ["research"],
        }],
      });
      const gateway = new ProviderGateway([provider]);
      const hostCalls: Array<{ taskId: string; prompt: string; model: string }> = [];
      const runtimeExecution = {
        runtimeKind: "codex-cli" as const,
        runtimeProfileId: "runtime:user:codex",
        runtimeProfileRevision: 2,
        modelProfileId: "model:user:terra",
        modelProfileRevision: 3,
        workspaceBindingId: "workspace:managed:test",
        workspaceBindingRevision: 1,
        permissionPolicyId: "policy:default:ask",
        permissionPolicyHash: "a".repeat(64),
        agentDefinitionId: "agent:researcher:v1",
        agentDefinitionRevision: 4,
        providerId: provider.descriptor.id,
        requestedModel: "selected-work-model",
        resolvedModel: "selected-work-model",
        requestedReasoning: "high" as const,
        resolvedReasoning: "high" as const,
        toolGrant: ["web-search"] as const,
      };
      const orchestrator = new AriOrchestrator({
        gateway,
        router: new DeterministicModelRouter(gateway, "balanced"),
        persistence: createStorePersistence(store),
        resolveAgentModelSelection: async (role) => ({
          agentDefinitionId: `agent:${role}:v1`,
          agentDefinitionRevision: role === "researcher" ? 4 : 1,
          agentDisplayName: `${role} Agent`,
          providerId: provider.descriptor.id,
          model: "selected-work-model",
          reasoningEffort: "high",
          toolAllowlist: role === "researcher" ? ["web-search"] : [],
          ...(role === "researcher" ? { runtimeExecution } : {}),
        }),
        executeWorkRuntime: async ({ request, selection, context }) => {
          hostCalls.push({
            taskId: context.taskId,
            prompt: request.messages.at(-1)?.content ?? "",
            model: selection.resolvedModel,
          });
          return {
            id: "work:host-session",
            provider: selection.providerId,
            model: selection.resolvedModel,
            text: "Host-owned research result",
            finishReason: "stop",
            usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60, estimatedCostUsd: 0 },
            usageSource: "cli_reported",
            costSource: "unavailable",
            evidence: [{
              kind: "web-search",
              status: "completed",
              sources: [{ url: "https://example.com/research", domain: "example.com" }],
            }],
            worktreeResult: {
              attemptId: "attempt-host-work",
              branchName: "ari/project/run/task/attempt-host-work",
              baseSha: "b".repeat(40),
              commitSha: "c".repeat(40),
              artifacts: [{
                artifactId: "artifact-host-work",
                path: "docs/result.md",
                contentSha256: "d".repeat(64),
                byteCount: 12,
                mediaType: "text/markdown; charset=utf-8",
              }],
            },
            runtimeSession: { sessionId: "work:host-session", generation: 1, state: "completed" },
          };
        },
        loadWorktreeEvidence: async ({ worktreeResult }) => ({
          status: "verified",
          attemptId: worktreeResult.attemptId,
          commitSha: worktreeResult.commitSha,
          artifacts: worktreeResult.artifacts.map((artifact) => ({
            path: artifact.path,
            contentSha256: artifact.contentSha256,
            byteCount: artifact.byteCount,
            integrity: "verified",
            content: "# Host-verified artifact marker\n",
          })),
        }),
      });

      const planned = await orchestrator.planWork({
        projectId: project.id,
        threadId: thread.id,
        objective: "Research this topic",
        preferredProvider: provider.descriptor.id,
        preferredModel: "selected-work-model",
        reasoningEffort: "high",
      });
      await orchestrator.approveWork({ runId: planned.run.id, approved: true });

      expect(hostCalls).toHaveLength(1);
      expect(hostCalls[0]).toMatchObject({ model: "selected-work-model" });
      expect(hostCalls[0]?.prompt).toContain("Research this topic");
      expect(provider.requests.filter((request) => request.role === "researcher")).toHaveLength(0);
      const task = (await store.listRunTasks(planned.run.id))[0];
      expect(task.metadata).toMatchObject({
        toolGrant: ["web-search"],
        runtimeExecution: expect.objectContaining({
          runtimeProfileId: "runtime:user:codex",
          modelProfileRevision: 3,
        }),
        runtimeSession: { sessionId: "work:host-session", generation: 1, state: "completed" },
        evidence: [{
          kind: "web-search",
          status: "completed",
          sources: [{ url: "https://example.com/research", domain: "example.com" }],
        }],
        worktreeResult: expect.objectContaining({
          attemptId: "attempt-host-work",
          commitSha: "c".repeat(40),
          artifacts: [expect.objectContaining({
            path: "docs/result.md",
          })],
        }),
        deploymentEvidenceReceipt: expect.objectContaining({
          schemaVersion: 1,
          authority: "ari-managed-workspace-readback-v1",
          status: "verified",
          commitment: {
            algorithm: "sha256",
            value: expect.stringMatching(/^[a-f0-9]{64}$/u),
          },
        }),
      });
      expect(JSON.stringify(task.metadata?.deploymentEvidenceReceipt))
        .not.toContain("Host-verified artifact marker");
      const verifierRequests = provider.requests.filter(
        (request) => request.role === "verifier",
      );
      expect(verifierRequests).toHaveLength(2);
      for (const verifierRequest of verifierRequests) {
        expect(JSON.stringify(verifierRequest.messages)).toContain(
          "attempt-host-work",
        );
        expect(JSON.stringify(verifierRequest.messages)).toContain(
          "docs/result.md",
        );
        expect(JSON.stringify(verifierRequest.messages)).toContain(
          "# Host-verified artifact marker",
        );
      }
      expect(JSON.stringify(verifierRequests.at(-1)?.messages)).toContain(
        "worktrees/attempts/<attemptId>/<artifact.path>",
      );
      expect(JSON.stringify(verifierRequests.at(-1)?.messages)).toContain(
        "worktreeEvidence with status 'verified'",
      );
      expect(JSON.stringify(verifierRequests.at(-1)?.messages)).toContain(
        "do not equate a correctly disclosed unverified external condition with Work failure",
      );
      expect(JSON.stringify(verifierRequests.at(-1)?.messages)).toContain(
        "cannot embed its own final commit or content hash without a self-reference problem",
      );
      const usage = await store.listUsage();
      expect(usage).toEqual(expect.arrayContaining([
        expect.objectContaining({
          taskId: task.id,
          provider: provider.descriptor.id,
          model: "selected-work-model",
          totalTokens: 60,
          source: "cli_reported",
        }),
      ]));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("cancels a rejected plan without invoking specialists", async () => {
    const { provider, orchestrator } = fixture();
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "reject this",
    });
    const rejected = await orchestrator.approveWork({
      runId: planned.run.id,
      approved: false,
      feedback: "Needs revision",
    });
    expect(rejected.run.status).toBe("cancelled");
    expect(provider.maxActiveSpecialists).toBe(0);
  });

  it("fails closed when a specialist returns an unexecuted tool-call transcript", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-unexecuted-tool-call-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const [project] = await store.listProjects();
      const thread = await store.createThread({ projectId: project.id, mode: "work" });
      const provider = new LifecycleProvider();
      provider.specialistResponseOverride.researcher = [
        "I will inspect the workspace.",
        "<function_calls>",
        '<invoke name="shell"><parameter name="command">pwd && ls</parameter></invoke>',
        "</function_calls>",
      ].join("\n");
      const gateway = new ProviderGateway([provider]);
      const orchestrator = new AriOrchestrator({
        gateway,
        router: new DeterministicModelRouter(gateway, "balanced"),
        persistence: createStorePersistence(store),
      });
      const planned = await orchestrator.planWork({
        projectId: project.id,
        threadId: thread.id,
        objective: "Inspect the workspace",
      });

      const completed = await orchestrator.approveWork({
        runId: planned.run.id,
        approved: true,
      });
      const tasks = await store.listRunTasks(planned.run.id);
      const research = tasks.find((task) => task.role === "researcher");

      expect(completed.run.status).toBe("failed");
      expect(research).toMatchObject({
        status: "failed",
        error: expect.stringContaining("unexecuted tool-call transcript"),
      });
      expect(research?.result).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails planning instead of silently impersonating a missing configured specialist Agent", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-missing-specialist-agent-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const [project] = await store.listProjects();
      const thread = await store.createThread({ projectId: project.id, mode: "work" });
      const provider = new LifecycleProvider();
      const gateway = new ProviderGateway([provider]);
      const orchestrator = new AriOrchestrator({
        gateway,
        router: new DeterministicModelRouter(gateway, "balanced"),
        persistence: createStorePersistence(store),
        resolveAgentModelSelection: async () => undefined,
      });

      await expect(orchestrator.planWork({
        projectId: project.id,
        threadId: thread.id,
        objective: "Research this with the configured Research Agent",
        preferredProvider: provider.descriptor.id,
        preferredModel: "selected-work-model",
      })).rejects.toThrow("No enabled 'researcher' Agent");

      expect(await store.listRuns({ threadId: thread.id })).toEqual([
        expect.objectContaining({
          status: "failed",
          error: expect.stringContaining("No enabled 'researcher' Agent"),
        }),
      ]);
      expect(await store.listRunTasks((await store.listRuns({ threadId: thread.id }))[0]!.id))
        .toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("revises an unapproved Work plan without auto-executing it", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-orchestrator-revise-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const [project] = await store.listProjects();
      const thread = await store.createThread({ projectId: project.id, mode: "work" });
      const provider = new LifecycleProvider();
      const gateway = new ProviderGateway([provider]);
      const orchestrator = new AriOrchestrator({
        gateway,
        router: new DeterministicModelRouter(gateway, "balanced"),
        persistence: createStorePersistence(store),
      });
      const planned = await orchestrator.planWork({
        projectId: project.id,
        threadId: thread.id,
        objective: "revise this plan",
      });
      const revised = await orchestrator.reviseWork({ runId: planned.run.id, feedback: "Use a smaller plan" });
      const tasks = await store.listRunTasks(planned.run.id);
      const events = await store.listRunEvents(planned.run.id);

      expect(revised.run.status).toBe("awaiting_approval");
      expect(revised.plan.summary).toBe("revised test plan");
      expect(revised.run.metadata?.planRevision).toBe(1);
      expect(tasks.filter((task) => task.status === "cancelled")).toHaveLength(2);
      expect(tasks.filter((task) => task.status === "pending")).toHaveLength(1);
      expect(tasks.filter((task) => task.status === "cancelled").map((task) => task.metadata?.planRevision))
        .toEqual([0, 0]);
      expect(tasks.filter((task) => task.status === "pending").map((task) => task.metadata?.planRevision))
        .toEqual([1]);
      expect(events.map((event) => event.type)).toEqual(
        expect.arrayContaining(["run.plan_revision_requested", "run.plan_revised"]),
      );
      expect(provider.maxActiveSpecialists).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps the original plan when replanning fails", async () => {
    const { provider, orchestrator } = fixture();
    const planned = await orchestrator.planWork({ projectId: "project", threadId: "thread", objective: "fail revision" });
    provider.failNextPlanner = true;

    await expect(orchestrator.reviseWork({ runId: planned.run.id, feedback: "try again" })).rejects.toThrow(
      "planner revision failed",
    );
    const approved = await orchestrator.approveWork({ runId: planned.run.id, approved: true });

    expect(approved.run.status).toBe("completed");
    expect(approved.taskResults).toHaveLength(2);
  });

  it("deduplicates concurrent approval requests for the same Work", async () => {
    const { provider, orchestrator } = fixture();
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "approve once",
    });
    const [first, second] = await Promise.all([
      orchestrator.approveWork({ runId: planned.run.id, approved: true }),
      orchestrator.approveWork({ runId: planned.run.id, approved: true }),
    ]);
    expect(first.run.id).toBe(second.run.id);
    expect(provider.callsByRole.get("researcher")).toBe(1);
    expect(provider.callsByRole.get("analyst")).toBe(1);
    expect(provider.callsByRole.get("synthesizer")).toBe(1);
  });

  it("resumes an approved plan from the JSON store in a fresh orchestrator", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-orchestrator-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const project = (await store.listProjects())[0];
      const thread = await store.createThread({
        projectId: project.id,
        mode: "work",
        title: "Persistent Work",
      });
      const provider = new LifecycleProvider();
      const gateway = new ProviderGateway([provider]);
      const router = new DeterministicModelRouter(gateway, "balanced");
      const first = new AriOrchestrator({
        gateway,
        router,
        persistence: createStorePersistence(store),
      });
      const planned = await first.planWork({
        projectId: project.id,
        threadId: thread.id,
        objective: "persist and resume",
        sensitivity: "internal",
      });

      const resumed = new AriOrchestrator({
        gateway,
        router,
        persistence: createStorePersistence(store),
      });
      const result = await resumed.approveWork({
        runId: planned.run.id,
        approved: true,
      });
      const snapshot = await store.snapshot();

      expect(result.run.status).toBe("completed");
      expect(snapshot.runs.find((run) => run.id === planned.run.id)?.status).toBe(
        "completed",
      );
      expect(snapshot.runTasks.filter((task) => task.runId === planned.run.id)).toHaveLength(
        2,
      );
      expect(snapshot.runEvents.some((event) => event.type === "run.approved")).toBe(
        true,
      );
      expect(snapshot.usageEntries.length).toBeGreaterThanOrEqual(5);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("work completion evidence", () => {
  it("requires a completed safe source for every granted Web Search task", () => {
    const assessment = orchestratorInternals.assessWorkCompletion(
      { metadata: { planOrigin: "model" } } as never,
      [{
        taskId: "research",
        role: "researcher",
        status: "completed",
        toolGrant: ["web-search"],
        text: "unsupported research result",
      }],
      { status: "passed", ok: true, notes: [] },
    );

    expect(assessment.outcome).toBe("needs_review");
    expect(assessment.notes).toContain(
      "1개 Web Search 작업에 검증 가능한 출처 증거가 없습니다.",
    );
  });
});

describe("plan validation", () => {
  it("rejects cyclic dependencies before execution", () => {
    expect(() =>
      orchestratorInternals.validatePlan({
        summary: "cycle",
        tasks: [
          {
            id: "a",
            title: "A",
            description: "A",
            role: "analyst",
            dependsOn: ["b"],
          },
          {
            id: "b",
            title: "B",
            description: "B",
            role: "researcher",
            dependsOn: ["a"],
          },
        ],
      }),
    ).toThrow(/cycle/i);
  });
});
