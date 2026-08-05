import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "@/agent-host/database";
import type { OrchestrationHostCommand } from "@/agent-host/orchestration/orchestration-host-protocol";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@/agent-host/orchestration/orchestration-protocol-v1";
import { durableWorkTaskGraph } from "@/agent-host/orchestration/durable-work-graph";
import { payloadHash } from "@/agent-host/canonical";
import { AgentHostServer } from "@/agent-host/server";
import type {
  ModelResponse,
  ProviderReadiness,
  ReasoningEffort,
  Role,
  WorkRun,
  WorkTask,
} from "@/core/types";
import {
  AriOrchestrator,
  createStorePersistence,
  type WorkAgentModelSelection,
} from "@/server/orchestrator";
import {
  ALL_ROLES,
  ProviderGateway,
  type CompleteRequest,
  type ModelProvider,
  type ProviderDescriptor,
} from "@/server/providers";
import { DeterministicModelRouter } from "@/server/router";
import { AriJsonStore } from "@/server/store";
import { AgentHostClient } from "./client";
import {
  DURABLE_SYNTHESIS_TASK_ID,
  DURABLE_VERIFICATION_TASK_ID,
  durableTaskId,
} from "./durable-work-contract";
import { AgentHostDurableWorkCoordinator } from "./durable-work-coordinator";
import { toPublicOrchestrationSnapshot } from "./public-orchestration-projection";

const roots: string[] = [];

afterEach(async () => {
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
});

