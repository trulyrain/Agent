import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { durableTaskId } from "@/agent-host/orchestration/durable-work-graph";
import { scheduledWorkPlan } from "@/agent-host/orchestration/scheduled-work-contract";
import { assistantSchedulePolicySnapshotHash } from "@/agent-host/schedules/assistant-schedule-policy";
import type { AssistantScheduleComposition } from "@/agent-host/schedules/assistant-schedule-protocol";
import type { ModelResponse, ProviderReadiness, Role } from "@/core/types";
import {
  AriOrchestrator,
  createStorePersistence,
  type DurableWorkCoordinator,
  type WorkAgentModelSelection,
  WORK_EXECUTION_INTERRUPTED_ABORT_REASON,
} from "./orchestrator";
import {
  ALL_ROLES,
  ProviderGateway,
  type CompleteRequest,
  type ModelProvider,
  type ProviderDescriptor,
} from "./providers";
import { DeterministicModelRouter } from "./router";
import { AriJsonStore } from "./store";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) =>
    rm(root, { recursive: true, force: true })));
});

describe("precomposed scheduled Work adoption", () => {
  it("executes the exact frozen graph once without recreating its Host plan", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ari-scheduled-orchestrator-"));
    roots.push(root);
    const store = new AriJsonStore({ dataDir: root });
    await store.initialize();
    const project = await store.createProject({
      name: "Scheduled integration",
      description: "",
      instructions: "",
      sensitivity: "internal",
    });
    const thread = await store.createThread({
      projectId: project.id,
      mode: "work",
    });
    const provider = new ScheduledProvider();
    const gateway = new ProviderGateway([provider]);
    const lifecycle = lifecycleCoordinator();
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
      persistence: createStorePersistence(store),
      durableWorkCoordinator: lifecycle.coordinator,
      finalizeScheduledWorkProjection: (input) =>
        store.finalizeScheduledWorkProjection(input),
    });
    const composition = scheduledComposition();
    const plan = scheduledWorkPlan(composition, "Scheduled Work schedule:test");
    const runId = `scheduled-run:${"1".repeat(48)}`;
    const researcher = selection("researcher", provider.descriptor.id);
    const verifier = selection("verifier", provider.descriptor.id);
    const main = selection("main", provider.descriptor.id);
    const projected = await store.beginScheduledWorkProjection({
      runId,
      sourceJobId: "source-job:test-one",
      scheduleId: "schedule:test-one",
      scheduleVersion: 1,
      projectId: project.id,
      threadId: thread.id,
      request: {
        content: "Research the release.",
        sha256: "4f8571a62c28d8ae6caba3b3898365433d386337d8cda4435f1dec1e2f3a9a9a",
        byteCount: 21,
      },
      composition,
      scheduledFor: "2026-08-05T00:00:00.000Z",
      composedAt: "2026-08-05T00:00:01.000Z",
      plan,
      tasks: [{
        id: durableTaskId(runId, plan.tasks[0]!.id),
        planTaskId: plan.tasks[0]!.id,
        title: plan.tasks[0]!.title,
        description: plan.tasks[0]!.description,
        role: "researcher",
        dependsOn: [],
        agent: researcher.agentDisplayName,
        provider: researcher.providerId,
        model: researcher.model,
        binding: composition.assignments.find((item) => item.role === "researcher")!,
      }],
    });
    const input = {
      run: projected.run,
      sourceJobId: "source-job:test-one",
      projectionHash: projected.projectionHash,
      storedTasks: projected.tasks,
      taskAgentSelections: new Map([[plan.tasks[0]!.id, researcher]]),
      verifierAgentSelection: verifier,
      mainAgentSelection: main,
      policy: "balanced" as const,
    };

    const [first, second] = await Promise.all([
      orchestrator.executePrecomposedScheduledWork(input),
      orchestrator.executePrecomposedScheduledWork(input),
    ]);

    expect(first.run.status).toBe("completed");
    expect(second.run.id).toBe(first.run.id);
    expect(provider.calls).toEqual(["researcher", "verifier", "synthesizer"]);
    expect(lifecycle.createRun).not.toHaveBeenCalled();
    expect(lifecycle.proposePlan).not.toHaveBeenCalled();
    expect(lifecycle.approvePlan).not.toHaveBeenCalled();
    expect(lifecycle.reserve).toHaveBeenCalledTimes(3);
    expect(lifecycle.completeRun).toHaveBeenCalledTimes(1);
    expect((await store.getRun(runId))?.result).toBe("scheduled final result");

    const interruptedRunId = `scheduled-run:${"2".repeat(48)}`;
    const interruptedProjection = await store.beginScheduledWorkProjection({
      runId: interruptedRunId,
      sourceJobId: "source-job:test-interrupted",
      scheduleId: "schedule:test-interrupted",
      scheduleVersion: 1,
      projectId: project.id,
      threadId: thread.id,
      request: {
        content: "Research the release.",
        sha256: "4f8571a62c28d8ae6caba3b3898365433d386337d8cda4435f1dec1e2f3a9a9a",
        byteCount: 21,
      },
      composition,
      scheduledFor: "2026-08-05T01:00:00.000Z",
      composedAt: "2026-08-05T01:00:01.000Z",
      plan,
      tasks: [{
        id: durableTaskId(interruptedRunId, plan.tasks[0]!.id),
        planTaskId: plan.tasks[0]!.id,
        title: plan.tasks[0]!.title,
        description: plan.tasks[0]!.description,
        role: "researcher",
        dependsOn: [],
        agent: researcher.agentDisplayName,
        provider: researcher.providerId,
        model: researcher.model,
        binding: composition.assignments.find((item) => item.role === "researcher")!,
      }],
    });
    const interrupted = new AbortController();
    interrupted.abort(WORK_EXECUTION_INTERRUPTED_ABORT_REASON);
    await expect(orchestrator.executePrecomposedScheduledWork({
      ...input,
      run: interruptedProjection.run,
      sourceJobId: "source-job:test-interrupted",
      projectionHash: interruptedProjection.projectionHash,
      storedTasks: interruptedProjection.tasks,
      signal: interrupted.signal,
    })).rejects.toThrow("cancelled");
    expect((await store.getRun(interruptedRunId))?.status).toBe("interrupted");
    expect(lifecycle.coordinator.failRun).toHaveBeenCalledWith(
      interruptedRunId,
      expect.any(Error),
    );
    expect(lifecycle.coordinator.cancelRun).not.toHaveBeenCalled();
  });
});

