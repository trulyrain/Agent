import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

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
} from "./orchestrator";
import { DeterministicModelRouter } from "./router";
import { AriJsonStore } from "./store";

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
  requests: CompleteRequest[] = [];

  async readiness(): Promise<ProviderReadiness> {
    return { id: this.descriptor.id, configured: true, ready: true };
  }

  async complete(request: CompleteRequest): Promise<ModelResponse> {
    this.requests.push(request);
    this.callsByRole.set(request.role, (this.callsByRole.get(request.role) ?? 0) + 1);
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
    };
  }

  private async text(role: Role): Promise<string> {
    if (role === "planner") {
      this.plannerCalls += 1;
      if (this.failNextPlanner) throw new Error("planner revision failed");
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
    if (role === "researcher" || role === "analyst" || role === "coder") {
      this.activeSpecialists += 1;
      this.maxActiveSpecialists = Math.max(
        this.maxActiveSpecialists,
        this.activeSpecialists,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      this.activeSpecialists -= 1;
      return `${role} result`;
    }
    if (role === "verifier") return JSON.stringify({ ok: true, notes: [] });
    if (role === "synthesizer") return "final synthesized result";
    return "chat answer";
  }
}

function fixture() {
  const provider = new LifecycleProvider();
  const gateway = new ProviderGateway([provider]);
  const router = new DeterministicModelRouter(gateway, "balanced");
  const orchestrator = new AriOrchestrator({ gateway, router, maxParallel: 3 });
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

  it("waits for approval then runs independent specialists in parallel", async () => {
    const { provider, orchestrator } = fixture();
    const planned = await orchestrator.planWork({
      projectId: "project",
      threadId: "thread",
      objective: "test the lifecycle",
      sensitivity: "confidential",
    });
    expect(planned.run.status).toBe("awaiting_approval");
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
