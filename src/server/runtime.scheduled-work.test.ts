import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { sha256 } from "@/agent-host/canonical";
import { durableTaskId } from "@/agent-host/orchestration/durable-work-graph";
import { scheduledWorkPlan } from "@/agent-host/orchestration/scheduled-work-contract";
import { assistantSchedulePolicySnapshotHash } from "@/agent-host/schedules/assistant-schedule-policy";
import type {
  AssistantScheduleComposition,
  AssistantScheduleExecutionJob,
} from "@/agent-host/schedules/assistant-schedule-protocol";
import type { AgentHostClient } from "./agent-host/client";
import { scheduledBindingPermissionPolicyHash } from "./agent-host/scheduled-binding-policy";
import { DemoProvider, ProviderGateway, type CompleteRequest } from "./providers";
import { AriRuntime, type ResolvedAgentModelSelection } from "./runtime";
import { MemorySecretStore } from "./secrets/store";
import { AriJsonStore } from "./store";
import { RegistryService } from "./registry/service";
import type { DurableWorkCoordinator } from "./orchestrator";

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) =>
    rm(root, { recursive: true, force: true })));
});

describe("AriRuntime scheduled Work callback", () => {
  it("prevalidates all frozen assignments and does not repeat Provider calls on replay", { timeout: 30_000 }, async () => {
    vi.stubEnv("ARI_DEMO_MODE", "true");
    const root = await mkdtemp(path.join(os.tmpdir(), "ari-runtime-scheduled-"));
    roots.push(root);
    const store = new AriJsonStore({
      dataDir: root,
      registryEnvironment: { ARI_DEMO_MODE: "true" },
    });
    await store.initialize();
    const service = new RegistryService(store);
    const packageRecords = await Promise.all([
      packagedAgent(service, "researcher", "1"),
      packagedAgent(service, "tester", "2"),
      packagedAgent(service, "architect", "3"),
      packagedAgent(service, "usage-monitor", "4"),
      packagedAgent(service, "deployer", "7"),
      packagedAgent(service, "verifier", "5"),
      packagedAgent(service, "main", "6"),
    ]);
    const catalogs = packageRecords.map(({ agent, role, digest }) => ({
      schemaVersion: 1 as const,
      packageId: `ari.scheduled.${role}`,
      catalogVersion: 3,
      defaultDigestSha256: digest,
      updatedAt: "2026-08-05T00:00:00.000Z",
      versions: [{
        schemaVersion: 1 as const,
        packageId: `ari.scheduled.${role}`,
        version: "1.0.0",
        digestSha256: digest,
        publisherId: "publisher:local",
        sourceKind: "local-folder" as const,
        agentDefinitionId: agent.id,
        agentDefinitionRevision: agent.revision,
        instructionsSha256: digest,
        instructionsBlobRef: `blobs/sha256/${digest.slice(0, 2)}/${digest}`,
        declaredRisk: "R0" as const,
        workspaceAccess: "read" as const,
        requestedTools: [],
        requestedRuntimeCapabilities: ["chat"],
        evaluation: {
          status: "passed" as const,
          evaluationId: `evaluation:${role}`,
          resultDigestSha256: "a".repeat(64),
          evaluatedAt: "2026-08-05T00:00:00.000Z",
        },
        approvalId: "11111111-1111-4111-8111-111111111111",
        publishedAt: "2026-08-05T00:00:00.000Z",
        status: "published" as const,
      }],
    }));
    const host = {
      listAgentPackages: async () => ({ catalogs }),
      getAgentPackage: async (packageId: string) => ({
        catalog: catalogs.find((item) => item.packageId === packageId),
      }),
      claimScheduledExecutions: async () => ({
        consumerId: "ari-web-scheduled-work-v1",
        executions: [],
      }),
      orchestrationCommand: async () => ({}),
      orchestrationSnapshot: async () => ({}),
    } as unknown as AgentHostClient;
    let attempt = 0;
    const durableStates = new Map<string, string>();
    const completeRunFailures = new Map<string, number>();
    let cancelObservedStatus: string | undefined;
    let cancelObservedTerminal = false;
    const coordinator: DurableWorkCoordinator = {
      validatePrecomposedRun: vi.fn(),
      durableRunState: vi.fn(async (runId: string) =>
        durableStates.get(runId) ?? "completed"),
      createRun: vi.fn(),
      proposePlan: vi.fn(),
      openClarification: vi.fn(),
      resolveClarification: vi.fn(),
      approvePlan: vi.fn(),
      reserve: vi.fn(async () => ({
        attemptId: `attempt-${++attempt}`,
        dispatchId: `dispatch:${attempt}`,
        schedulerEpoch: 1,
      })),
      complete: vi.fn(),
      fail: vi.fn(),
      completeRun: vi.fn(async (runId: string) => {
        const remaining = completeRunFailures.get(runId) ?? 0;
        if (remaining > 0) {
          completeRunFailures.set(runId, remaining - 1);
          throw new Error("temporary Host settlement failure");
        }
        durableStates.set(runId, "completed");
      }),
      failRun: vi.fn(),
      cancelRun: vi.fn(async (runId: string) => {
        const current = await store.getRun(runId);
        cancelObservedStatus = current?.status;
        cancelObservedTerminal = Boolean(
          current?.metadata?.scheduledWorkTerminal,
        );
        durableStates.set(runId, "cancelled");
      }),
    };
    const provider = new CountingDemoProvider();
    const runtime = new AriRuntime({
      store,
      gateway: new ProviderGateway([provider]),
      secrets: new MemorySecretStore(),
      agentHostClient: host,
      durableWorkCoordinator: coordinator,
      loadAgentInstructions: async () => undefined,
    });
    await runtime.initialize();
    const [project] = await store.listProjects();
    const thread = await store.createThread({
      projectId: project!.id,
      mode: "work",
    });
    const selections = new Map<string, ResolvedAgentModelSelection>();
    for (const role of [
      "researcher",
      "tester",
      "architect",
      "usage-monitor",
      "deployer",
      "verifier",
      "main",
    ] as const) {
      const selected = await runtime.resolveAgentModelSelection(role, {
        mode: "work",
        sensitivity: project!.sensitivity,
        projectId: project!.id,
      });
      expect(selected).toBeDefined();
      selections.set(role, selected!);
    }
    const composition = compositionFromSelections(selections);
    const objective = "Research the scheduled release.";
    const execution: AssistantScheduleExecutionJob = {
      schemaVersion: 1,
      sourceJobId: "source-job:runtime-scheduled",
      runId: `scheduled-run:${"1".repeat(48)}`,
      scheduleId: "schedule:runtime-scheduled",
      scheduleVersion: 1,
      projectId: project!.id,
      threadId: thread.id,
      mode: "work",
      request: {
        blobRef: `blobs/sha256/${sha256(objective).slice(0, 2)}/${sha256(objective)}`,
        sha256: sha256(objective),
        byteCount: Buffer.byteLength(objective, "utf8"),
      },
      composition,
      scheduledFor: "2026-08-05T00:00:00.000Z",
      composedAt: "2026-08-05T00:00:01.000Z",
    };
    const invoke = (runtime as unknown as {
      executeScheduledWork(input: {
        execution: AssistantScheduleExecutionJob;
        requestBytes: Buffer;
        signal: AbortSignal;
      }): Promise<void>;
    }).executeScheduledWork.bind(runtime);

    const cancellationRunId = `scheduled-run:${"2".repeat(48)}`;
    const cancellationPlan = scheduledWorkPlan(
      composition,
      "Scheduled Work schedule:runtime-user-cancel",
    );
    const researcher = selections.get("researcher")!;
    const cancellationProjection = await store.beginScheduledWorkProjection({
      runId: cancellationRunId,
      sourceJobId: "source-job:runtime-user-cancel",
      scheduleId: "schedule:runtime-user-cancel",
      scheduleVersion: 1,
      projectId: project!.id,
      threadId: thread.id,
      request: {
        content: objective,
        sha256: sha256(objective),
        byteCount: Buffer.byteLength(objective, "utf8"),
      },
      composition,
      scheduledFor: "2026-08-05T00:00:00.000Z",
      composedAt: "2026-08-05T00:00:01.000Z",
      plan: cancellationPlan,
      tasks: cancellationPlan.tasks.map((task) => ({
        id: durableTaskId(cancellationRunId, task.id),
        planTaskId: task.id,
        title: task.title,
        description: task.description,
        role: task.role,
        dependsOn: [],
        agent: researcher.agentDisplayName,
        provider: researcher.providerId,
        model: researcher.model,
        binding: composition.assignments.find(
          (binding) => binding.role === task.role,
        )!,
      })),
    });
    const cancelled = await runtime.cancelRun(cancellationProjection.run.id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelObservedStatus).toBe("cancelled");
    expect(cancelObservedTerminal).toBe(true);

    await invoke({
      execution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    });
    const callsAfterFirst = provider.calls.length;
    const completed = await store.getRun(execution.runId);
    expect(
      completed?.status,
      JSON.stringify({ error: completed?.error, roles: provider.calls.map((call) => call.role) }),
    ).toBe("completed");
    expect(callsAfterFirst).toBe(7);
    expect(coordinator.validatePrecomposedRun).toHaveBeenCalledTimes(1);
    const usageMonitoringCall = provider.calls.find(
      (call) => call.role === "usage-monitor",
    );
    expect(usageMonitoringCall?.messages.some((message) =>
      message.role === "system" &&
      message.content.includes("Trusted server-owned project usage telemetry")
    )).toBe(true);
    expect(usageMonitoringCall?.messages.map((message) => message.content).join("\n"))
      .not.toContain(objective);
    const deploymentReadinessCall = provider.calls.find(
      (call) => call.role === "deployer",
    );
    const deploymentReadinessTranscript = deploymentReadinessCall?.messages
      .map((message) => message.content).join("\n") ?? "";
    expect(deploymentReadinessTranscript)
      .toContain("Trusted server-owned deployment readiness snapshot");
    expect(deploymentReadinessTranscript).toContain('"externalMutation":"disabled"');
    expect(deploymentReadinessTranscript).not.toContain("rootPath");
    expect(deploymentReadinessTranscript).not.toContain("baseUrl");
    expect(deploymentReadinessTranscript).not.toContain("secretRef");
    expect(deploymentReadinessCall?.workspaceDir).toBeUndefined();
    expect(deploymentReadinessCall?.toolAllowlist).toEqual([]);

    await invoke({
      execution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    });
    expect(provider.calls).toHaveLength(callsAfterFirst);
    expect(coordinator.completeRun).toHaveBeenCalledTimes(2);
    await store.updateRun(execution.runId, { result: "tampered result" });
    await expect(invoke({
      execution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    })).rejects.toThrow("terminal replay");
    expect(provider.calls).toHaveLength(callsAfterFirst);

    const staleComposition = structuredClone(composition);
    staleComposition.assignments[0]!.modelProfileRevision += 1;
    staleComposition.policySnapshotHash =
      assistantSchedulePolicySnapshotHash(staleComposition);
    const staleExecution: AssistantScheduleExecutionJob = {
      ...execution,
      sourceJobId: "source-job:runtime-stale-binding",
      runId: `scheduled-run:${"3".repeat(48)}`,
      scheduleId: "schedule:runtime-stale-binding",
      composition: staleComposition,
    };
    await invoke({
      execution: staleExecution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    });
    expect(provider.calls).toHaveLength(callsAfterFirst);
    expect(await store.getRun(staleExecution.runId)).toBeUndefined();
    expect(coordinator.failRun).toHaveBeenCalledWith(
      staleExecution.runId,
      expect.any(Error),
    );

    const mismatchedSensitivityComposition: AssistantScheduleComposition = {
      ...composition,
      schemaVersion: 3,
      sensitivity: "public",
      publicIdentitySnapshot: {
        schemaVersion: 1,
        assignments: composition.assignments.map((binding) => ({
          role: binding.role,
          agentDisplayName: `${binding.role} Agent`,
          ownerKind: "provider",
          ownerDisplayName: "Demo Provider",
          modelDisplayName: "Demo Model",
        })),
      },
    };
    mismatchedSensitivityComposition.policySnapshotHash =
      assistantSchedulePolicySnapshotHash(mismatchedSensitivityComposition);
    const mismatchedSensitivityExecution: AssistantScheduleExecutionJob = {
      ...execution,
      sourceJobId: "source-job:runtime-sensitivity-mismatch",
      runId: `scheduled-run:${"8".repeat(48)}`,
      scheduleId: "schedule:runtime-sensitivity-mismatch",
      composition: mismatchedSensitivityComposition,
    };
    await invoke({
      execution: mismatchedSensitivityExecution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    });
    expect(provider.calls).toHaveLength(callsAfterFirst);
    expect(await store.getRun(mismatchedSensitivityExecution.runId))
      .toBeUndefined();
    expect(coordinator.failRun).toHaveBeenCalledWith(
      mismatchedSensitivityExecution.runId,
      expect.objectContaining({
        message: expect.stringContaining("sensitivity changed"),
      }),
    );

    const temporaryExecution: AssistantScheduleExecutionJob = {
      ...execution,
      sourceJobId: "source-job:runtime-temporary",
      runId: `scheduled-run:${"4".repeat(48)}`,
      scheduleId: "schedule:runtime-temporary",
    };
    provider.readinessThrows = true;
    await expect(invoke({
      execution: temporaryExecution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    })).rejects.toThrow("temporarily unavailable");
    expect(provider.calls).toHaveLength(callsAfterFirst);
    expect(await store.getRun(temporaryExecution.runId)).toBeUndefined();
    expect(coordinator.failRun).not.toHaveBeenCalledWith(
      temporaryExecution.runId,
      expect.anything(),
    );
    provider.readinessThrows = false;
    provider.ready = false;
    await expect(invoke({
      execution: temporaryExecution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    })).rejects.toThrow("temporarily unavailable");
    expect(provider.calls).toHaveLength(callsAfterFirst);
    provider.ready = true;
    await invoke({
      execution: temporaryExecution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    });
    const callsAfterTemporaryRecovery = provider.calls.length;
    expect(callsAfterTemporaryRecovery).toBe(callsAfterFirst + 7);

    const settlementExecution: AssistantScheduleExecutionJob = {
      ...execution,
      sourceJobId: "source-job:runtime-settlement-retry",
      runId: `scheduled-run:${"5".repeat(48)}`,
      scheduleId: "schedule:runtime-settlement-retry",
    };
    durableStates.set(settlementExecution.runId, "running");
    completeRunFailures.set(settlementExecution.runId, 2);
    await expect(invoke({
      execution: settlementExecution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    })).rejects.toThrow("temporary Host settlement failure");
    const callsAfterUnsettledResult = provider.calls.length;
    expect(callsAfterUnsettledResult).toBe(callsAfterTemporaryRecovery + 7);
    expect((await store.getRun(settlementExecution.runId))?.status)
      .toBe("completed");
    expect((await store.listMessages(thread.id)).filter((message) =>
      message.runId === settlementExecution.runId &&
      message.role === "assistant"
    )).toHaveLength(1);
    await invoke({
      execution: settlementExecution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    });
    expect(provider.calls).toHaveLength(callsAfterUnsettledResult);
    expect(durableStates.get(settlementExecution.runId)).toBe("completed");

    const mismatchedExecution: AssistantScheduleExecutionJob = {
      ...execution,
      sourceJobId: "source-job:runtime-settlement-mismatch",
      runId: `scheduled-run:${"6".repeat(48)}`,
      scheduleId: "schedule:runtime-settlement-mismatch",
    };
    durableStates.set(mismatchedExecution.runId, "failed");
    completeRunFailures.set(mismatchedExecution.runId, 4);
    await expect(invoke({
      execution: mismatchedExecution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    })).rejects.toThrow("temporary Host settlement failure");
    const callsAfterMismatch = provider.calls.length;
    expect(callsAfterMismatch).toBe(callsAfterUnsettledResult + 7);
    await expect(invoke({
      execution: mismatchedExecution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    })).rejects.toThrow("temporary Host settlement failure");
    expect(provider.calls).toHaveLength(callsAfterMismatch);

    const interruptedExecution: AssistantScheduleExecutionJob = {
      ...execution,
      sourceJobId: "source-job:runtime-interrupted",
      runId: `scheduled-run:${"7".repeat(48)}`,
      scheduleId: "schedule:runtime-interrupted",
    };
    const interrupted = new AbortController();
    interrupted.abort();
    await invoke({
      execution: interruptedExecution,
      requestBytes: Buffer.from(objective),
      signal: interrupted.signal,
    });
    expect(provider.calls).toHaveLength(callsAfterMismatch);
    expect((await store.getRun(interruptedExecution.runId))?.status)
      .toBe("interrupted");
    expect((await store.listRunTasks(interruptedExecution.runId)).every(
      (task) => task.status === "interrupted",
    )).toBe(true);
    await invoke({
      execution: interruptedExecution,
      requestBytes: Buffer.from(objective),
      signal: new AbortController().signal,
    });
    expect(provider.calls).toHaveLength(callsAfterMismatch);
    expect(coordinator.cancelRun).toHaveBeenCalledTimes(1);
    await runtime.stopScheduledExecutionWorker();
  });
});