class ScheduledProvider implements ModelProvider {
  calls: Role[] = [];
  readonly descriptor: ProviderDescriptor = {
    id: "scheduled-provider",
    label: "Scheduled provider",
    model: "scheduled-model",
    remote: false,
    costClass: 0,
    maxSensitivity: "confidential",
    capabilities: new Set(["text", "json", "workspace"]),
    roles: new Set(ALL_ROLES),
    qualityByRole: Object.fromEntries(ALL_ROLES.map((role) => [role, 100])),
    reasoningEfforts: { "scheduled-model": ["medium"] },
  };

  async readiness(): Promise<ProviderReadiness> {
    return { id: this.descriptor.id, configured: true, ready: true };
  }

  async complete(request: CompleteRequest): Promise<ModelResponse> {
    this.calls.push(request.role);
    const text = request.role === "verifier"
      ? JSON.stringify({ ok: true, notes: [] })
      : request.role === "synthesizer"
        ? "scheduled final result"
        : "scheduled research result";
    return {
      id: crypto.randomUUID(),
      provider: this.descriptor.id,
      model: request.model ?? this.descriptor.model,
      text,
      finishReason: "stop",
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        estimatedCostUsd: 0,
      },
      usageSource: "provider_reported",
      costSource: "provider_reported",
    };
  }
}

function lifecycleCoordinator() {
  let attempt = 0;
  const createRun = vi.fn();
  const proposePlan = vi.fn();
  const approvePlan = vi.fn();
  const reserve = vi.fn(async () => {
    attempt += 1;
    return {
      attemptId: `attempt-${attempt}`,
      dispatchId: `dispatch:${attempt}`,
      schedulerEpoch: 1,
    };
  });
  const completeRun = vi.fn();
  const coordinator: DurableWorkCoordinator = {
    createRun,
    proposePlan,
    approvePlan,
    openClarification: vi.fn(),
    resolveClarification: vi.fn(),
    reserve,
    complete: vi.fn(),
    fail: vi.fn(),
    completeRun,
    failRun: vi.fn(),
    cancelRun: vi.fn(),
  };
  return { coordinator, createRun, proposePlan, approvePlan, reserve, completeRun };
}

function selection(
  role: "main" | "researcher" | "verifier",
  providerId: string,
): WorkAgentModelSelection {
  return {
    agentDefinitionId: `agent:${role}`,
    agentDefinitionRevision: 1,
    agentDisplayName: `${role} Agent`,
    providerId,
    model: "scheduled-model",
    reasoningEffort: "medium",
    modelProfileId: `model:${role}`,
    modelProfileRevision: 1,
    ownerProfileId: providerId,
    ownerProfileRevision: 1,
    capabilities: ["text", "json"],
    reasoningEfforts: ["auto", "medium"],
    maxSensitivity: "confidential",
    local: true,
    toolAllowlist: [],
    managedToolIds: [],
    fallbackPolicy: "none",
    permissionPolicyId: `policy:${role}`,
    concurrency: 1,
    timeoutMs: 30_000,
    retryLimit: 0,
    packageBinding: {
      packageId: `package:${role}`,
      version: "1.0.0",
      digestSha256: digestFor(role),
      publisherId: "publisher:local",
    },
  };
}

function scheduledComposition(): AssistantScheduleComposition {
  const binding = (role: "main" | "verifier" | "researcher") => ({
    role,
    agentDefinitionId: `agent:${role}`,
    agentDefinitionRevision: 1,
    packageId: `package:${role}`,
    packageCatalogVersion: 3,
    packageDigestSha256: digestFor(role),
    providerConnectionId: "scheduled-provider",
    providerConnectionRevision: 1,
    modelProfileId: `model:${role}`,
    modelProfileRevision: 1,
    reasoningEffort: "medium" as const,
    permissionPolicyId: `policy:${role}`,
    permissionPolicyHash: "9".repeat(64),
  });
  const composition: AssistantScheduleComposition = {
    schemaVersion: 1,
    snapshotId: "snapshot:test-one",
    policySnapshotHash: "0".repeat(64),
    routingPolicy: "balanced",
    assignments: [binding("researcher"), binding("verifier"), binding("main")],
    capturedAt: "2026-08-05T00:00:00.000Z",
  };
  composition.policySnapshotHash = assistantSchedulePolicySnapshotHash(composition);
  return composition;
}

function digestFor(role: string): string {
  return ({ main: "a", verifier: "b", researcher: "c" } as Record<string, string>)[role]!.repeat(64);
}