describe("Web Work to durable Agent Host integration", () => {
  it("returns package-bound managed Tool provenance for the exact durable attempt", async () => {
    const commands: OrchestrationHostCommand[] = [];
    const runId = "run:managed-tools";
    const planTaskId = "research";
    const hostTaskId = durableTaskId(runId, planTaskId);
    const coordinator = new AgentHostDurableWorkCoordinator({
      orchestrationCommand: async (command: OrchestrationHostCommand) => { commands.push(command); return {}; },
      orchestrationSnapshot: async () => ({
        run: { run_id: runId, budget_limit_microusd: null, budget_reserved_microusd: 0, budget_settled_microusd: 0 },
        tasks: [{ run_id: runId, plan_revision: 1, task_id: hostTaskId, state: "ready", current_attempt_number: 1, task_version: 3 }],
      }),
    } as unknown as AgentHostClient);
    const selected = {
      ...selection("researcher", "durable-provider")!,
      managedToolIds: ["mcp:release", "mcp:docs"],
      packageBinding: { packageId: "agent.research", version: "1.0.0", digestSha256: "a".repeat(64), publisherId: "publisher:local" },
    };
    const reservation = await coordinator.reserve({
      run: { id: runId, sensitivity: "internal" } as WorkRun,
      task: { id: planTaskId, role: "researcher" } as WorkTask,
      selection: selected,
      route: { providerId: selected.providerId, model: selected.model, score: 100, policy: "balanced", reasons: [], candidates: [] },
      routeRequest: { role: "researcher", mode: "work", sensitivity: "internal", policy: "balanced" },
      invocationAttempt: 1,
    });
    expect(reservation.managedToolProvenance).toMatchObject({
      attemptGeneration: 2,
      packageDigestSha256: "a".repeat(64),
      policyHashSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(reservation.attemptId).toMatch(/^attempt-[a-f0-9]{48}$/u);
    expect(JSON.stringify(commands)).not.toContain("mcp:docs");
  });

  it("proposes the shared specialist, verification, and synthesis task graph", async () => {
    const commands: OrchestrationHostCommand[] = [];
    const coordinator = new AgentHostDurableWorkCoordinator({
      orchestrationCommand: async (command: OrchestrationHostCommand) => {
        commands.push(command);
        return {};
      },
      orchestrationSnapshot: async () => ({}),
    } as unknown as AgentHostClient);
    const runId = "run:shared-graph";
    await coordinator.proposePlan({
      run: {
        id: runId,
        sensitivity: "internal",
      } as WorkRun,
      plan: {
        summary: "Parallel specialists",
        tasks: [
          {
            id: "research",
            title: "Research",
            description: "Collect evidence",
            role: "researcher",
            dependsOn: [],
          },
          {
            id: "analysis",
            title: "Analyze",
            description: "Analyze evidence",
            role: "analyst",
            dependsOn: ["research"],
          },
        ],
      },
      attemptLimits: {
        research: 3,
        [DURABLE_VERIFICATION_TASK_ID]: 4,
        [DURABLE_SYNTHESIS_TASK_ID]: 5,
      },
    });

    const command = commands[0];
    expect(command?.kind).toBe("plan.propose");
    if (!command || command.kind !== "plan.propose") return;
    const research = durableTaskId(runId, "research");
    const analysis = durableTaskId(runId, "analysis");
    const verification = durableTaskId(runId, DURABLE_VERIFICATION_TASK_ID);
    const synthesis = durableTaskId(runId, DURABLE_SYNTHESIS_TASK_ID);
    expect(command.plan.tasks).toEqual([
      expect.objectContaining({ taskId: research, dependsOn: [], maxAttempts: 3 }),
      expect.objectContaining({ taskId: analysis, dependsOn: [research] }),
      expect.objectContaining({
        taskId: verification,
        dependsOn: [research, analysis],
        maxAttempts: 4,
      }),
      expect.objectContaining({
        taskId: synthesis,
        dependsOn: [verification],
        maxAttempts: 5,
      }),
    ]);
  });

  it("validates an exact Host-composed scheduled graph before adoption", async () => {
    const runId = "run:scheduled-validation";
    const plan = {
      summary: "Scheduled Work schedule:test",
      tasks: [{
        id: "scheduled-researcher",
        title: "Scheduled researcher task",
        description: "Complete the frozen scheduled researcher assignment.",
        role: "researcher" as const,
        dependsOn: [],
      }],
    };
    const graph = durableWorkTaskGraph({
      runId,
      plan,
      sensitivity: "internal",
    });
    const proposal = {
      protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      runId,
      revision: 1,
      proposedByAgentId: "agent:main",
      summary: plan.summary,
      tasks: graph,
    };
    const snapshot = {
      run: {
        run_id: runId,
        project_id: "project:one",
        thread_id: "thread:one",
        request_hash: "a".repeat(64),
        policy_snapshot_hash: "b".repeat(64),
        state: "queued",
        current_plan_revision: 1,
        budget_limit_microusd: 25,
        budget_reserved_microusd: 0,
        budget_settled_microusd: 0,
      },
      plans: [{
        run_id: runId,
        revision: 1,
        plan_hash: payloadHash(proposal),
        proposed_by_agent_id: "agent:main",
        state: "approved",
      }],
      tasks: graph.map((task) => ({
        run_id: runId,
        plan_revision: 1,
        task_id: task.taskId,
        title_hash: payloadHash(task.title),
        role: task.role,
        required_capabilities_json:
          JSON.stringify([...task.requiredCapabilities].sort()),
        privacy_class: task.privacyClass,
        completion_authority: task.completionAuthority,
        state: task.dependsOn.length ? "blocked" : "ready",
        max_attempts: task.maxAttempts,
        current_attempt_number: 0,
        task_version: 2,
      })),
      dependencies: graph.flatMap((task) => task.dependsOn.map((dependency) => ({
        run_id: runId,
        plan_revision: 1,
        task_id: task.taskId,
        depends_on_task_id: dependency,
      }))),
    };
    const coordinator = new AgentHostDurableWorkCoordinator({
      orchestrationCommand: async () => ({}),
      orchestrationSnapshot: async () => snapshot,
    } as unknown as AgentHostClient);
    const validation = {
      runId,
      projectId: "project:one",
      threadId: "thread:one",
      requestHash: "a".repeat(64),
      policySnapshotHash: "b".repeat(64),
      budgetLimitMicrousd: 25,
      sensitivity: "internal" as const,
      plan,
      proposedByAgentId: "agent:main",
    };

    await expect(coordinator.validatePrecomposedRun(validation)).resolves.toBeUndefined();
    snapshot.dependencies[0]!.depends_on_task_id = "task:unexpected";
    await expect(coordinator.validatePrecomposedRun(validation)).rejects.toThrow(
      /does not match/u,
    );
  });

  it("opens and resolves a hash-only clarification gate", async () => {
    const commands: Array<Record<string, unknown>> = [];
    const coordinator = new AgentHostDurableWorkCoordinator({
      orchestrationCommand: async (command: OrchestrationHostCommand) => {
        commands.push(command as unknown as Record<string, unknown>);
        return {};
      },
      orchestrationSnapshot: async () => ({}),
    } as unknown as AgentHostClient);
    await coordinator.openClarification({
      runId: "run-clarification",
      gateId: "gate-clarification",
      requestHash: "a".repeat(64),
    });
    await coordinator.resolveClarification({
      runId: "run-clarification",
      gateId: "gate-clarification",
      requestHash: "a".repeat(64),
      answerHash: "b".repeat(64),
    });
    expect(commands).toEqual([
      expect.objectContaining({
        kind: "gate.open",
        gateKind: "clarification",
        requestHash: "a".repeat(64),
      }),
      expect.objectContaining({
        kind: "gate.resolve",
        resolutionHash: "b".repeat(64),
      }),
    ]);
    expect(JSON.stringify(commands)).not.toContain("clarificationAnswer");
  });

  it("persists exact specialist dispatches, usage and history across a real Host restart", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ari-web-host-work-"));
    roots.push(root);
    const databasePath = path.join(root, "agent-host.sqlite");
    const store = new AriJsonStore({ dataDir: path.join(root, "web-store") });
    await store.initialize();
    const project = await store.createProject({
      name: "Durable Work",
      description: "Web-to-Host integration",
      instructions: "Use assigned Agents.",
      sensitivity: "internal",
    });
    const thread = await store.createThread({
      projectId: project.id,
      mode: "work",
    });
    const token = "w".repeat(48);
    const database = new AgentHostDatabase(databasePath);
    const server = new AgentHostServer({
      database,
      token,
      hostId: "host-web-work-one",
      port: 0,
    });
    await server.start();
    const client = new AgentHostClient({ baseUrl: server.url, token });
    const provider = new DurableWorkProvider();
    const gateway = new ProviderGateway([provider]);
    const coordinator = new AgentHostDurableWorkCoordinator(client);
    const managedToolExecutions: string[] = [];
    const mainAgentSelection: WorkAgentModelSelection = {
      agentDefinitionId: "agent:main:v3",
      agentDefinitionRevision: 3,
      agentDisplayName: "Main Agent",
      providerId: provider.descriptor.id,
      model: provider.descriptor.model,
      reasoningEffort: "high",
      modelProfileId: "model:test:main",
      modelProfileRevision: 4,
      ownerProfileId: "provider:test:durable",
      ownerProfileRevision: 5,
      capabilities: ["text", "json"],
      reasoningEfforts: ["auto", "high"],
      maxSensitivity: "confidential",
      local: true,
      toolAllowlist: [],
      fallbackPolicy: "none",
      permissionPolicyId: "policy:default:ask",
      concurrency: 1,
      timeoutMs: 120_000,
      retryLimit: 4,
    };
    const orchestrator = new AriOrchestrator({
      gateway,
      router: new DeterministicModelRouter(gateway, "balanced"),
      persistence: createStorePersistence(store),
      durableWorkCoordinator: coordinator,
      resolveAgentModelSelection: async (role) => {
        const selected = selection(role, provider.descriptor.id);
        return role === "researcher" && selected
          ? {
              ...selected,
              managedToolIds: ["mcp:docs"],
              packageBinding: { packageId: "agent.research", version: "1.0.0", digestSha256: "a".repeat(64), publisherId: "publisher:local" },
            }
          : selected;
      },
      executeManagedToolRoundTrip: async ({ request, providerId, model, reservation }) => {
        managedToolExecutions.push(reservation.attemptId);
        const first = await gateway.complete(providerId, { ...request, model });
        const second = await gateway.complete(providerId, { ...request, model });
        return {
          response: {
            ...second,
            usage: {
              inputTokens: first.usage.inputTokens + second.usage.inputTokens,
              outputTokens: first.usage.outputTokens + second.usage.outputTokens,
              totalTokens: first.usage.totalTokens + second.usage.totalTokens,
              estimatedCostUsd: first.usage.estimatedCostUsd + second.usage.estimatedCostUsd,
            },
          },
          toolInvocationIds: ["tool-invocation:fixture"],
          modelRequestCount: 2,
          modelUsage: [{ response: first, latencyMs: 1 }, { response: second, latencyMs: 1 }],
        };
      },
    });

    let runId = "";
    try {
      const planned = await orchestrator.planWork({
        projectId: project.id,
        threadId: thread.id,
        objective: "Research the release and analyze the findings.",
        preferredProvider: provider.descriptor.id,
        preferredModel: provider.descriptor.model,
        reasoningEffort: "high",
        agentDefinitionId: "agent:main:v3",
        agentDefinitionRevision: 3,
        mainAgentSelection,
      });
      runId = planned.run.id;
      let result;
      try {
        result = await orchestrator.approveWork({
          runId,
          approved: true,
        });
      } catch (error) {
        const failed = await client.orchestrationSnapshot(runId) as {
          tasks?: Array<Record<string, unknown>>;
          attempts?: Array<Record<string, unknown>>;
        };
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}; ` +
          `tasks=${JSON.stringify(failed.tasks)}; ` +
          `attempts=${JSON.stringify(failed.attempts)}`,
        );
      }
      expect(result.run.status).toBe("completed");
      expect(managedToolExecutions).toHaveLength(1);
      const webUsage = await store.listUsage({ runId });
      expect(webUsage.filter((entry) => entry.agentRole === "researcher")).toEqual([
        expect.objectContaining({ source: "provider_reported", totalTokens: 20 }),
        expect.objectContaining({ source: "provider_reported", totalTokens: 20 }),
      ]);

      const snapshot = (await client.orchestrationSnapshot(runId)) as {
        run: Record<string, unknown>;
        tasks: Array<Record<string, unknown>>;
        attempts: Array<Record<string, unknown>>;
        usage: Array<Record<string, unknown>>;
      };
      expect(snapshot.run).toMatchObject({
        state: "completed",
        project_id: project.id,
        thread_id: thread.id,
      });
      expect(snapshot.attempts).toHaveLength(4);
      expect(snapshot.tasks).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "researcher", max_attempts: 4 }),
        expect.objectContaining({ role: "analyst", max_attempts: 2 }),
        expect.objectContaining({ role: "verifier", max_attempts: 3 }),
        expect.objectContaining({ role: "synthesizer", max_attempts: 5 }),
      ]));
      expect(
        snapshot.attempts.every(
          (attempt) =>
            typeof attempt.attempt_id === "string" &&
            /^attempt-[a-f0-9]{48}$/u.test(
              attempt.attempt_id,
            ),
        ),
      ).toBe(true);
      expect(snapshot.attempts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          agent_definition_id: "agent:researcher:v2",
          provider_connection_id: "provider:test:durable",
          model_profile_id: "model:test:researcher",
          state: "completed",
        }),
        expect.objectContaining({
          agent_definition_id: "agent:analyst:v2",
          provider_connection_id: "provider:test:durable",
          model_profile_id: "model:test:analyst",
          state: "completed",
        }),
        expect.objectContaining({
          agent_definition_id: "agent:verifier:v2",
          model_profile_id: "model:test:verifier",
          state: "completed",
        }),
        expect.objectContaining({
          agent_definition_id: "agent:main:v3",
          model_profile_id: "model:test:main",
          state: "completed",
        }),
      ]));
      expect(
        snapshot.usage.filter((entry) => entry.state === "settled"),
      ).toHaveLength(4);
      expect(
        snapshot.usage.filter((entry) => entry.state === "settled"),
      ).toEqual(expect.arrayContaining([
        expect.objectContaining({
          source: "provider",
          input_tokens: 12,
          output_tokens: 8,
          total_tokens: 20,
        }),
      ]));
      const publicSnapshot = toPublicOrchestrationSnapshot(snapshot, {
        runId,
        projectId: project.id,
        threadId: thread.id,
      });
      expect(publicSnapshot.attempts).toHaveLength(4);
      expect(JSON.stringify(publicSnapshot)).not.toContain(
        "result_evidence_hash",
      );
      const projectedTasks = await store.listRunTasks(runId);
      expect(projectedTasks).toHaveLength(2);
      expect(projectedTasks.every((task) => task.status === "completed")).toBe(true);

      const revision = await orchestrator.planWork({
        projectId: project.id,
        threadId: thread.id,
        objective: "Revise the completed result without overwriting it.",
        preferredProvider: provider.descriptor.id,
        preferredModel: provider.descriptor.model,
        reasoningEffort: "high",
        agentDefinitionId: mainAgentSelection.agentDefinitionId,
        agentDefinitionRevision: mainAgentSelection.agentDefinitionRevision,
        mainAgentSelection,
        parentRunId: runId,
        revisionNumber: 2,
        revisionFeedback: "Add a concise risk section.",
      });
      expect(revision.run.id).not.toBe(runId);
      expect((await store.getRun(runId))?.status).toBe("completed");
      const historyBeforeRestart = (await client.orchestrationThreadHistory(
        thread.id,
      )) as Array<{ run: Record<string, unknown> }>;
      expect(historyBeforeRestart).toHaveLength(2);
      expect(historyBeforeRestart[1]?.run).toMatchObject({
        run_id: revision.run.id,
        parent_run_id: runId,
        revision_number: 2,
        state: "awaiting-approval",
      });

      for (let index = 2; index <= 3; index += 1) {
        const nextThread = await store.createThread({
          projectId: project.id,
          mode: "work",
        });
        const next = await orchestrator.planWork({
          projectId: project.id,
          threadId: nextThread.id,
          objective: `Consecutive durable Work ${index}.`,
          preferredProvider: provider.descriptor.id,
          preferredModel: provider.descriptor.model,
          reasoningEffort: "high",
          agentDefinitionId: mainAgentSelection.agentDefinitionId,
          agentDefinitionRevision: mainAgentSelection.agentDefinitionRevision,
          mainAgentSelection,
        });
        const completed = await orchestrator.approveWork({
          runId: next.run.id,
          approved: true,
        });
        expect(completed.run.status).toBe("completed");
        const nextSnapshot = await client.orchestrationSnapshot(
          next.run.id,
        ) as {
          run: Record<string, unknown>;
          attempts: Array<Record<string, unknown>>;
        };
        expect(nextSnapshot.run.state).toBe("completed");
        expect(nextSnapshot.attempts).toHaveLength(4);
        expect(
          nextSnapshot.attempts.every(
            (attempt) => attempt.state === "completed",
          ),
        ).toBe(true);
      }
    } finally {
      await server.close();
      database.close();
    }

    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restartedServer = new AgentHostServer({
      database: restartedDatabase,
      token,
      hostId: "host-web-work-two",
      port: 0,
    });
    await restartedServer.start();
    try {
      const restartedClient = new AgentHostClient({
        baseUrl: restartedServer.url,
        token,
      });
      const history = (await restartedClient.orchestrationThreadHistory(
        thread.id,
      )) as Array<{ run: Record<string, unknown> }>;
      expect(history).toHaveLength(2);
      expect(history[0]?.run).toMatchObject({
        run_id: runId,
        state: "completed",
      });
      expect(history[1]?.run).toMatchObject({
        parent_run_id: runId,
        revision_number: 2,
        state: "awaiting-approval",
      });
    } finally {
      await restartedServer.close();
      restartedDatabase.close();
    }
  });
});

class DurableWorkProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor = {
    id: "durable-provider",
    label: "Durable provider",
    model: "durable-model",
    remote: false,
    costClass: 0,
    maxSensitivity: "confidential",
    capabilities: new Set(["text", "json", "workspace"]),
    roles: new Set(ALL_ROLES),
    qualityByRole: Object.fromEntries(
      ALL_ROLES.map((role) => [role, 100]),
    ),
    reasoningEfforts: {
      "durable-model": ["high"],
      "researcher-model": ["auto", "high"],
      "analyst-model": ["auto", "high"],
      "verifier-model": ["auto", "high"],
    },
  };

  async readiness(): Promise<ProviderReadiness> {
    return { id: this.descriptor.id, configured: true, ready: true };
  }

  async complete(request: CompleteRequest): Promise<ModelResponse> {
    let text = "direct";
    if (request.role === "planner") {
      text = JSON.stringify({
        summary: "Parallel research and analysis",
        tasks: [
          {
            id: "research",
            title: "Research",
            description: "Find source facts",
            role: "researcher",
            dependsOn: [],
          },
          {
            id: "analysis",
            title: "Analyze",
            description: "Analyze implications",
            role: "analyst",
            dependsOn: [],
          },
        ],
      });
    } else if (request.role === "verifier") {
      text = JSON.stringify({ ok: true, notes: [] });
    } else if (request.role === "synthesizer") {
      text = "Durable final response";
    } else {
      text = `${request.role} completed`;
    }
    return {
      id: crypto.randomUUID(),
      provider: this.descriptor.id,
      model: request.model ?? this.descriptor.model,
      text,
      finishReason: "stop",
      usage: {
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        estimatedCostUsd: 0,
      },
      usageSource: "provider_reported",
      costSource: "provider_reported",
      ...(request.role === "researcher"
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
}

function selection(
  role: Role,
  providerId: string,
): WorkAgentModelSelection | undefined {
  if (role !== "researcher" && role !== "analyst" && role !== "verifier") {
    return undefined;
  }
  const reasoningEfforts: ReasoningEffort[] = ["auto", "high"];
  return {
    agentDefinitionId: `agent:${role}:v2`,
    agentDefinitionRevision: 2,
    agentDisplayName: `${role} Agent`,
    providerId,
    model: `${role}-model`,
    reasoningEffort: "high",
    modelProfileId: `model:test:${role}`,
    modelProfileRevision: 4,
    ownerProfileId: "provider:test:durable",
    ownerProfileRevision: 5,
    capabilities: ["text", "json", "workspace"],
    reasoningEfforts,
    maxSensitivity: "confidential",
    local: true,
    toolAllowlist: role === "researcher" ? ["web-search"] : [],
    fallbackPolicy: "none",
    permissionPolicyId: "policy:default:ask",
    concurrency: 1,
    timeoutMs: 120_000,
    retryLimit: role === "researcher" ? 3 : role === "verifier" ? 2 : 1,
  };
}
