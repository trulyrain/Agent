import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { sha256 } from "@/agent-host/canonical";
import { assistantSchedulePolicySnapshotHash } from "@/agent-host/schedules/assistant-schedule-policy";
import type {
  AssistantScheduleComposition,
  AssistantScheduleExecutionJob,
} from "@/agent-host/schedules/assistant-schedule-protocol";
import { scheduledBindingPermissionPolicyHash } from "./agent-host/scheduled-binding-policy";
import { ScheduledExecutionWorker } from "./agent-host/scheduled-execution-worker";
import type { DurableWorkCoordinator } from "./orchestrator";
import { CodexCliProvider } from "./providers/codex-cli";
import { ProviderGateway } from "./providers";
import type { CompleteRequest, ModelResponse, Role } from "./providers/types";
import { RegistryService } from "./registry/service";
import { AriRuntime, summarizeUsage, type ResolvedAgentModelSelection } from "./runtime";
import { MemorySecretStore } from "./secrets/store";
import { AriJsonStore } from "./store";

const enabled = process.env.ARI_RUN_SCHEDULED_PROVIDER_CANARY === "1";

describe.skipIf(!enabled)("isolated real-provider Scheduled Work canary", () => {
  it("claims one frozen schedule, invokes exactly three Codex roles, records usage and ACKs", async () => {
    expect(process.env.ARI_SCHEDULE_CANARY_CONFIRM)
      .toBe("I_ACCEPT_THREE_REAL_PROVIDER_CALLS");
    expect(process.env.ARI_SCHEDULE_CANARY_PROVIDER_ID).toBe("codex-cli");
    const modelId = process.env.ARI_SCHEDULE_CANARY_MODEL_ID!;
    const reasoning = process.env.ARI_SCHEDULE_CANARY_REASONING || "low";
    expect(["low", "medium", "high", "xhigh"]).toContain(reasoning);

    const root = path.resolve(
      process.cwd(),
      ".ari-build",
      "scheduled-provider-canary",
    );
    const workspaceRoot = path.join(root, "workspaces");
    await rm(root, { recursive: true, force: true });
    await mkdir(workspaceRoot, { recursive: true });
    const store = new AriJsonStore({
      dataDir: path.join(root, "data"),
      registryEnvironment: { ARI_DEMO_MODE: "false" },
    });
    await store.initialize();
    const registry = new RegistryService(store);
    const runtimeProfile = await registry.createRuntime({
      displayName: "Scheduled Provider Canary Codex",
      kind: "codex-cli",
      enabled: true,
      supportedRoles: ["researcher", "verifier", "main"],
      capabilities: ["chat", "json", "workspace-read"],
      workspaceMode: "scoped-folder",
      inputProtocol: "stdin",
      outputProtocol: "jsonl",
      maxSensitivity: "public",
    });
    const model = await registry.createModel({
      ownerType: "runtime",
      ownerId: runtimeProfile.id,
      modelId,
      enabled: true,
      capabilities: ["chat", "json"],
      reasoningEfforts: [reasoning as "low" | "medium" | "high" | "xhigh"],
    });
    await store.mutateRegistry((snapshot) => {
      snapshot.runtimeProfiles.find((item) => item.id === runtimeProfile.id)!
        .availability = "ready";
      snapshot.modelProfiles.find((item) => item.id === model.id)!
        .availability = "verified";
    });

    const roles = ["researcher", "verifier", "main"] as const;
    const agents = new Map<Role, Awaited<ReturnType<typeof registry.createPackagedAgent>>>();
    for (const [index, role] of roles.entries()) {
      const digit = String(index + 1);
      const digest = digit.repeat(64);
      agents.set(role, await registry.createPackagedAgent({
        displayName: `Scheduled Canary ${role}`,
        roles: [role],
        enabled: true,
        selectionMode: "manual",
        allowedRuntimeIds: [runtimeProfile.id],
        allowedModelIds: [model.id],
        requiredCapabilities: ["chat", "json"],
        fallbackPolicy: "none",
        defaultReasoning: reasoning as "low" | "medium" | "high" | "xhigh",
        toolAllowlist: [],
        permissionPolicyId: "policy:default:ask",
        workspaceAccess: "read",
        concurrency: 1,
        timeoutMs: 300_000,
        retryLimit: 0,
      }, {
        packageId: `ari.canary.${role}`,
        version: "1.0.0",
        digestSha256: digest,
        publisherId: "publisher:local",
        instructionsRef: `blobs/sha256/${digit.repeat(2)}/${digest}`,
        instructionsHash: digest,
      }));
    }

    const project = await store.createProject({
      name: "Scheduled Provider Canary",
      sensitivity: "public",
    });
    const thread = await store.createThread({
      projectId: project.id,
      mode: "work",
    });
    const provider = new CountingCodexProvider({
      enabled: true,
      executable: process.env.CODEX_EXECUTABLE || "codex",
      model: modelId,
      models: [modelId],
      workspaceRoot,
      timeoutMs: 300_000,
      maxSensitivity: "public",
    }, {
      id: runtimeProfile.id,
      label: "Scheduled Provider Canary Codex",
      reasoningEfforts: { [modelId]: [reasoning as "low" | "medium" | "high" | "xhigh"] },
    });
    const gateway = new ProviderGateway([provider], {
      readinessTimeoutMs: 10_000,
    });
    const durableStates = new Map<string, string>();
    let reserveSequence = 0;
    const coordinator: DurableWorkCoordinator = {
      validatePrecomposedRun: async () => undefined,
      durableRunState: async (runId) => durableStates.get(runId) ?? "completed",
      createRun: async () => undefined,
      proposePlan: async () => undefined,
      openClarification: async () => undefined,
      resolveClarification: async () => undefined,
      approvePlan: async () => undefined,
      reserve: async () => ({
        attemptId: `canary-attempt-${++reserveSequence}`,
        dispatchId: `canary-dispatch-${reserveSequence}`,
        schedulerEpoch: 1,
      }),
      complete: async () => undefined,
      fail: async () => undefined,
      completeRun: async (runId) => { durableStates.set(runId, "completed"); },
      failRun: async (runId) => { durableStates.set(runId, "failed"); },
      cancelRun: async (runId) => { durableStates.set(runId, "cancelled"); },
    };
    const ari = new AriRuntime({
      store,
      gateway,
      secrets: new MemorySecretStore(),
      durableWorkCoordinator: coordinator,
      hostWorkRuntimeEnabled: false,
      loadAgentInstructions: async (selection) =>
        `You are the ${selection.agentDisplayName}. Follow the bounded canary task and do not use tools.`,
    });
    await ari.initialize();
    gateway.upsert(provider);

    const selections = new Map<Role, ResolvedAgentModelSelection>();
    for (const role of roles) {
      const agent = agents.get(role)!;
      selections.set(role, {
        agentDefinitionId: agent.id,
        agentDefinitionRevision: agent.revision,
        agentDisplayName: agent.displayName,
        providerId: runtimeProfile.id,
        model: modelId,
        reasoningEffort: reasoning as "low" | "medium" | "high" | "xhigh",
        modelProfileId: model.id,
        modelProfileRevision: model.revision,
        ownerProfileId: runtimeProfile.id,
        ownerProfileRevision: runtimeProfile.revision,
        runtimeProfileId: runtimeProfile.id,
        runtimeProfileRevision: runtimeProfile.revision,
        capabilities: ["chat", "json"],
        reasoningEfforts: [reasoning as "low" | "medium" | "high" | "xhigh"],
        maxSensitivity: "public",
        local: false,
        toolAllowlist: [],
        managedToolIds: [],
        fallbackPolicy: "none",
        permissionPolicyId: "policy:default:ask",
        concurrency: 1,
        timeoutMs: 300_000,
        retryLimit: 0,
        packageBinding: agent.packageBinding!,
      });
    }
    ari.resolveScheduledAgentBinding = async (binding) => {
      const selection = selections.get(binding.role as Role);
      if (!selection) throw new Error("Frozen canary role is unavailable.");
      return selection;
    };
    const composition = compositionFromSelections(selections);
    expect(composition.assignments.map((binding) => binding.role))
      .toEqual(["researcher", "verifier", "main"]);
    const objective = [
      "This is an isolated Scheduled Work provider canary.",
      "Produce a concise two-sentence explanation of why deterministic scheduling and independent verification are useful.",
      "Do not use tools, browse, modify files, or include secrets.",
    ].join(" ");
    const execution: AssistantScheduleExecutionJob = {
      schemaVersion: 1,
      sourceJobId: "source-job:scheduled-provider-canary",
      runId: `scheduled-run:${"c".repeat(48)}`,
      scheduleId: "schedule:scheduled-provider-canary",
      scheduleVersion: 1,
      projectId: project.id,
      threadId: thread.id,
      mode: "work",
      request: {
        blobRef: `blobs/sha256/${sha256(objective).slice(0, 2)}/${sha256(objective)}`,
        sha256: sha256(objective),
        byteCount: Buffer.byteLength(objective, "utf8"),
      },
      composition,
      scheduledFor: new Date().toISOString(),
      composedAt: new Date().toISOString(),
    };
    let claimed = false;
    let acknowledged = false;
    let deferred = false;
    const host = {
      claimScheduledExecutions: async () => ({
        consumerId: "ari-web-scheduled-work-v1" as const,
        executions: claimed ? [] : (() => {
          claimed = true;
          return [{
            jobId: "assistant-schedule-execution:provider-canary",
            attemptCount: 1,
            claimExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            execution,
          }];
        })(),
      }),
      readScheduledExecutionRequest: async () => Buffer.from(objective, "utf8"),
      renewScheduledExecution: async () => ({
        renewed: true as const,
        claimExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      }),
      acknowledgeScheduledExecution: async () => {
        acknowledged = true;
        return { acknowledged: true as const };
      },
      deferScheduledExecution: async () => {
        deferred = true;
        return {
          deferred: true as const,
          nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
          failureCode: "scheduled-executor-temporary-failure",
        };
      },
    };
    const execute = (ari as unknown as {
      executeScheduledWork(input: {
        execution: AssistantScheduleExecutionJob;
        requestBytes: Buffer;
        signal: AbortSignal;
      }): Promise<void>;
    }).executeScheduledWork.bind(ari);
    const worker = new ScheduledExecutionWorker({
      host,
      execute,
      leaseMs: 300_000,
      renewalIntervalMs: 30_000,
      pollIntervalMs: 60_000,
    });

    try {
      await worker.runOnce();
      const run = await store.getRun(execution.runId);
      const summary = summarizeUsage(await store.listUsage({ runId: execution.runId }));
      expect(deferred).toBe(false);
      expect(acknowledged).toBe(true);
      expect(run?.status).toBe("completed");
      expect(provider.calls).toHaveLength(3);
      expect(new Set(provider.calls.map((call) => call.role)))
        .toEqual(new Set(["researcher", "verifier", "synthesizer"]));
      expect(summary.requests).toBe(3);
      expect(summary.measuredRequests).toBe(3);
      expect(summary.totalTokens).toBeGreaterThan(0);
      process.stdout.write(`${JSON.stringify({
        schemaVersion: 1,
        isolatedCanaryRoot: true,
        scheduledClaimed: claimed,
        durableProjectionStatus: run?.status ?? null,
        scheduledAcknowledged: acknowledged,
        scheduledDeferred: deferred,
        providerKind: "codex-cli",
        model: modelId,
        reasoning,
        agentBindings: composition.assignments.map((binding) => binding.role),
        providerCallRoles: provider.calls.map((call) => call.role),
        usageSource: summary.sources,
        inputTokens: summary.inputTokens,
        outputTokens: summary.outputTokens,
        totalTokens: summary.totalTokens,
        realProviderCalls: provider.calls.length,
        canaryPassed: true,
      })}\n`);
    } finally {
      await worker.stop();
      await ari.stopScheduledExecutionWorker();
      await rm(root, { recursive: true, force: true });
    }
  }, 10 * 60_000);
});