class CountingDemoProvider extends DemoProvider {
  calls: CompleteRequest[] = [];
  ready = true;
  readinessThrows = false;

  constructor() {
    super({ enabled: true });
  }

  override async complete(request: CompleteRequest) {
    this.calls.push(request);
    return super.complete(request);
  }

  override async readiness() {
    if (this.readinessThrows) throw new Error("transient readiness failure");
    return {
      id: this.descriptor.id,
      configured: true,
      ready: this.ready,
      models: this.ready ? [this.descriptor.model] : undefined,
    };
  }
}

async function packagedAgent(
  service: RegistryService,
  role: "researcher" | "tester" | "architect" | "usage-monitor" | "deployer" | "verifier" | "main",
  digit: string,
) {
  const digest = digit.repeat(64);
  const agent = await service.createPackagedAgent({
    displayName: `Scheduled ${role}`,
    roles: [role],
    enabled: true,
    allowedRuntimeIds: [],
    allowedModelIds: [],
    selectionMode: "auto",
    requiredCapabilities: ["chat", "json"],
    fallbackPolicy: "policy-routed",
    defaultReasoning: "auto",
    toolAllowlist: [],
    permissionPolicyId: "policy:default:ask",
    workspaceAccess: "read",
    concurrency: 1,
    timeoutMs: 60_000,
    retryLimit: 0,
  }, {
    packageId: `ari.scheduled.${role}`,
    version: "1.0.0",
    digestSha256: digest,
    publisherId: "publisher:local",
    instructionsRef: `blobs/sha256/${digit.repeat(2)}/${digest}`,
    instructionsHash: digest,
  });
  return { role, digest, agent };
}

