import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type {
  AgentDefinition,
  ModelProfile,
  RuntimeProfile,
  WorkspaceBinding,
} from "@/core/registry";
import type {
  BeginAuthorizedRuntimeChatInput,
  RollbackAuthorizedRuntimeChatInput,
} from "./store";
import {
  AriJsonStore,
  StoreConflictError,
  StoreCorruptError,
  StoreValidationError,
} from "./store";

const tempDirs: string[] = [];
const FIXTURE_TIME = "2026-07-18T00:00:00.000Z";

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(path.resolve(os.tmpdir()))) {
      throw new Error(`Refusing to clean non-temp test directory: ${resolved}`);
    }
    await rm(resolved, { recursive: true, force: true });
  }
});

describe("AriJsonStore authorized Runtime Chat", () => {
  it("atomically creates one AgentSession/message pair and replays identical starts after restart", async () => {
    const fixture = await createAuthorizedFixture();

    const starts = await Promise.all(
      Array.from({ length: 12 }, () =>
        fixture.store.beginAuthorizedRuntimeChat(fixture.input),
      ),
    );

    expect(starts.filter((result) => !result.replayed)).toHaveLength(1);
    expect(new Set(starts.map((result) => result.userMessage.id)).size).toBe(1);
    expect(
      new Set(starts.map((result) => result.assistantMessage.id)).size,
    ).toBe(1);
    expect(new Set(starts.map((result) => result.agentSession.id)).size).toBe(1);
    expect(new Set(starts.map((result) => result.binding.agentSessionId))).toEqual(
      new Set([starts[0].agentSession.id]),
    );

    const snapshot = await fixture.store.snapshot();
    expect(fixture.store.lastCompatibilityBackupPath).toBeDefined();
    const compatibilityBackup = JSON.parse(
      await readFile(
        fixture.store.lastCompatibilityBackupPath!,
        "utf8",
      ),
    ) as {
      version: number;
      messages: unknown[];
      agentSessions: Array<{ schemaVersion?: unknown }>;
    };
    expect(compatibilityBackup).toMatchObject({
      version: 4,
      messages: [],
      agentSessions: [],
    });
    expect(
      compatibilityBackup.agentSessions.some(
        (session) => session.schemaVersion === 2,
      ),
    ).toBe(false);
    expect(snapshot.messages).toHaveLength(2);
    expect(snapshot.agentSessions).toHaveLength(1);
    expect(snapshot.agentSessions[0]).toMatchObject({
      schemaVersion: 2,
      scope: "chat",
      projectId: fixture.projectId,
      executionProjectId: fixture.projectId,
      threadId: fixture.threadId,
      responseId: fixture.input.responseId,
      state: "created",
      revision: 1,
      permissionPolicyId: "policy:default:ask",
      permissionPolicySnapshot: {
        schemaVersion: 1,
        scope: "chat-runtime",
        agentDefinitionId: fixture.agent.id,
        agentDefinitionRevision: fixture.agent.revision,
        permissionPolicyId: "policy:default:ask",
        approvalMode: "ask",
        workspaceAccess: "read",
        toolAllowlist: [],
        effectiveSandbox: "read-only",
      },
    });
    expect(starts[0].binding).toMatchObject({
      schemaVersion: 2,
      agentSessionId: starts[0].agentSession.id,
      executionProjectId: fixture.projectId,
      agentDefinitionId: fixture.agent.id,
      agentDefinitionRevision: fixture.agent.revision,
      runtimeProfileId: fixture.runtime.id,
      runtimeProfileRevision: fixture.runtime.revision,
      modelProfileId: fixture.model.id,
      modelProfileRevision: fixture.model.revision,
      workspaceBindingId: fixture.workspace.id,
      workspaceBindingRevision: fixture.workspace.revision,
      permissionPolicyHash: starts[0].agentSession.permissionPolicyHash,
    });

    const restarted = new AriJsonStore({
      dataDir: fixture.directory,
      registryEnvironment: {},
    });
    await restarted.initialize();
    expect(restarted.lastCompatibilityBackupPath).toBeUndefined();
    const replayed = await restarted.beginAuthorizedRuntimeChat(fixture.input);

    expect(replayed).toMatchObject({
      replayed: true,
      userMessage: { id: starts[0].userMessage.id },
      assistantMessage: {
        id: starts[0].assistantMessage.id,
        status: "pending",
      },
      agentSession: { id: starts[0].agentSession.id, state: "created" },
      binding: { agentSessionId: starts[0].agentSession.id },
    });
    expect((await restarted.snapshot()).messages).toHaveLength(2);
    expect((await restarted.snapshot()).agentSessions).toHaveLength(1);
  });

  it("uses the begin input snapshot captured before a queued Store mutation can observe caller changes", async () => {
    const fixture = await createAuthorizedFixture();
    const mutationEntered = deferred();
    const releaseMutation = deferred();
    const blocker = fixture.store.mutateRegistry(async () => {
      mutationEntered.resolve();
      await releaseMutation.promise;
    });
    await mutationEntered.promise;

    const callerInput = structuredClone(fixture.input);
    const expectedInput = structuredClone(callerInput);
    const pending = fixture.store.beginAuthorizedRuntimeChat(callerInput);
    // Let mutate() enqueue behind the active mutation while its detached
    // request snapshot has already been captured.
    await Promise.resolve();

    callerInput.threadId = "thread-mutated-after-begin-call";
    callerInput.responseId = "response-mutated-after-begin-call";
    callerInput.userContent = "mutated user content after begin call";
    callerInput.authorization.modelProfileId =
      "model:mutated-after-begin-call";
    callerInput.authorization.modelProfileRevision += 100;
    callerInput.authorization.workspaceBindingId =
      "workspace:mutated-after-begin-call";
    callerInput.execution.runtimeSessionId =
      "runtime-session-mutated-after-begin-call";
    callerInput.execution.promptHash = "e".repeat(64);
    callerInput.execution.promptByteCount += 100;

    releaseMutation.resolve();
    await blocker;
    const started = await pending;

    expect(started.userMessage).toMatchObject({
      threadId: expectedInput.threadId,
      content: expectedInput.userContent,
      status: "completed",
    });
    expect(started.assistantMessage).toMatchObject({
      threadId: expectedInput.threadId,
      status: "pending",
      runtimeChat: {
        responseId: expectedInput.responseId,
      },
    });
    expect(started.binding).toMatchObject({
      runtimeSessionId: expectedInput.execution.runtimeSessionId,
      modelProfileId: expectedInput.authorization.modelProfileId,
      modelProfileRevision:
        expectedInput.authorization.modelProfileRevision,
      workspaceBindingId:
        expectedInput.authorization.workspaceBindingId,
      promptHash: expectedInput.execution.promptHash,
      promptByteCount: expectedInput.execution.promptByteCount,
    });
    expect(started.agentSession).toMatchObject({
      threadId: expectedInput.threadId,
      responseId: expectedInput.responseId,
      modelProfileId: expectedInput.authorization.modelProfileId,
      modelProfileRevision:
        expectedInput.authorization.modelProfileRevision,
      workspaceBindingId:
        expectedInput.authorization.workspaceBindingId,
    });

    const persisted = JSON.stringify(await fixture.store.snapshot());
    expect(persisted).not.toContain("mutated-after-begin-call");
    expect(persisted).not.toContain("mutated user content after begin call");
  });

  it("replays the captured start after mutable Registry metadata advances", async () => {
    const fixture = await createAuthorizedFixture();
    const started = await fixture.store.beginAuthorizedRuntimeChat(
      fixture.input,
    );
    await fixture.store.mutateRegistry((registry) => {
      const agent = registry.agentDefinitions.find(
        (item) => item.id === fixture.agent.id,
      );
      const runtime = registry.runtimeProfiles.find(
        (item) => item.id === fixture.runtime.id,
      );
      const model = registry.modelProfiles.find(
        (item) => item.id === fixture.model.id,
      );
      if (!agent || !runtime || !model) throw new Error("fixture");
      agent.revision += 1;
      agent.instructionsHash = "advanced-instructions-hash";
      runtime.revision += 1;
      runtime.version = "advanced-test-only";
      model.revision += 1;
      model.contextWindow = 32_000;
    });

    await expect(
      fixture.store.beginAuthorizedRuntimeChat(fixture.input),
    ).resolves.toMatchObject({
      replayed: true,
      userMessage: { id: started.userMessage.id },
      assistantMessage: { id: started.assistantMessage.id },
      agentSession: {
        id: started.agentSession.id,
        agentDefinitionRevision: fixture.agent.revision,
        runtimeProfileRevision: fixture.runtime.revision,
        modelProfileRevision: fixture.model.revision,
      },
    });
  });

  it("rejects response replay payload, attempt, and authorization drift with zero writes", async () => {
    const fixture = await createAuthorizedFixture();
    await fixture.store.beginAuthorizedRuntimeChat(fixture.input);
    const before = await fixture.store.snapshot();
    const driftedInputs: BeginAuthorizedRuntimeChatInput[] = [
      {
        ...structuredClone(fixture.input),
        userContent: "같은 responseId의 다른 사용자 입력",
      },
      {
        ...structuredClone(fixture.input),
        execution: {
          ...fixture.input.execution,
          promptHash: "c".repeat(64),
        },
      },
      {
        ...structuredClone(fixture.input),
        authorization: {
          ...fixture.input.authorization,
          modelProfileRevision:
            fixture.input.authorization.modelProfileRevision + 1,
        },
      },
    ];

    for (const drifted of driftedInputs) {
      await expect(
        fixture.store.beginAuthorizedRuntimeChat(drifted),
      ).rejects.toBeInstanceOf(StoreConflictError);
      expect(await fixture.store.snapshot()).toEqual(before);
    }
  });

  it("rejects a different response that reuses the same Runtime session generation", async () => {
    const fixture = await createAuthorizedFixture();
    await fixture.store.beginAuthorizedRuntimeChat(fixture.input);
    const secondThread = await fixture.store.createThread({
      projectId: fixture.projectId,
      mode: "chat",
    });
    const before = await fixture.store.snapshot();

    await expect(
      fixture.store.beginAuthorizedRuntimeChat({
        ...structuredClone(fixture.input),
        threadId: secondThread.id,
        responseId: "response-authorized-runtime-collision-2",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);

    expect(await fixture.store.snapshot()).toEqual(before);
  });

  it("rejects a caller-selected Host generation before writing", async () => {
    const fixture = await createAuthorizedFixture();
    const input = structuredClone(fixture.input);
    input.execution.generation = 2;
    const before = await fixture.store.snapshot();

    await expect(
      fixture.store.beginAuthorizedRuntimeChat(input),
    ).rejects.toBeInstanceOf(StoreValidationError);
    expect(await fixture.store.snapshot()).toEqual(before);
  });

  it("rejects a prompt larger than the bounded Host broker before writing", async () => {
    const fixture = await createAuthorizedFixture();
    const input = structuredClone(fixture.input);
    input.execution.promptByteCount = 1024 * 1024 + 1;
    const before = await fixture.store.snapshot();

    await expect(
      fixture.store.beginAuthorizedRuntimeChat(input),
    ).rejects.toBeInstanceOf(StoreValidationError);
    expect(await fixture.store.snapshot()).toEqual(before);
  });

  it("accepts a managed binding while preserving an effective read-only policy", async () => {
    const fixture = await createAuthorizedFixture({
      workspaceAccess: "write",
    });

    const started = await fixture.store.beginAuthorizedRuntimeChat(
      fixture.input,
    );

    expect(started.agentSession.permissionPolicySnapshot).toMatchObject({
      workspaceAccess: "read",
      effectiveSandbox: "read-only",
    });
    expect(started.binding.workspaceBindingId).toBe(fixture.workspace.id);
  });

  it("rolls back only an unstarted prepared session and message pair", async () => {
    const fixture = await createAuthorizedFixture();
    const started = await fixture.store.beginAuthorizedRuntimeChat(
      fixture.input,
    );
    await expect(
      fixture.store.updateThread(fixture.threadId, { mode: "work" }),
    ).rejects.toBeInstanceOf(StoreConflictError);

    await expect(
      fixture.store.rollbackAuthorizedRuntimeChatStart({
        threadId: fixture.threadId,
        responseId: fixture.input.responseId,
        binding: started.binding,
      }),
    ).resolves.toEqual({ rolledBack: true });
    expect((await fixture.store.snapshot()).messages).toHaveLength(0);
    expect((await fixture.store.snapshot()).agentSessions).toHaveLength(0);
    await expect(
      fixture.store.rollbackAuthorizedRuntimeChatStart({
        threadId: fixture.threadId,
        responseId: fixture.input.responseId,
        binding: started.binding,
      }),
    ).resolves.toEqual({ rolledBack: false });
  });

  it("uses the rollback binding snapshot captured before a queued Store mutation can observe caller changes", async () => {
    const fixture = await createAuthorizedFixture();
    const started = await fixture.store.beginAuthorizedRuntimeChat(
      fixture.input,
    );
    const mutationEntered = deferred();
    const releaseMutation = deferred();
    const blocker = fixture.store.mutateRegistry(async () => {
      mutationEntered.resolve();
      await releaseMutation.promise;
    });
    await mutationEntered.promise;

    const rollbackInput: RollbackAuthorizedRuntimeChatInput = {
      threadId: fixture.threadId,
      responseId: fixture.input.responseId,
      binding: structuredClone(started.binding),
    };
    const expectedInput = structuredClone(rollbackInput);
    const pending =
      fixture.store.rollbackAuthorizedRuntimeChatStart(rollbackInput);
    // Let mutate() enqueue behind the active mutation after rollback has
    // validated and detached its full binding.
    await Promise.resolve();

    rollbackInput.threadId = "thread-mutated-after-rollback-call";
    rollbackInput.responseId = "response-mutated-after-rollback-call";
    rollbackInput.binding.agentSessionId =
      "agent-session-mutated-after-rollback-call";
    rollbackInput.binding.runtimeSessionId =
      "runtime-session-mutated-after-rollback-call";
    rollbackInput.binding.executionProjectId =
      "project-mutated-after-rollback-call";
    rollbackInput.binding.permissionPolicyHash = "f".repeat(64);

    releaseMutation.resolve();
    await blocker;
    await expect(pending).resolves.toEqual({ rolledBack: true });

    expect(expectedInput.binding.agentSessionId).toBe(
      started.agentSession.id,
    );
    const snapshot = await fixture.store.snapshot();
    expect(snapshot.messages).toHaveLength(0);
    expect(snapshot.agentSessions).toHaveLength(0);
    expect(JSON.stringify(snapshot)).not.toContain(
      "mutated-after-rollback-call",
    );
  });

  it("rolls back an exact prepared start once after Store restart", async () => {
    const fixture = await createAuthorizedFixture();
    const started = await fixture.store.beginAuthorizedRuntimeChat(
      fixture.input,
    );
    const restarted = new AriJsonStore({
      dataDir: fixture.directory,
      registryEnvironment: {},
    });
    await restarted.initialize();

    const rollbackInput = {
      threadId: fixture.threadId,
      responseId: fixture.input.responseId,
      binding: started.binding,
    };
    await expect(
      restarted.rollbackAuthorizedRuntimeChatStart(rollbackInput),
    ).resolves.toEqual({ rolledBack: true });
    await expect(
      restarted.rollbackAuthorizedRuntimeChatStart(rollbackInput),
    ).resolves.toEqual({ rolledBack: false });
    expect((await restarted.snapshot()).messages).toHaveLength(0);
    expect((await restarted.snapshot()).agentSessions).toHaveLength(0);
  });

  it("rejects forged rollback provenance and a Runtime-owned started session", async () => {
    const fixture = await createAuthorizedFixture();
    const started = await fixture.store.beginAuthorizedRuntimeChat(
      fixture.input,
    );
    const beforeForgery = await fixture.store.snapshot();

    await expect(
      fixture.store.rollbackAuthorizedRuntimeChatStart({
        threadId: fixture.threadId,
        responseId: fixture.input.responseId,
        binding: {
          ...started.binding,
          permissionPolicyHash: "f".repeat(64),
        },
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect(await fixture.store.snapshot()).toEqual(beforeForgery);

    await fixture.store.mutateRegistry((registry) => {
      const session = registry.agentSessions.find(
        (item) => item.id === started.agentSession.id,
      );
      if (!session || session.schemaVersion !== 2) {
        throw new Error("Expected the authorized Chat AgentSession fixture.");
      }
      session.state = "running";
      session.startedAt = session.updatedAt;
      session.revision += 1;
    });
    const beforeOwnedRollback = await fixture.store.snapshot();

    await expect(
      fixture.store.rollbackAuthorizedRuntimeChatStart({
        threadId: fixture.threadId,
        responseId: fixture.input.responseId,
        binding: started.binding,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect(await fixture.store.snapshot()).toEqual(beforeOwnedRollback);
  });

  it("rejects stale or unavailable Registry selections and unsupported reasoning with zero writes", async () => {
    const cases: Array<{
      name: string;
      fixture?: AuthorizedFixtureOptions;
      changeInput?: (input: BeginAuthorizedRuntimeChatInput) => void;
    }> = [
      {
        name: "stale Agent revision",
        changeInput: (input) => {
          input.authorization.agentDefinitionRevision += 1;
        },
      },
      {
        name: "stale Runtime revision",
        changeInput: (input) => {
          input.authorization.runtimeProfileRevision += 1;
        },
      },
      {
        name: "stale Model revision",
        changeInput: (input) => {
          input.authorization.modelProfileRevision += 1;
        },
      },
      {
        name: "stale workspace revision",
        changeInput: (input) => {
          input.authorization.workspaceBindingRevision += 1;
        },
      },
      {
        name: "unavailable Runtime",
        fixture: { runtimeAvailability: "degraded" },
      },
      {
        name: "unavailable Model",
        fixture: { modelAvailability: "unavailable" },
      },
      {
        name: "unavailable workspace",
        fixture: { workspaceStatus: "unavailable" },
      },
      {
        name: "linked-folder workspace is outside the first Host Runtime slice",
        fixture: { workspaceKind: "linked-folder" },
      },
      {
        name: "user-authored managed workspace path",
        fixture: { workspaceManagedBy: "user" },
      },
      {
        name: "unsupported reasoning",
        changeInput: (input) => {
          input.execution.requestedReasoning = "high";
          input.execution.resolvedReasoning = "high";
        },
      },
      {
        name: "manual Agent without an allowed model",
        fixture: { emptyManualModelSelection: true },
      },
      {
        name: "Agent without workspace read access",
        fixture: { agentWorkspaceAccess: "none" },
      },
    ];

    for (const testCase of cases) {
      const fixture = await createAuthorizedFixture(testCase.fixture);
      const input = structuredClone(fixture.input);
      testCase.changeInput?.(input);
      const before = await fixture.store.snapshot();

      await expect(
        fixture.store.beginAuthorizedRuntimeChat(input),
        testCase.name,
      ).rejects.toBeInstanceOf(StoreConflictError);

      expect(
        await fixture.store.snapshot(),
        `${testCase.name} must not commit a Message or AgentSession`,
      ).toEqual(before);
    }
  });

  it("settles the authorized AgentSession, Usage, and response exactly once across replay and restart", async () => {
    const fixture = await createAuthorizedFixture();
    const started = await fixture.store.beginAuthorizedRuntimeChat(fixture.input);
    const terminal = {
      schemaVersion: 1 as const,
      binding: started.binding,
      outboxEventId: "outbox-authorized-terminal-1",
      terminalSessionVersion: 7,
      terminal: {
        schemaVersion: 1 as const,
        state: "completed" as const,
        sanitizedFinalText: "검증된 Host 응답입니다.",
        usage: {
          source: "cli_reported" as const,
          inputTokens: 41,
          outputTokens: 13,
          totalTokens: 54,
          cachedInputTokens: 8,
        },
      },
    };

    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        fixture.store.reconcileRuntimeChatTerminal(terminal),
      ),
    );
    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
    expect(new Set(results.map((result) => result.assistantMessage.id))).toEqual(
      new Set([started.assistantMessage.id]),
    );
    expect(new Set(results.map((result) => result.usage?.id)).size).toBe(1);

    const snapshot = await fixture.store.snapshot();
    expect(snapshot.messages).toHaveLength(2);
    expect(snapshot.usageEntries).toHaveLength(1);
    expect(snapshot.messages.find((message) => message.role === "assistant")).toMatchObject({
      id: started.assistantMessage.id,
      status: "completed",
      content: "검증된 Host 응답입니다.",
      runtimeChat: {
        terminal: {
          outboxEventId: terminal.outboxEventId,
          terminalSessionVersion: terminal.terminalSessionVersion,
          state: "completed",
          usageRecorded: true,
        },
      },
    });
    expect(snapshot.agentSessions).toHaveLength(1);
    expect(snapshot.agentSessions[0]).toMatchObject({
      schemaVersion: 2,
      id: started.agentSession.id,
      revision: 2,
      state: "completed",
    });
    expect(snapshot.agentSessions[0].completedAt).toBeDefined();
    expect(snapshot.usageEntries[0]).toMatchObject({
      provider: started.binding.providerId,
      model: started.binding.resolvedModel,
      threadId: fixture.threadId,
      source: "cli_reported",
      costSource: "unavailable",
      inputTokens: 41,
      outputTokens: 13,
      totalTokens: 54,
      runtimeChat: {
        responseId: fixture.input.responseId,
        runtimeSessionId: started.binding.runtimeSessionId,
        generation: started.binding.generation,
        assistantMessageId: started.assistantMessage.id,
      },
    });
    await expect(
      fixture.store.rollbackAuthorizedRuntimeChatStart({
        threadId: fixture.threadId,
        responseId: fixture.input.responseId,
        binding: started.binding,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);

    const restarted = new AriJsonStore({
      dataDir: fixture.directory,
      registryEnvironment: {},
    });
    await restarted.initialize();
    await expect(
      restarted.reconcileRuntimeChatTerminal(terminal),
    ).resolves.toMatchObject({
      replayed: true,
      assistantMessage: { id: started.assistantMessage.id },
      usage: { id: snapshot.usageEntries[0].id },
    });
    const replaySnapshot = await restarted.snapshot();
    expect(replaySnapshot.messages).toHaveLength(2);
    expect(replaySnapshot.agentSessions).toHaveLength(1);
    expect(replaySnapshot.agentSessions[0]).toMatchObject({
      id: started.agentSession.id,
      revision: 2,
      state: "completed",
    });
    expect(replaySnapshot.usageEntries).toHaveLength(1);
  });

  it.each(["failed", "cancelled", "interrupted"] as const)(
    "transitions an authorized AgentSession to %s exactly once",
    async (state) => {
      const fixture = await createAuthorizedFixture();
      const started = await fixture.store.beginAuthorizedRuntimeChat(
        fixture.input,
      );
      const terminal =
        state === "failed"
          ? {
              schemaVersion: 1 as const,
              state,
              failureCode: "runtime_test_failure",
              usage: { source: "unavailable" as const },
            }
          : {
              schemaVersion: 1 as const,
              state,
              usage: { source: "unavailable" as const },
            };
      const input = {
        schemaVersion: 1 as const,
        binding: started.binding,
        outboxEventId: `outbox-authorized-${state}-1`,
        terminalSessionVersion: 4,
        terminal,
      };

      await expect(
        fixture.store.reconcileRuntimeChatTerminal(input),
      ).resolves.toMatchObject({ replayed: false });
      await expect(
        fixture.store.reconcileRuntimeChatTerminal(input),
      ).resolves.toMatchObject({ replayed: true });
      const snapshot = await fixture.store.snapshot();
      expect(snapshot.agentSessions[0]).toMatchObject({
        schemaVersion: 2,
        id: started.agentSession.id,
        revision: 2,
        state,
      });
      expect(snapshot.agentSessions[0].completedAt).toBeDefined();
      expect(snapshot.usageEntries).toHaveLength(1);
      expect(snapshot.usageEntries[0]).toMatchObject({
        source: "unavailable",
        costSource: "unavailable",
      });
    },
  );

  it("fails closed when a v2 terminal binding does not match its captured AgentSession", async () => {
    const fixture = await createAuthorizedFixture();
    const started = await fixture.store.beginAuthorizedRuntimeChat(fixture.input);
    const before = await fixture.store.snapshot();
    const terminalBase = {
      schemaVersion: 1 as const,
      outboxEventId: "outbox-authorized-mismatch-1",
      terminalSessionVersion: 3,
      terminal: {
        schemaVersion: 1 as const,
        state: "cancelled" as const,
        usage: { source: "unavailable" as const },
      },
    };

    await expect(
      fixture.store.reconcileRuntimeChatTerminal({
        ...terminalBase,
        binding: {
          ...started.binding,
          agentSessionId: "agent-session:chat:forged",
        },
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      fixture.store.reconcileRuntimeChatTerminal({
        ...terminalBase,
        binding: {
          ...started.binding,
          agentDefinitionRevision: started.binding.agentDefinitionRevision + 1,
        },
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      fixture.store.reconcileRuntimeChatTerminal({
        ...terminalBase,
        binding: {
          ...started.binding,
          permissionPolicyHash: "f".repeat(64),
        },
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      fixture.store.mutateRegistry((registry) => {
        const session = registry.agentSessions.find(
          (item) => item.id === started.agentSession.id,
        );
        if (!session || session.schemaVersion !== 2) {
          throw new Error("Expected the authorized Chat AgentSession fixture.");
        }
        session.modelProfileRevision += 1;
      }),
    ).rejects.toBeInstanceOf(StoreCorruptError);

    expect(await fixture.store.snapshot()).toEqual(before);
  });

  it("moves a terminal Chat session without changing execution provenance and cascades thread deletion", async () => {
    const fixture = await createAuthorizedFixture();
    const started = await fixture.store.beginAuthorizedRuntimeChat(fixture.input);
    await fixture.store.reconcileRuntimeChatTerminal({
      schemaVersion: 1,
      binding: started.binding,
      outboxEventId: "outbox-authorized-move-1",
      terminalSessionVersion: 2,
      terminal: {
        schemaVersion: 1,
        state: "completed",
        sanitizedFinalText: "이동 가능한 완료 응답",
        usage: {
          source: "cli_reported",
          inputTokens: 5,
          outputTokens: 7,
          totalTokens: 12,
        },
      },
    });
    const targetProject = await fixture.store.createProject({
      name: "Target project",
    });

    await fixture.store.updateThread(fixture.threadId, {
      projectId: targetProject.id,
    });

    const moved = await fixture.store.snapshot();
    const movedSession = moved.agentSessions.find(
      (session) => session.id === started.agentSession.id,
    );
    expect(await fixture.store.getThread(fixture.threadId)).toMatchObject({
      projectId: targetProject.id,
    });
    expect(movedSession).toMatchObject({
      schemaVersion: 2,
      projectId: targetProject.id,
      executionProjectId: fixture.projectId,
      threadId: fixture.threadId,
      state: "completed",
      revision: 3,
    });
    expect(
      moved.messages.find((message) => message.role === "assistant")?.runtimeChat
        ?.execution,
    ).toMatchObject({
      schemaVersion: 2,
      executionProjectId: fixture.projectId,
      agentSessionId: started.agentSession.id,
    });
    expect(
      moved.workspaceBindings.find((workspace) => workspace.id === fixture.workspace.id),
    ).toMatchObject({ projectId: fixture.projectId });

    const beforeRejectedOriginDelete = await fixture.store.snapshot();
    await expect(
      fixture.store.deleteProject(fixture.projectId),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect(await fixture.store.snapshot()).toEqual(beforeRejectedOriginDelete);

    await fixture.store.deleteThread(fixture.threadId);

    const deleted = await fixture.store.snapshot();
    expect(await fixture.store.getThread(fixture.threadId)).toBeUndefined();
    expect(deleted.messages).toHaveLength(0);
    expect(
      deleted.agentSessions.some((session) => session.id === started.agentSession.id),
    ).toBe(false);
    expect(deleted.usageEntries).toHaveLength(1);
    expect(deleted.usageEntries[0].threadId).toBeUndefined();
    expect(deleted.usageEntries[0].runtimeChat).toBeUndefined();
  });
});

interface AuthorizedFixtureOptions {
  runtimeAvailability?: RuntimeProfile["availability"];
  modelAvailability?: ModelProfile["availability"];
  workspaceStatus?: WorkspaceBinding["status"];
  workspaceKind?: WorkspaceBinding["kind"];
  workspaceAccess?: WorkspaceBinding["access"];
  workspaceManagedBy?: WorkspaceBinding["managedBy"];
  emptyManualModelSelection?: boolean;
  agentWorkspaceAccess?: AgentDefinition["workspaceAccess"];
}

async function createAuthorizedFixture(
  options: AuthorizedFixtureOptions = {},
) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-authorized-runtime-"),
  );
  tempDirs.push(directory);
  const store = new AriJsonStore({
    dataDir: directory,
    defaultProjectName: "Authorized Runtime workspace",
    registryEnvironment: {},
  });
  await store.initialize();
  const project = (await store.listProjects())[0];
  const thread = await store.createThread({
    projectId: project.id,
    mode: "chat",
  });
  const runtime: RuntimeProfile = {
    schemaVersion: 2,
    id: "runtime:user:codex-authorized-test",
    revision: 3,
    displayName: "User Codex Runtime",
    enabled: true,
    userDisabled: false,
    managedBy: "user",
    createdAt: FIXTURE_TIME,
    updatedAt: FIXTURE_TIME,
    kind: "codex-cli",
    commandRef: "codex",
    version: "test-only",
    availability: options.runtimeAvailability ?? "ready",
    supportedRoles: ["main"],
    capabilities: ["chat", "workspace-read"],
    workspaceMode: "scoped-folder",
    inputProtocol: "stdin",
    outputProtocol: "jsonl",
    maxSensitivity: "confidential",
  };
  const model: ModelProfile = {
    schemaVersion: 1,
    id: "model:user:codex-authorized-test",
    revision: 5,
    displayName: "User Codex test model",
    enabled: true,
    userDisabled: false,
    managedBy: "user",
    createdAt: FIXTURE_TIME,
    updatedAt: FIXTURE_TIME,
    runtimeProfileId: runtime.id,
    modelId: "gpt-authorized-test",
    capabilities: ["chat"],
    reasoningEfforts: ["medium"],
    contextWindowSource: "unknown",
    availability: options.modelAvailability ?? "verified",
    usageSource: "cli_reported",
  };
  const agent: AgentDefinition = {
    schemaVersion: 2,
    id: "agent:user:main-authorized-test",
    revision: 7,
    displayName: "User Main Agent",
    enabled: true,
    userDisabled: false,
    managedBy: "user",
    createdAt: FIXTURE_TIME,
    updatedAt: FIXTURE_TIME,
    familyId: "agent-family:user:main-authorized-test",
    isCurrent: true,
    instructionsRef: "registry:test:instructions",
    instructionsHash: "test-instructions-hash",
    roles: ["main"],
    runtimeSelector: {
      allowedRuntimeIds: [runtime.id],
      allowedKinds: ["codex-cli"],
    },
    modelSelector: {
      mode: "manual",
      allowedModelIds: options.emptyManualModelSelection ? [] : [model.id],
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
    },
    defaultReasoning: "medium",
    toolAllowlist: [],
    permissionPolicyId: "policy:default:ask",
    workspaceAccess: options.agentWorkspaceAccess ?? "read",
    concurrency: 1,
    timeoutMs: 60_000,
    retryLimit: 0,
  };
  const workspace: WorkspaceBinding = {
    schemaVersion: 1,
    id: "workspace:user:authorized-test",
    revision: 4,
    displayName: "Read-only managed workspace",
    enabled: true,
    userDisabled: false,
    managedBy: options.workspaceManagedBy ?? "system",
    createdAt: FIXTURE_TIME,
    updatedAt: FIXTURE_TIME,
    projectId: project.id,
    kind: options.workspaceKind ?? "managed",
    rootPath: path.join(directory, "workspace"),
    access: options.workspaceAccess ?? "read",
    status: options.workspaceStatus ?? "ready",
  };
  await store.mutateRegistry((registry) => {
    registry.runtimeProfiles.push(runtime);
    registry.modelProfiles.push(model);
    registry.agentDefinitions.push(agent);
    registry.workspaceBindings.push(workspace);
  });

  const input: BeginAuthorizedRuntimeChatInput = {
    threadId: thread.id,
    responseId: "response-authorized-runtime-1",
    userContent: "Host-owned Codex Runtime을 시작해줘.",
    authorization: {
      agentDefinitionId: agent.id,
      agentDefinitionRevision: agent.revision,
      runtimeProfileId: runtime.id,
      runtimeProfileRevision: runtime.revision,
      modelProfileId: model.id,
      modelProfileRevision: model.revision,
      workspaceBindingId: workspace.id,
      workspaceBindingRevision: workspace.revision,
    },
    execution: {
      runtimeSessionId: "runtime-session-authorized-1",
      generation: 1,
      requestedReasoning: "medium",
      resolvedReasoning: "medium",
      promptHash: "b".repeat(64),
      promptByteCount: 42,
    },
  };

  return {
    directory,
    store,
    projectId: project.id,
    threadId: thread.id,
    runtime,
    model,
    agent,
    workspace,
    input,
  };
}

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