class CountingCodexProvider extends CodexCliProvider {
  readonly calls: Array<{
    role: CompleteRequest["role"];
    usageSource?: ModelResponse["usageSource"];
  }> = [];

  override async complete(request: CompleteRequest) {
    const call = { role: request.role } as {
      role: CompleteRequest["role"];
      usageSource?: ModelResponse["usageSource"];
    };
    this.calls.push(call);
    const response = await super.complete(request);
    call.usageSource = response.usageSource;
    return response;
  }
}

function compositionFromSelections(
  selections: ReadonlyMap<Role, ResolvedAgentModelSelection>,
): AssistantScheduleComposition {
  const assignments = (["researcher", "verifier", "main"] as const).map((role) => {
    const selection = selections.get(role)!;
    const binding = {
      role,
      agentDefinitionId: selection.agentDefinitionId,
      agentDefinitionRevision: selection.agentDefinitionRevision,
      packageId: selection.packageBinding!.packageId,
      packageCatalogVersion: 1,
      packageDigestSha256: selection.packageBinding!.digestSha256,
      providerConnectionId: selection.ownerProfileId,
      providerConnectionRevision: selection.ownerProfileRevision,
      modelProfileId: selection.modelProfileId,
      modelProfileRevision: selection.modelProfileRevision,
      runtimeProfileId: selection.runtimeProfileId!,
      runtimeProfileRevision: selection.runtimeProfileRevision!,
      reasoningEffort: selection.reasoningEffort,
      permissionPolicyId: selection.permissionPolicyId,
      permissionPolicyHash: "",
    };
    binding.permissionPolicyHash = scheduledBindingPermissionPolicyHash({
      ...selection,
      packageBinding: selection.packageBinding!,
    });
    return binding;
  });
  const composition: AssistantScheduleComposition = {
    schemaVersion: 1,
    snapshotId: "snapshot:scheduled-provider-canary",
    policySnapshotHash: "0".repeat(64),
    routingPolicy: "quality",
    assignments,
    capturedAt: new Date().toISOString(),
  };
  composition.policySnapshotHash = assistantSchedulePolicySnapshotHash(composition);
  return composition;
}
