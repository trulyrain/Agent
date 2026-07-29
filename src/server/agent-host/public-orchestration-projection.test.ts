import { describe, expect, it } from "vitest";

import { toPublicOrchestrationSnapshot } from "./public-orchestration-projection";

const NOW = "2026-07-25T12:00:00.000Z";

describe("public orchestration projection", () => {
  it("whitelists lifecycle provenance without hashes, paths, prompts or Host fences", () => {
    const projected = toPublicOrchestrationSnapshot(snapshot(), {
      runId: "run-one",
      projectId: "project-one",
      threadId: "thread-one",
    });
    expect(projected).toMatchObject({
      schemaVersion: 1,
      run: {
        runId: "run-one",
        projectId: "project-one",
        threadId: "thread-one",
        state: "completed",
      },
      attempts: [{
        attemptId: "attempt-one",
        agentDefinitionId: "agent-research",
        providerConnectionId: "provider-research",
        modelProfileId: "model-research",
        reasoningEffort: "high",
        state: "completed",
      }],
      usage: [{
        source: "provider",
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
      }],
    });
    const serialized = JSON.stringify(projected);
    for (const forbidden of [
      "promptHash",
      "private-prompt-hash",
      "policy_snapshot_hash",
      "private-policy-hash",
      "result_evidence_hash",
      "private-evidence-hash",
      "dispatch_id",
      "private-dispatch",
      "owner_host_id",
      "private-owner",
      "lease_expires_at_ms",
      "C:\\private\\workspace",
      "credentialCanary",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("fails closed on cross-Run ownership and dangling usage", () => {
    const wrongThread = snapshot();
    wrongThread.run.thread_id = "thread-other";
    expect(() =>
      toPublicOrchestrationSnapshot(wrongThread, {
        runId: "run-one",
        projectId: "project-one",
        threadId: "thread-one",
      }),
    ).toThrow("ownership");

    const dangling = snapshot();
    dangling.usage[0]!.attempt_id = "attempt-other";
    expect(() =>
      toPublicOrchestrationSnapshot(dangling, {
        runId: "run-one",
        projectId: "project-one",
        threadId: "thread-one",
      }),
    ).toThrow("references");
  });
});

function snapshot() {
  return {
    run: {
      run_id: "run-one",
      project_id: "project-one",
      thread_id: "thread-one",
      parent_run_id: null,
      revision_number: 1,
      state: "completed",
      current_plan_revision: 1,
      budget_limit_microusd: null,
      budget_reserved_microusd: 0,
      budget_settled_microusd: 0,
      created_at: NOW,
      updated_at: NOW,
      terminal_at: NOW,
      request_hash: "private-prompt-hash",
      policy_snapshot_hash: "private-policy-hash",
      workspace_path: "C:\\private\\workspace",
      credentialCanary: "private-credential",
    },
    tasks: [{
      run_id: "run-one",
      plan_revision: 1,
      task_id: "task-one",
      role: "researcher",
      state: "completed",
      max_attempts: 2,
      current_attempt_number: 1,
      task_version: 5,
      created_at: NOW,
      updated_at: NOW,
      terminal_at: NOW,
      title_hash: "private-title-hash",
    }],
    attempts: [{
      attempt_id: "attempt-one",
      run_id: "run-one",
      plan_revision: 1,
      task_id: "task-one",
      attempt_number: 1,
      dispatch_id: "private-dispatch",
      agent_definition_id: "agent-research",
      agent_definition_revision: 2,
      provider_connection_id: "provider-research",
      provider_connection_revision: 3,
      model_profile_id: "model-research",
      model_profile_revision: 4,
      runtime_profile_id: null,
      runtime_profile_revision: null,
      reasoning_effort: "high",
      state: "completed",
      failure_code: null,
      created_at: NOW,
      updated_at: NOW,
      terminal_at: NOW,
      result_evidence_hash: "private-evidence-hash",
      owner_host_id: "private-owner",
      lease_expires_at_ms: 123,
    }],
    gates: [],
    usage: [{
      usage_id: "usage-one",
      attempt_id: "attempt-one",
      source: "provider",
      state: "settled",
      input_tokens: 12,
      output_tokens: 8,
      total_tokens: 20,
      cost_microusd: 0,
      reservation_microusd: 0,
      created_at: NOW,
      settled_at: NOW,
      usage_hash: "private-usage-hash",
    }],
  };
}