function compositionFromSelections(
  selections: ReadonlyMap<string, ResolvedAgentModelSelection>,
): AssistantScheduleComposition {
  const assignments = [
    "researcher",
    "tester",
    "architect",
    "usage-monitor",
    "deployer",
    "verifier",
    "main",
  ].map((role) => {
    const selection = selections.get(role)!;
    return {
      role,
      agentDefinitionId: selection.agentDefinitionId,
      agentDefinitionRevision: selection.agentDefinitionRevision,
      packageId: selection.packageBinding!.packageId,
      packageCatalogVersion: 3,
      packageDigestSha256: selection.packageBinding!.digestSha256,
      providerConnectionId: selection.ownerProfileId,
      providerConnectionRevision: selection.ownerProfileRevision,
      modelProfileId: selection.modelProfileId,
      modelProfileRevision: selection.modelProfileRevision,
      ...(selection.runtimeProfileId
        ? {
            runtimeProfileId: selection.runtimeProfileId,
            runtimeProfileRevision: selection.runtimeProfileRevision!,
          }
        : {}),
      reasoningEffort: selection.reasoningEffort,
      permissionPolicyId: selection.permissionPolicyId,
      permissionPolicyHash: scheduledBindingPermissionPolicyHash({
        ...selection,
        packageBinding: selection.packageBinding!,
      }),
    };
  });
  const composition: AssistantScheduleComposition = {
    schemaVersion: 1,
    snapshotId: "snapshot:runtime-scheduled",
    policySnapshotHash: "0".repeat(64),
    routingPolicy: "balanced",
    assignments,
    capturedAt: "2026-08-05T00:00:00.000Z",
  };
  composition.policySnapshotHash = assistantSchedulePolicySnapshotHash(composition);
  return composition;
}
