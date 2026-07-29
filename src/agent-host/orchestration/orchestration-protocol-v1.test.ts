import { describe, expect, it } from "vitest";

import {
  ORCHESTRATION_PROTOCOL_VERSION,
  selectDeterministicRoute,
  validateMainAgentDecision,
  validateOrchestrationPlan,
} from "./orchestration-protocol-v1";

describe("AC-05 orchestration contracts", () => {
  it("rejects missing, cross-plan, self and cyclic dependencies", () => {
    const base = plan([
      task("research", []),
      task("code", ["research"]),
    ]);
    expect(validateOrchestrationPlan(base).tasks).toHaveLength(2);
    for (const tasks of [
      [task("one", ["missing"])],
      [task("one", ["one"])],
      [task("one", ["two"]), task("two", ["one"])],
    ]) {
      expect(() => validateOrchestrationPlan(plan(tasks))).toThrow();
    }
  });

  it("forbids Chat delegation and validates Work delegation", () => {
    const decision = {
      protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      kind: "delegate",
      plan: plan([task("research", [])]),
    };
    expect(validateMainAgentDecision("work", decision).kind).toBe(
      "delegate",
    );
    expect(() => validateMainAgentDecision("chat", decision)).toThrow(
      /orchestration/i,
    );
    expect(
      validateMainAgentDecision("work", {
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        kind: "direct",
        response: "Direct response",
      }).kind,
    ).toBe("direct");
    expect(
      validateMainAgentDecision("work", {
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        kind: "clarify",
        question: "Which repository?",
        requestHash: "a".repeat(64),
      }).kind,
    ).toBe("clarify");
    expect(
      validateMainAgentDecision("work", {
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        kind: "approval",
        actionSummary: "Push a draft branch",
        payloadHash: "b".repeat(64),
        riskLevel: "R2",
      }).kind,
    ).toBe("approval");
  });

  it("never violates privacy, capability, quota, circuit, effort or budget constraints", () => {
    const candidates = [
      candidate("cloud-cheap", {
        local: false,
        estimatedCostMicrousd: 10,
      }),
      candidate("local-open", {
        local: true,
        circuit: "open",
        estimatedCostMicrousd: 1,
      }),
      candidate("local-ready", {
        local: true,
        estimatedCostMicrousd: 50,
      }),
    ];
    const request = {
      requiredCapabilities: ["web-search"],
      privacyClass: "restricted",
      localOnly: false,
      reasoningEffort: "high",
      policy: "economy",
      budgetRemainingMicrousd: 50,
    };
    const first = selectDeterministicRoute(request, candidates);
    const replay = selectDeterministicRoute(request, [...candidates].reverse());
    expect(first.selected.profileId).toBe("local-ready");
    expect(replay.selected.profileId).toBe("local-ready");
    expect(replay.candidateSetHash).toBe(first.candidateSetHash);
    expect(() =>
      selectDeterministicRoute(
        { ...request, manualProfileId: "cloud-cheap" },
        candidates,
      ),
    ).toThrow();
    expect(() =>
      selectDeterministicRoute(
        { ...request, budgetRemainingMicrousd: 49 },
        candidates,
      ),
    ).toThrow();
  });
});

function plan(tasks: ReturnType<typeof task>[]) {
  return {
    protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    runId: "run-one",
    revision: 1,
    proposedByAgentId: "main-agent",
    summary: "Plan",
    tasks,
  };
}

function task(taskId: string, dependsOn: string[]) {
  return {
    taskId,
    title: taskId,
    role: taskId === "code" ? "coder" : "researcher",
    dependsOn,
    requiredCapabilities: ["web-search"],
    privacyClass: "internal" as const,
    completionAuthority: "verifier" as const,
    maxAttempts: 2,
  };
}

function candidate(
  profileId: string,
  patch: Record<string, unknown> = {},
) {
  return {
    profileId,
    providerConnectionId: `provider-${profileId}`,
    providerConnectionRevision: 1,
    modelProfileId: `model-${profileId}`,
    modelProfileRevision: 1,
    model: profileId,
    capabilities: ["web-search"],
    maximumPrivacyClass: "restricted",
    local: false,
    enabled: true,
    health: "ready",
    circuit: "closed",
    quotaAvailable: true,
    concurrencyAvailable: true,
    estimatedCostMicrousd: 100,
    expectedLatencyMs: 100,
    reliabilityPermille: 950,
    reasoningEfforts: ["high"],
    ...patch,
  };
}
