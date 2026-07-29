import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  afterEach,
  describe,
  expect,
  it,
} from "vitest";

import type {
  RuntimeSessionRecordDto,
  RuntimeTerminalAckParams,
  RuntimeTerminalClaimDueResult,
  RuntimeTerminalConsumerStatusResult,
  RuntimeTerminalDeliveryClaim,
  RuntimeTerminalFailureCode,
} from "@/agent-host/protocol";
import type {
  AriStoreData,
  Message,
  RuntimeChatExecutionBinding,
} from "@/core/types";
import type {
  AgentDefinition,
  ModelProfile,
  RuntimeProfile,
  WorkspaceBinding,
} from "@/core/registry";
import type {
  BeginAuthorizedRuntimeChatInput,
  ReconcileRuntimeChatTerminalInput,
  ReconcileRuntimeChatTerminalResult,
} from "@/server/store";
import { AriJsonStore } from "@/server/store";
import {
  RuntimeTerminalConsumerGlobalError,
  RuntimeTerminalConsumerReconciler,
  type RuntimeTerminalConsumerClient,
  type RuntimeTerminalConsumerStore,
} from "./terminal-consumer-reconciler";

const TIMESTAMP = "2026-07-19T01:02:03.000Z";
const POLICY_HASH = "a".repeat(64);
const PROMPT_HASH = "b".repeat(64);
const tempDirectories: string[] = [];

afterEach(async () => {
  for (const directory of tempDirectories.splice(0)) {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(path.resolve(os.tmpdir()))) {
      throw new Error(
        "Refusing to clean a non-temporary test directory.",
      );
    }
    await rm(resolved, { recursive: true, force: true });
  }
});

