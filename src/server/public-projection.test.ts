import { describe, expect, it } from "vitest";

import type {
  FramedLogPageDto,
  RuntimeSessionRecordDto,
} from "@/agent-host/protocol";
import type {
  Message,
  Project,
  Thread,
  WorkRun,
} from "@/core/types";
import {
  toPublicMessage,
  toPublicProject,
  toPublicRun,
  toPublicRuntimeOutputPage,
  toPublicRuntimeSession,
  toPublicThread,
} from "./public-projection";

const TIMESTAMP = "2026-07-18T00:00:00.000Z";

describe("public API projection", () => {
  it("whitelists Message and Run fields without server workspace provenance", () => {
    const project = {
      id: "project-public",
      name: "Public project",
      description: "safe description",
      instructions: "safe instructions",
      sensitivity: "internal",
      status: "active",
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    } satisfies Project;
    const thread = {
      id: "thread-public",
      projectId: project.id,
      title: "Public thread",
      mode: "chat",
      status: "active",
      temporary: false,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    } satisfies Thread;
    const message = {
      id: "message-public",
      threadId: "thread-public",
      role: "assistant",
      content: "safe response",
      status: "completed",
      metadata: {
        startedAt: TIMESTAMP,
        reasoningEffort: "medium",
        managedToolRunId: "chat-tool:message-public",
        managedToolInvocationCount: 2,
        managedToolModelRequestCount: 3,
        workspaceDir: "C:\\server\\private-workspace",
        executionSnapshot: {
          policyHash: "private-policy-hash",
        },
      },
      runtimeChat: {
        permissionPolicyHash: "private-runtime-policy-hash",
        promptHash: "private-prompt-hash",
      },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    } as unknown as Message;
    const run = {
      id: "run-public",
      projectId: "project-public",
      threadId: "thread-public",
      mode: "work",
      sensitivity: "internal",
      objective: "safe objective",
      status: "completed",
      approvalRequired: true,
      executionSnapshot: {
        schemaVersion: 1,
        resolutionStatus: "resolved",
        policyVersion: "v1",
        policyHash: "private-run-policy-hash",
        toolGrant: [],
        capturedAt: TIMESTAMP,
      },
      metadata: {
        workspaceDir: "C:\\server\\private-workspace",
        planOrigin: "recovered",
        agentDisplayName: "PM Agent",
        agentDefinitionId: "agent:pm-public",
        agentDefinitionRevision: 2,
        preferredProvider: "provider:user:fixture",
        preferredModel: "fixture-main-model",
        reasoningEffort: "medium",
        plannerAgentAssignment: {
          agentDisplayName: "Planning Agent",
          agentDefinitionId: "agent:planning-public",
          agentDefinitionRevision: 5,
          providerId: "provider:user:planner",
          model: "fixture-planning-model",
          reasoningEffort: "high",
          credentialCanary: "private-planner-credential",
          runtimeExecution: {
            canonicalWorkspace: "C:\\server\\planner-private",
          },
        },
        verificationAssignment: {
          status: "assigned",
          agentDisplayName: "Verification Agent",
          agentDefinitionId: "agent:verification-public",
          agentDefinitionRevision: 4,
          providerId: "provider:user:fixture",
          model: "fixture-verifier",
          reasoningEffort: "high",
          credentialCanary: "private-verifier-credential",
        },
        completionAssessment: {
          outcome: "needs_review",
          planOrigin: "recovered",
          verification: {
            status: "failed",
            notes: ["Official evidence is incomplete."],
            agent: "Verification Agent",
            provider: "provider:user:fixture",
            model: "fixture-verifier",
          },
          totalTasks: 1,
          completedTasks: 1,
          failedTasks: 0,
          skippedTasks: 0,
          notes: ["Review the evidence."],
        },
      },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    } satisfies WorkRun;
    Object.assign(message as unknown as Record<string, unknown>, {
      workspaceDir: "C:\\server\\top-level-message-private",
      promptHash: "top-level-message-prompt-hash",
      credentialCanary: "top-level-message-credential",
    });
    Object.assign(run as unknown as Record<string, unknown>, {
      workspaceDir: "C:\\server\\top-level-run-private",
      permissionPolicyHash: "top-level-run-policy-hash",
      credentialCanary: "top-level-run-credential",
    });
    Object.assign(project as unknown as Record<string, unknown>, {
      workspaceDir: "C:\\server\\top-level-project-private",
      credentialCanary: "top-level-project-credential",
    });
    Object.assign(thread as unknown as Record<string, unknown>, {
      workspaceBindingId: "top-level-thread-workspace",
      credentialCanary: "top-level-thread-credential",
    });

    const publicProject = toPublicProject(project);
    const publicThread = toPublicThread(thread);
    const publicMessage = toPublicMessage(message);
    const publicRun = toPublicRun({
      ...run,
      deploymentProposal: {
        schemaVersion: 1,
        kind: "deployment-readiness",
        state: "ready-for-review",
        generatedAt: TIMESTAMP,
        mutation: { status: "not-authorized", executable: false },
        readiness: { status: "ready-for-review", blockers: [] },
        evidence: {
          deployerTaskStatus: "completed",
          verificationStatus: "passed",
          currentRunArtifacts: 1,
          verifiedCompletedRuns: 1,
          projectWorktreeResultTasks: 1,
          artifactIntegrityStatus: "verified",
          artifactEvidenceCommitment: "d".repeat(64),
        },
        requiredChecks: [
          { id: "rollback-plan", status: "verified", evidenceCount: 1 },
          { id: "pre-deploy-health", status: "missing", evidenceCount: 0 },
          { id: "post-deploy-health", status: "missing", evidenceCount: 0 },
          { id: "exact-payload-approval", status: "user-action-required", evidenceCount: 0 },
        ],
        allowedNextActions: ["review", "prepare-r2-forge"],
        blockedActions: ["deploy", "merge", "delete"],
        source: {
          role: "deployer",
          agent: "Deployment Agent",
          provider: "provider:user:fixture",
          model: "fixture-deployer",
        },
      },
      tasks: [
        {
          id: "task-public",
          runId: run.id,
          title: "safe task",
          description: "safe description",
          role: "coder",
          agent: "Code Agent",
          agentDefinitionId: "agent:code-public",
          agentDefinitionRevision: 3,
          dependsOn: [],
          status: "completed",
          attempt: 1,
          provider: "provider:user:fixture",
          model: "fixture-code-model",
          reasoningEffort: "high",
          result: "safe task result",
          metadata: {
            workspaceDir: "C:\\server\\task-private",
            planTaskId: "plan-task-public",
            planRevision: 3,
            toolGrant: ["web-search", "INVALID TOOL", "web-search"],
            evidence: [{
              kind: "web-search",
              status: "completed",
              sources: [
                { url: "https://cesium.com/blog/releases/", domain: "cesium.com" },
                { url: "https://localhost/private", domain: "localhost" },
                { url: "https://cesium.com/private?token=hidden", domain: "cesium.com" },
              ],
            }],
            runtimeSession: {
              sessionId: "work:host-public",
              generation: 1,
              state: "completed",
              permissionPolicyHash: "private-runtime-policy-hash",
            },
            worktreeResult: {
              attemptId: "attempt-public",
              branchName: "ari/project/run/task/attempt",
              baseSha: "a".repeat(40),
              commitSha: "b".repeat(40),
              artifacts: [{
                artifactId: "artifact:public",
                path: "src/result.txt",
                contentSha256: "c".repeat(64),
                byteCount: 12,
                mediaType: "text/plain; charset=utf-8",
                canonicalPath: "C:\\server\\private-artifact",
                content: "private artifact content",
              }],
              canonicalWorktree: "C:\\server\\private-worktree",
            },
            credentialCanary: "private-task-credential",
          },
          createdAt: TIMESTAMP,
          updatedAt: TIMESTAMP,
        },
      ],
      events: [
        {
          id: "event-public",
          runId: run.id,
          type: "message",
          message: "safe event",
          data: {
            policyHash: "private-event-policy-hash",
            workspaceDir: "C:\\server\\event-private",
          },
          createdAt: TIMESTAMP,
        },
      ],
    });
    const serialized = JSON.stringify({
      publicProject,
      publicThread,
      publicMessage,
      publicRun,
    });

    expect(publicMessage.metadata).toEqual({
      startedAt: TIMESTAMP,
      reasoningEffort: "medium",
      managedToolRunId: "chat-tool:message-public",
      managedToolInvocationCount: 2,
      managedToolModelRequestCount: 3,
    });
    expect(publicRun).not.toHaveProperty("executionSnapshot");
    expect(publicRun).not.toHaveProperty("metadata");
    expect(publicRun).toMatchObject({
      planOrigin: "recovered",
      completion: {
        outcome: "needs_review",
        verification: {
          status: "failed",
          agent: "Verification Agent",
          provider: "provider:user:fixture",
          model: "fixture-verifier",
        },
        notes: ["Review the evidence."],
      },
      deploymentProposal: {
        state: "ready-for-review",
        mutation: { status: "not-authorized", executable: false },
        blockedActions: ["deploy", "merge", "delete"],
      },
      mainAgent: {
        displayName: "PM Agent",
        agentDefinitionId: "agent:pm-public",
        agentDefinitionRevision: 2,
        provider: "provider:user:fixture",
        model: "fixture-main-model",
        reasoningEffort: "medium",
      },
      planningAgent: {
        displayName: "Planning Agent",
        agentDefinitionId: "agent:planning-public",
        agentDefinitionRevision: 5,
        provider: "provider:user:planner",
        model: "fixture-planning-model",
        reasoningEffort: "high",
      },
      verificationAssignment: {
        status: "assigned",
        agent: "Verification Agent",
        agentDefinitionId: "agent:verification-public",
        agentDefinitionRevision: 4,
        provider: "provider:user:fixture",
        model: "fixture-verifier",
        reasoningEffort: "high",
      },
    });
    expect(publicRun.tasks?.[0]).toMatchObject({
      agent: "Code Agent",
      agentDefinitionId: "agent:code-public",
      agentDefinitionRevision: 3,
      provider: "provider:user:fixture",
      model: "fixture-code-model",
      reasoningEffort: "high",
      result: "safe task result",
      planTaskId: "plan-task-public",
      planRevision: 3,
      toolGrant: ["web-search"],
      evidence: [{
        kind: "web-search",
        status: "completed",
        sources: [{ url: "https://cesium.com/blog/releases/", domain: "cesium.com" }],
      }],
      runtimeSession: {
        sessionId: "work:host-public",
        generation: 1,
        state: "completed",
      },
      worktreeResult: {
        attemptId: "attempt-public",
        branchName: "ari/project/run/task/attempt",
        baseSha: "a".repeat(40),
        commitSha: "b".repeat(40),
        artifacts: [{
          artifactId: "artifact:public",
          path: "src/result.txt",
          contentSha256: "c".repeat(64),
          byteCount: 12,
          mediaType: "text/plain; charset=utf-8",
        }],
      },
    });
    expect(publicRun.tasks?.[0]).not.toHaveProperty("metadata");
    expect(publicRun.events?.[0]).not.toHaveProperty("data");
    expect(serialized).not.toContain("private-workspace");
    expect(serialized).not.toContain("private-policy-hash");
    expect(serialized).not.toContain("private-prompt-hash");
    expect(serialized).not.toContain("top-level-message-private");
    expect(serialized).not.toContain("top-level-message-prompt-hash");
    expect(serialized).not.toContain("top-level-message-credential");
    expect(serialized).not.toContain("top-level-run-private");
    expect(serialized).not.toContain("top-level-run-policy-hash");
    expect(serialized).not.toContain("top-level-run-credential");
    expect(serialized).not.toContain("top-level-project-private");
    expect(serialized).not.toContain("top-level-project-credential");
    expect(serialized).not.toContain("top-level-thread-workspace");
    expect(serialized).not.toContain("top-level-thread-credential");
    expect(serialized).not.toContain("private-verifier-credential");
    expect(serialized).not.toContain("private-planner-credential");
    expect(serialized).not.toContain("planner-private");
    expect(serialized).not.toContain("private-task-credential");
    expect(serialized).not.toContain("private-runtime-policy-hash");
    expect(serialized).not.toContain("private-artifact");
    expect(serialized).not.toContain("private artifact content");
    expect(serialized).not.toContain("private-worktree");
    expect(serialized).not.toContain("localhost/private");
    expect(serialized).not.toContain("token=hidden");
  });

  it("projects Runtime session status without launch or policy bindings", () => {
    const session = {
      sessionId: "runtime-public",
      runtimeKind: "codex-cli",
      resultConsumer: "none",
      projectId: "project-public",
      threadId: "thread-public",
      agentSessionId: "agent-session-private",
      runtimeProfileId: "runtime-profile-private",
      runtimeProfileRevision: 1,
      modelProfileId: "model-profile-private",
      modelProfileRevision: 1,
      requestedModel: "gpt-test",
      resolvedModel: "gpt-test",
      requestedReasoning: "medium",
      resolvedReasoning: "medium",
      workspaceBindingId: "workspace-binding-private",
      permissionPolicyId: "policy-private",
      permissionPolicyHash: "a".repeat(64),
      effectiveSandbox: "read-only",
      promptHash: "b".repeat(64),
      promptByteCount: 12,
      generation: 1,
      state: "running",
      version: 2,
      lastOutputSequence: 0,
      outputCheckpoint: { sequence: 0 },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      startedAt: TIMESTAMP,
    } satisfies RuntimeSessionRecordDto;

    const projection = toPublicRuntimeSession(session);
    const serialized = JSON.stringify(projection);
    expect(projection).toMatchObject({
      sessionId: session.sessionId,
      state: "running",
      resolvedModel: "gpt-test",
    });
    expect(serialized).not.toContain("agent-session-private");
    expect(serialized).not.toContain("runtime-profile-private");
    expect(serialized).not.toContain("workspace-binding-private");
    expect(serialized).not.toContain(session.permissionPolicyHash);
    expect(serialized).not.toContain(session.promptHash);
  });

  it("projects Runtime output by frame kind while preserving the source cursor", () => {
    const payloads = [
      {
        kind: "status" as const,
        payload: JSON.stringify({
          source: "codex-jsonl",
          state: "started",
          threadId: "private-codex-thread",
        }),
      },
      {
        kind: "message" as const,
        payload: JSON.stringify({
          text: "safe final response",
          itemId: "private-codex-item",
          credentialCanary: "private-message-field",
        }),
      },
      {
        kind: "stderr" as const,
        payload: "private raw stderr",
      },
      {
        kind: "usage" as const,
        payload: JSON.stringify({
          source: "cli_reported",
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
          privateCounter: 99,
        }),
      },
      {
        kind: "terminal" as const,
        payload: JSON.stringify({
          state: "completed",
          exitCode: 0,
          privateProcessId: 4242,
        }),
      },
      {
        kind: "stderr" as const,
        payload: "private hidden tail",
      },
    ];
    const page = {
      sessionId: "runtime-output-public",
      generation: 1,
      frames: payloads.map((item, index) => ({
        sessionId: "runtime-output-public",
        generation: 1,
        sequence: index + 1,
        kind: item.kind,
        byteLength: Buffer.byteLength(item.payload),
        sha256: "a".repeat(64),
        payload: item.payload,
      })),
      cursor: {
        sessionId: "runtime-output-public",
        generation: 1,
        sequence: 6,
      },
      nextSequence: 7,
      hasMore: false,
      tornTail: false,
      gap: {
        reason: "checkpoint-hash-mismatch",
        expectedSequence: 4,
        actualSequence: 4,
        expectedHash: "b".repeat(64),
        actualHash: "c".repeat(64),
        byteOffset: 512,
      },
    } satisfies FramedLogPageDto;

    const projection = toPublicRuntimeOutputPage(page, {
      completedFinalText: "safe final response",
      terminalAuthority: {
        state: "completed",
        exitCode: 0,
      },
    });
    const serialized = JSON.stringify(projection);

    expect(projection).toMatchObject({
      sessionId: page.sessionId,
      scannedThroughSequence: 6,
      nextSequence: 7,
      suppressedFrameCount: 2,
      frames: [
        { sequence: 1, kind: "status", payload: { state: "started" } },
        {
          sequence: 2,
          kind: "message",
          payload: { text: "safe final response" },
        },
        {
          sequence: 4,
          kind: "usage",
          payload: {
            source: "cli_reported",
            inputTokens: 10,
            outputTokens: 2,
            totalTokens: 12,
          },
        },
        {
          sequence: 5,
          kind: "terminal",
          payload: { state: "completed", exitCode: 0 },
        },
      ],
    });
    expect(projection.gap).not.toHaveProperty("expectedHash");
    expect(projection.gap).not.toHaveProperty("actualHash");
    expect(serialized).not.toContain("private-codex-thread");
    expect(serialized).not.toContain("private-codex-item");
    expect(serialized).not.toContain("private-message-field");
    expect(serialized).not.toContain("private raw stderr");
    expect(serialized).not.toContain("private hidden tail");
    expect(serialized).not.toContain("privateCounter");
    expect(serialized).not.toContain("privateProcessId");
    expect(serialized).not.toContain("b".repeat(64));
    expect(serialized).not.toContain("c".repeat(64));

    expect(() =>
      toPublicRuntimeOutputPage(
        {
          ...page,
          frames: [
            {
              ...page.frames[0],
              payload: JSON.stringify({ state: 123 }),
            },
          ],
          cursor: { ...page.cursor, sequence: 1 },
          nextSequence: 2,
        },
        {
          completedFinalText: "safe final response",
        },
      ),
    ).toThrow("invalid public frame");

    expect(() => toPublicRuntimeOutputPage(page)).toThrow(
      "terminal frame is not backed by the authoritative session state",
    );
    for (const terminalAuthority of [
      { state: "failed" as const, exitCode: 0 },
      { state: "completed" as const, exitCode: 1 },
    ]) {
      expect(() =>
        toPublicRuntimeOutputPage(page, {
          completedFinalText: "safe final response",
          terminalAuthority,
        }),
      ).toThrow(
        "terminal frame is not backed by the authoritative session state",
      );
    }

    const unconfirmed = toPublicRuntimeOutputPage({
      ...page,
      frames: page.frames.filter((frame) => frame.kind !== "terminal"),
    });
    expect(
      unconfirmed.frames.some((frame) => frame.kind === "message"),
    ).toBe(false);
    expect(unconfirmed.suppressedFrameCount).toBe(3);

    expect(() =>
      toPublicRuntimeOutputPage({
        ...page,
        frames: [
          {
            ...page.frames[1],
            payload: JSON.stringify({ text: 123 }),
          },
        ],
        cursor: { ...page.cursor, sequence: 2 },
        nextSequence: 3,
      }),
    ).toThrow("invalid public frame");
  });

  it("projects only sanitized public Web Search evidence", () => {
    const payload = JSON.stringify({
      state: "completed",
      itemId: "private-search-item",
      query: "private query",
      sources: [{ url: "https://cesium.com/blog/releases/", domain: "cesium.com", title: "ignored" }],
    });
    const page = {
      sessionId: "runtime-search-public",
      generation: 1,
      frames: [{
        sessionId: "runtime-search-public",
        generation: 1,
        sequence: 1,
        kind: "web-search" as const,
        byteLength: Buffer.byteLength(payload),
        sha256: "a".repeat(64),
        payload,
      }],
      cursor: { sessionId: "runtime-search-public", generation: 1, sequence: 1 },
      nextSequence: 2,
      hasMore: false,
      tornTail: false,
    } satisfies FramedLogPageDto;

    const projection = toPublicRuntimeOutputPage(page);
    expect(projection.frames).toEqual([{
      sequence: 1,
      kind: "web-search",
      payload: {
        state: "completed",
        sources: [{ url: "https://cesium.com/blog/releases/", domain: "cesium.com" }],
      },
    }]);
    expect(JSON.stringify(projection)).not.toContain("private query");
    expect(JSON.stringify(projection)).not.toContain("private-search-item");
    expect(JSON.stringify(projection)).not.toContain("title");

    const unsafePayload = JSON.stringify({
      state: "completed",
      sources: [{ url: "https://localhost/private", domain: "localhost" }],
    });
    expect(() => toPublicRuntimeOutputPage({
      ...page,
      frames: [{ ...page.frames[0], payload: unsafePayload, byteLength: Buffer.byteLength(unsafePayload) }],
    })).toThrow("invalid public frame");
  });
});