describe("RuntimeTerminalConsumerReconciler", () => {
  it("commits the Store before acknowledging the exact dedicated claim tuple", async () => {
    const order: string[] = [];
    const fixture = runtimeFixture();
    const store = new FakeStore(fixture.snapshot, order);
    const host = new FakeConsumerHost(
      [[fixture.claim]],
      [fixture.session],
      order,
    );
    const reconciler = new RuntimeTerminalConsumerReconciler(
      store,
      host,
      "gateway-terminal-worker",
    );

    await expect(reconciler.reconcilePage()).resolves.toEqual({
      claimed: 1,
      reconciled: 1,
      replayed: 0,
      acknowledged: 1,
      deferred: 0,
      hasMore: false,
    });

    expect(order).toEqual([
      "claim",
      "get",
      "snapshot",
      "store",
      "ack",
    ]);
    expect(host.acks).toEqual([claimTuple(fixture.claim)]);
    expect(host.defers).toHaveLength(0);
    expect(store.inputs[0]).toMatchObject({
      schemaVersion: 1,
      binding: { schemaVersion: 2 },
      outboxEventId: fixture.claim.eventId,
      terminalSessionVersion: fixture.claim.aggregateVersion,
      terminal: {
        schemaVersion: 1,
        state: "completed",
        sanitizedFinalText: "safe terminal response",
      },
    });
  });

  it("replays the Store exactly once after ack response loss, then sends the same exact ack", async () => {
    const order: string[] = [];
    const fixture = runtimeFixture();
    const store = new FakeStore(fixture.snapshot, order);
    const host = new FakeConsumerHost(
      [[fixture.claim], [fixture.claim]],
      [fixture.session],
      order,
      { failAckCount: 1 },
    );
    const reconciler = new RuntimeTerminalConsumerReconciler(
      store,
      host,
      "gateway-terminal-worker",
    );

    await expect(reconciler.reconcilePage()).rejects.toMatchObject({
      code: "host_unavailable",
    });
    await expect(reconciler.reconcilePage()).resolves.toMatchObject({
      reconciled: 0,
      replayed: 1,
      acknowledged: 1,
    });

    expect(store.commits).toBe(1);
    expect(store.inputs).toHaveLength(2);
    expect(host.acks).toEqual([
      claimTuple(fixture.claim),
      claimTuple(fixture.claim),
    ]);
    expect(order).toEqual([
      "claim",
      "get",
      "snapshot",
      "store",
      "ack",
      "claim",
      "get",
      "snapshot",
      "store",
      "ack",
    ]);
  });

  it("persists one real schema-v2 assistant/Usage settlement across an ack-loss replay", async () => {
    const fixture = await authorizedStoreFixture();
    const started = await fixture.store.beginAuthorizedRuntimeChat(
      fixture.input,
    );
    const session = authorizedSession(
      started.binding,
      fixture.threadId,
      fixture.input.responseId,
    );
    const claim = terminalClaim(session);
    const host = new FakeConsumerHost(
      [[claim], [claim]],
      [session],
      [],
      { failAckCount: 1 },
    );
    const reconciler = new RuntimeTerminalConsumerReconciler(
      fixture.store,
      host,
      "gateway-terminal-worker",
    );

    await expect(reconciler.reconcilePage()).rejects.toMatchObject({
      code: "host_unavailable",
    });
    await expect(reconciler.reconcilePage()).resolves.toMatchObject({
      replayed: 1,
      acknowledged: 1,
    });

    const snapshot = await fixture.store.snapshot();
    const assistant = snapshot.messages.find(
      (message) =>
        message.role === "assistant" &&
        message.runtimeChat?.responseId === fixture.input.responseId,
    );
    expect(assistant).toMatchObject({
      status: "completed",
      content: "safe terminal response",
      runtimeChat: {
        execution: { schemaVersion: 2 },
        terminal: {
          outboxEventId: claim.eventId,
          terminalSessionVersion: session.version,
          usageRecorded: true,
        },
      },
    });
    expect(
      snapshot.usageEntries.filter(
        (entry) =>
          entry.runtimeChat?.responseId === fixture.input.responseId,
      ),
    ).toHaveLength(1);
    expect(host.acks).toEqual([
      claimTuple(claim),
      claimTuple(claim),
    ]);
  });

  it("defers a poison binding and continues to a later valid delivery", async () => {
    const order: string[] = [];
    const valid = runtimeFixture();
    const poison = runtimeFixture({
      sessionId: "runtime-session-poison",
      eventId: "runtime-terminal-event-poison",
      outboxSequence: 1,
    });
    const validClaim = {
      ...valid.claim,
      outboxSequence: 2,
    };
    const snapshot = valid.snapshot;
    const store = new FakeStore(snapshot, order);
    const host = new FakeConsumerHost(
      [[poison.claim, validClaim]],
      [poison.session, valid.session],
      order,
    );
    const reconciler = new RuntimeTerminalConsumerReconciler(
      store,
      host,
      "gateway-terminal-worker",
    );

    await expect(
      reconciler.reconcilePage({ limit: 2 }),
    ).resolves.toEqual({
      claimed: 2,
      reconciled: 1,
      replayed: 0,
      acknowledged: 1,
      deferred: 1,
      hasMore: true,
    });

    expect(host.defers).toEqual([
      {
        ...claimTuple(poison.claim),
        failureCode: "binding_missing",
      },
    ]);
    expect(host.acks).toEqual([claimTuple(validClaim)]);
    expect(order.indexOf("defer")).toBeLessThan(
      order.lastIndexOf("get"),
    );
  });

  it("rejects legacy schema v1 bindings for the new consumer without Store mutation", async () => {
    const order: string[] = [];
    const fixture = runtimeFixture({ bindingSchemaVersion: 1 });
    const store = new FakeStore(fixture.snapshot, order);
    const host = new FakeConsumerHost(
      [[fixture.claim]],
      [fixture.session],
      order,
    );
    const reconciler = new RuntimeTerminalConsumerReconciler(
      store,
      host,
      "gateway-terminal-worker",
    );

    await expect(reconciler.reconcilePage()).resolves.toMatchObject({
      reconciled: 0,
      acknowledged: 0,
      deferred: 1,
    });
    expect(store.inputs).toHaveLength(0);
    expect(host.defers[0]).toMatchObject({
      failureCode: "binding_missing",
    });
  });

  it("defers a malformed delivery with a valid exact tuple and continues", async () => {
    const order: string[] = [];
    const fixture = runtimeFixture();
    const malformed = {
      ...fixture.claim,
      payload: {
        ...fixture.claim.payload,
        state: "not-terminal",
      },
    } as unknown as RuntimeTerminalDeliveryClaim;
    const store = new FakeStore(fixture.snapshot, order);
    const host = new FakeConsumerHost(
      [[malformed]],
      [fixture.session],
      order,
    );
    const reconciler = new RuntimeTerminalConsumerReconciler(
      store,
      host,
      "gateway-terminal-worker",
    );

    await expect(reconciler.reconcilePage()).resolves.toMatchObject({
      deferred: 1,
      acknowledged: 0,
    });
    expect(host.sessionReads).toBe(0);
    expect(host.defers[0]).toEqual({
      ...claimTuple(fixture.claim),
      failureCode: "malformed_payload",
    });
  });

  it("aborts the page on global Host failure and exposes no raw exception data", async () => {
    const canary = "terminal-host-sensitive-canary";
    const host = new FakeConsumerHost([], [], []);
    host.claimError = new Error(canary);
    const reconciler = new RuntimeTerminalConsumerReconciler(
      new FakeStore(runtimeFixture().snapshot, []),
      host,
      "gateway-terminal-worker",
    );

    const error = await captureError(() =>
      reconciler.reconcilePage(),
    );
    expect(error).toBeInstanceOf(RuntimeTerminalConsumerGlobalError);
    expect(error).toMatchObject({ code: "host_unavailable" });
    expect(String(error)).not.toContain(canary);
    expect(JSON.stringify(error)).not.toContain(canary);
    expect(host.acks).toHaveLength(0);
    expect(host.defers).toHaveLength(0);
  });

  it("fails closed when a claim has no exact capability tuple", async () => {
    const fixture = runtimeFixture();
    const invalid = {
      ...fixture.claim,
      claimNonce: "invalid nonce",
    } as RuntimeTerminalDeliveryClaim;
    const host = new FakeConsumerHost(
      [[invalid]],
      [fixture.session],
      [],
    );
    const reconciler = new RuntimeTerminalConsumerReconciler(
      new FakeStore(fixture.snapshot, []),
      host,
      "gateway-terminal-worker",
    );

    await expect(reconciler.reconcilePage()).rejects.toMatchObject({
      code: "claim_tuple_invalid",
    });
    expect(host.acks).toHaveLength(0);
    expect(host.defers).toHaveLength(0);
  });

  it("rejects a one-slot claim page before calling Host", async () => {
    const fixture = runtimeFixture();
    const host = new FakeConsumerHost(
      [[fixture.claim]],
      [fixture.session],
      [],
    );
    const reconciler = new RuntimeTerminalConsumerReconciler(
      new FakeStore(fixture.snapshot, []),
      host,
      "gateway-terminal-worker",
    );

    await expect(
      reconciler.reconcilePage({ limit: 1 }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(host.claimCalls).toBe(0);
  });
});

class FakeStore implements RuntimeTerminalConsumerStore {
  readonly inputs: ReconcileRuntimeChatTerminalInput[] = [];
  commits = 0;
  private readonly committedEvents = new Set<string>();

  constructor(
    private readonly data: AriStoreData,
    private readonly order: string[],
  ) {}

  async snapshot(): Promise<AriStoreData> {
    this.order.push("snapshot");
    return structuredClone(this.data);
  }

  async reconcileRuntimeChatTerminal(
    input: ReconcileRuntimeChatTerminalInput,
  ): Promise<ReconcileRuntimeChatTerminalResult> {
    this.order.push("store");
    this.inputs.push(structuredClone(input));
    const replayed = this.committedEvents.has(input.outboxEventId);
    if (!replayed) {
      this.committedEvents.add(input.outboxEventId);
      this.commits += 1;
    }
    const assistant = this.data.messages.find(
      (message) => message.role === "assistant",
    )!;
    return {
      assistantMessage: structuredClone(assistant),
      replayed,
    };
  }
}

class FakeConsumerHost implements RuntimeTerminalConsumerClient {
  readonly acks: RuntimeTerminalAckParams[] = [];
  readonly defers: Array<
    RuntimeTerminalAckParams & {
      failureCode: RuntimeTerminalFailureCode;
    }
  > = [];
  sessionReads = 0;
  claimCalls = 0;
  claimError?: Error;
  private readonly pages: RuntimeTerminalDeliveryClaim[][];
  private readonly sessions = new Map<string, RuntimeSessionRecordDto>();
  private failAckCount: number;

  constructor(
    pages: RuntimeTerminalDeliveryClaim[][],
    sessions: RuntimeSessionRecordDto[],
    private readonly order: string[],
    options: { failAckCount?: number } = {},
  ) {
    this.pages = pages.map((page) => structuredClone(page));
    for (const session of sessions) {
      this.sessions.set(session.sessionId, structuredClone(session));
    }
    this.failAckCount = options.failAckCount ?? 0;
  }

  async claimDueRuntimeTerminalDeliveries(): Promise<RuntimeTerminalClaimDueResult> {
    this.claimCalls += 1;
    this.order.push("claim");
    if (this.claimError) throw this.claimError;
    return {
      protocolVersion: 1,
      consumerId: "ari-runtime-chat-v1",
      consumerVersion: 1,
      deliveries: this.pages.shift() ?? [],
    };
  }

  async acknowledgeRuntimeTerminalDelivery(
    params: RuntimeTerminalAckParams,
  ) {
    this.order.push("ack");
    this.acks.push(structuredClone(params));
    if (this.failAckCount > 0) {
      this.failAckCount -= 1;
      throw new Error("simulated response loss");
    }
    return {
      acknowledged: true as const,
      replayed: false,
      deliveryVersion: params.deliveryVersion + 1,
    };
  }

  async deferRuntimeTerminalDelivery(
    params: RuntimeTerminalAckParams & {
      failureCode: RuntimeTerminalFailureCode;
    },
  ) {
    this.order.push("defer");
    this.defers.push(structuredClone(params));
    return {
      deferred: true as const,
      replayed: false,
      deliveryVersion: params.deliveryVersion + 1,
      attemptCount: 1,
      nextAttemptAt: TIMESTAMP,
      failureCode: params.failureCode,
    };
  }

  async getRuntimeTerminalConsumerStatus(): Promise<RuntimeTerminalConsumerStatusResult> {
    return consumerStatus();
  }

  async getRuntimeSession(params: {
    sessionId: string;
  }) {
    this.order.push("get");
    this.sessionReads += 1;
    const session = this.sessions.get(params.sessionId);
    if (!session) throw new Error("missing fake session");
    return { session: structuredClone(session) };
  }
}

function runtimeFixture(
  options: {
    sessionId?: string;
    eventId?: string;
    outboxSequence?: number;
    bindingSchemaVersion?: 1 | 2;
  } = {},
) {
  const sessionId =
    options.sessionId ?? "runtime-session-terminal-consumer";
  const binding = runtimeBinding(
    sessionId,
    options.bindingSchemaVersion ?? 2,
  );
  const assistant = assistantMessage(binding);
  const snapshot = {
    version: 4,
    threads: [
      {
        id: "thread-terminal-consumer",
        projectId: "project-terminal-consumer",
        title: "Terminal consumer",
        mode: "chat",
        status: "active",
        temporary: false,
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
    ],
    messages: [assistant],
  } as AriStoreData;
  const session: RuntimeSessionRecordDto = {
    sessionId,
    runtimeKind: "codex-cli",
    resultConsumer: "ari-runtime-chat-v1",
    projectId: "project-terminal-consumer",
    threadId: "thread-terminal-consumer",
    attemptId: "response-terminal-consumer",
    agentSessionId:
      binding.schemaVersion === 2
        ? binding.agentSessionId
        : "agent-session-terminal-consumer",
    runtimeProfileId: binding.runtimeProfileId,
    runtimeProfileRevision: binding.runtimeProfileRevision,
    modelProfileId: binding.modelProfileId,
    modelProfileRevision: binding.modelProfileRevision,
    requestedModel: binding.requestedModel,
    resolvedModel: binding.resolvedModel,
    requestedReasoning: binding.requestedReasoning,
    resolvedReasoning: binding.resolvedReasoning,
    workspaceBindingId: binding.workspaceBindingId,
    permissionPolicyId: binding.permissionPolicyId,
    permissionPolicyHash: binding.permissionPolicyHash,
    effectiveSandbox: "read-only",
    promptHash: binding.promptHash,
    promptByteCount: binding.promptByteCount,
    generation: 1,
    state: "completed",
    version: 4,
    exitCode: 0,
    lastOutputSequence: 0,
    outputCheckpoint: { sequence: 0 },
    sanitizedFinalResponse: {
      text: "safe terminal response",
      finishReason: "stop",
    },
    sanitizedReportedUsage: {
      source: "cli_reported",
      inputTokens: 5,
      outputTokens: 3,
      totalTokens: 8,
    },
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    completedAt: TIMESTAMP,
  };
  const claim: RuntimeTerminalDeliveryClaim = {
    protocolVersion: 1,
    consumerId: "ari-runtime-chat-v1",
    outboxSequence: options.outboxSequence ?? 7,
    eventId:
      options.eventId ?? "runtime-terminal-event-consumer",
    aggregateId: sessionId,
    aggregateVersion: session.version,
    claimOwnerId: "gateway-terminal-worker",
    claimNonce: `claim-${options.outboxSequence ?? 7}`,
    deliveryVersion: 3,
    eventType: "runtime.session.completed",
    payload: {
      sessionId,
      state: "completed",
      generation: 1,
      exitCode: 0,
    },
    resultConsumer: "ari-runtime-chat-v1",
    claimExpiresAt: TIMESTAMP,
    attemptCount: 1,
  };
  return { binding, snapshot, session, claim };
}

function runtimeBinding(
  runtimeSessionId: string,
  schemaVersion: 1 | 2,
): RuntimeChatExecutionBinding {
  const common = {
    runtimeSessionId,
    generation: 1,
    runtimeKind: "codex-cli" as const,
    runtimeProfileId: "runtime-profile-terminal-consumer",
    runtimeProfileRevision: 2,
    modelProfileId: "model-profile-terminal-consumer",
    modelProfileRevision: 3,
    workspaceBindingId: "workspace-binding-terminal-consumer",
    permissionPolicyId: "permission-policy-terminal-consumer",
    permissionPolicyHash: POLICY_HASH,
    providerId: "codex",
    requestedModel: "gpt-terminal-consumer",
    resolvedModel: "gpt-terminal-consumer",
    requestedReasoning: "high" as const,
    resolvedReasoning: "high" as const,
    promptHash: PROMPT_HASH,
    promptByteCount: 42,
  };
  if (schemaVersion === 1) {
    return { schemaVersion: 1, ...common };
  }
  return {
    schemaVersion: 2,
    ...common,
    agentSessionId: "agent-session-terminal-consumer",
    executionProjectId: "project-terminal-consumer",
    agentDefinitionId: "agent-definition-terminal-consumer",
    agentDefinitionRevision: 4,
    workspaceBindingRevision: 5,
  };
}

function assistantMessage(
  binding: RuntimeChatExecutionBinding,
): Message {
  return {
    id: "assistant-message-terminal-consumer",
    threadId: "thread-terminal-consumer",
    role: "assistant",
    content: "",
    status: "pending",
    runtimeChat: {
      schemaVersion: 1,
      responseId: "response-terminal-consumer",
      messageKind: "response",
      counterpartMessageId: "user-message-terminal-consumer",
      execution: binding,
    },
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  };
}

function claimTuple(
  claim: RuntimeTerminalDeliveryClaim,
): RuntimeTerminalAckParams {
  return {
    consumerId: claim.consumerId,
    outboxSequence: claim.outboxSequence,
    eventId: claim.eventId,
    aggregateId: claim.aggregateId,
    aggregateVersion: claim.aggregateVersion,
    claimOwnerId: claim.claimOwnerId,
    claimNonce: claim.claimNonce,
    deliveryVersion: claim.deliveryVersion,
  };
}

function consumerStatus(): RuntimeTerminalConsumerStatusResult {
  return {
    protocolVersion: 1,
    consumerId: "ari-runtime-chat-v1",
    consumerState: "active",
    consumerVersion: 1,
    counts: {
      pending: 0,
      claimed: 0,
      deferred: 0,
      acknowledged: 1,
    },
    failureCounts: {
      binding_missing: 0,
      malformed_payload: 0,
      provenance_mismatch: 0,
      store_io_transient: 0,
      version_mismatch: 0,
    },
  };
}

async function authorizedStoreFixture() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-terminal-consumer-"),
  );
  tempDirectories.push(directory);
  const store = new AriJsonStore({
    dataDir: directory,
    registryEnvironment: {},
  });
  await store.initialize();
  const project = (await store.listProjects())[0];
  const thread = await store.createThread({
    projectId: project.id,
    mode: "chat",
    title: "Terminal consumer v2",
  });
  const runtime: RuntimeProfile = {
    schemaVersion: 2,
    id: "runtime:user:terminal-consumer",
    revision: 2,
    displayName: "Terminal consumer Runtime",
    enabled: true,
    userDisabled: false,
    managedBy: "user",
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    kind: "codex-cli",
    commandRef: "codex",
    version: "test-only",
    availability: "ready",
    supportedRoles: ["main"],
    capabilities: ["chat", "workspace-read"],
    workspaceMode: "scoped-folder",
    inputProtocol: "stdin",
    outputProtocol: "jsonl",
    maxSensitivity: "confidential",
  };
  const model: ModelProfile = {
    schemaVersion: 1,
    id: "model:user:terminal-consumer",
    revision: 3,
    displayName: "Terminal consumer model",
    enabled: true,
    userDisabled: false,
    managedBy: "user",
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    runtimeProfileId: runtime.id,
    modelId: "gpt-terminal-consumer",
    capabilities: ["chat"],
    reasoningEfforts: ["high"],
    contextWindowSource: "unknown",
    availability: "verified",
    usageSource: "cli_reported",
  };
  const agent: AgentDefinition = {
    schemaVersion: 2,
    id: "agent:user:terminal-consumer",
    revision: 4,
    displayName: "Terminal consumer Main Agent",
    enabled: true,
    userDisabled: false,
    managedBy: "user",
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    familyId: "agent-family:user:terminal-consumer",
    isCurrent: true,
    instructionsRef: "registry:test:terminal-consumer",
    instructionsHash: "terminal-consumer-instructions",
    roles: ["main"],
    runtimeSelector: {
      allowedRuntimeIds: [runtime.id],
      allowedKinds: ["codex-cli"],
    },
    modelSelector: {
      mode: "manual",
      allowedModelIds: [model.id],
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
    },
    defaultReasoning: "high",
    toolAllowlist: [],
    permissionPolicyId: "policy:default:ask",
    workspaceAccess: "read",
    concurrency: 1,
    timeoutMs: 60_000,
    retryLimit: 0,
  };
  const workspace: WorkspaceBinding = {
    schemaVersion: 1,
    id: "workspace:user:terminal-consumer",
    revision: 5,
    displayName: "Terminal consumer workspace",
    enabled: true,
    userDisabled: false,
    managedBy: "system",
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    projectId: project.id,
    kind: "managed",
    rootPath: path.join(directory, "workspace"),
    access: "read",
    status: "ready",
  };
  await store.mutateRegistry((registry) => {
    registry.runtimeProfiles.push(runtime);
    registry.modelProfiles.push(model);
    registry.agentDefinitions.push(agent);
    registry.workspaceBindings.push(workspace);
  });
  const input: BeginAuthorizedRuntimeChatInput = {
    threadId: thread.id,
    responseId: "response-terminal-consumer-real-store",
    userContent: "Reconcile the dedicated terminal delivery.",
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
      runtimeSessionId: "runtime-session-terminal-consumer-real-store",
      generation: 1,
      requestedReasoning: "high",
      resolvedReasoning: "high",
      promptHash: PROMPT_HASH,
      promptByteCount: 42,
    },
  };
  return {
    store,
    threadId: thread.id,
    input,
  };
}

function authorizedSession(
  binding: Extract<
    RuntimeChatExecutionBinding,
    { schemaVersion: 2 }
  >,
  threadId: string,
  responseId: string,
): RuntimeSessionRecordDto {
  return {
    sessionId: binding.runtimeSessionId,
    runtimeKind: "codex-cli",
    resultConsumer: "ari-runtime-chat-v1",
    projectId: binding.executionProjectId,
    threadId,
    attemptId: responseId,
    agentSessionId: binding.agentSessionId,
    runtimeProfileId: binding.runtimeProfileId,
    runtimeProfileRevision: binding.runtimeProfileRevision,
    modelProfileId: binding.modelProfileId,
    modelProfileRevision: binding.modelProfileRevision,
    requestedModel: binding.requestedModel,
    resolvedModel: binding.resolvedModel,
    requestedReasoning: binding.requestedReasoning,
    resolvedReasoning: binding.resolvedReasoning,
    workspaceBindingId: binding.workspaceBindingId,
    permissionPolicyId: binding.permissionPolicyId,
    permissionPolicyHash: binding.permissionPolicyHash,
    effectiveSandbox: "read-only",
    promptHash: binding.promptHash,
    promptByteCount: binding.promptByteCount,
    generation: 1,
    state: "completed",
    version: 4,
    exitCode: 0,
    lastOutputSequence: 0,
    outputCheckpoint: { sequence: 0 },
    sanitizedFinalResponse: {
      text: "safe terminal response",
      finishReason: "stop",
    },
    sanitizedReportedUsage: {
      source: "cli_reported",
      inputTokens: 5,
      outputTokens: 3,
      totalTokens: 8,
    },
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    completedAt: TIMESTAMP,
  };
}

function terminalClaim(
  session: RuntimeSessionRecordDto,
): RuntimeTerminalDeliveryClaim {
  return {
    protocolVersion: 1,
    consumerId: "ari-runtime-chat-v1",
    outboxSequence: 9,
    eventId: "runtime-terminal-event-real-store",
    aggregateId: session.sessionId,
    aggregateVersion: session.version,
    claimOwnerId: "gateway-terminal-worker",
    claimNonce: "claim-real-store",
    deliveryVersion: 3,
    eventType: "runtime.session.completed",
    payload: {
      sessionId: session.sessionId,
      state: "completed",
      generation: session.generation,
      exitCode: 0,
    },
    resultConsumer: "ari-runtime-chat-v1",
    claimExpiresAt: TIMESTAMP,
    attemptCount: 1,
  };
}

async function captureError(
  action: () => Promise<unknown>,
): Promise<unknown> {
  try {
    await action();
    throw new Error("Expected action to fail.");
  } catch (error) {
    return error;
  }
}
