import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { payloadHash, sha256 } from "@/agent-host/canonical";
import type {
  RuntimeSessionGetParams,
  RuntimeSessionGetResult,
  RuntimeSessionRecordDto,
  RuntimeSessionStartParams,
  RuntimeSessionStartResultDto,
} from "@/agent-host/protocol";
import type {
  RuntimeStageMetadata,
  RuntimeStageReceipt,
  RuntimeStageResult,
} from "@/agent-host/runtime/stage-coordinator";
import type { RuntimeChatExecutionBinding } from "@/core/types";

import {
  AriJsonStore,
  StoreConflictError,
  type BeginAuthorizedRuntimeChatInput,
  type RollbackAuthorizedRuntimeChatInput,
  type RollbackAuthorizedRuntimeChatResult,
} from "../store";
import {
  LocalWorkspaceBackend,
  type ManagedRuntimeWorkspaceRequest,
} from "../workspaces/backend";
import { AgentHostClientError } from "./client";
import {
  AuthorizedRuntimeChatDispatcher,
  type AuthorizedRuntimeChatDispatchInput,
  type RuntimeChatDispatchHost,
  type RuntimeChatDispatchStore,
  type RuntimeChatDispatchWorkspaceResolver,
} from "./runtime-dispatch";

const temporaryDirectories: string[] = [];
const TIMESTAMP = "2026-07-18T00:00:00.000Z";

type AuthorizedBinding = Extract<
  RuntimeChatExecutionBinding,
  { schemaVersion: 2 }
>;
type PreparedStart = Awaited<
  ReturnType<RuntimeChatDispatchStore["beginAuthorizedRuntimeChat"]>
>;

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(path.resolve(os.tmpdir()))) {
      throw new Error(
        `Refusing to clean non-temporary test directory: ${resolved}`,
      );
    }
    await rm(resolved, { recursive: true, force: true });
  }
});

describe("AuthorizedRuntimeChatDispatcher", () => {
  it("starts a new exact session, zeroizes its owned prompt and exposes no workspace path", async () => {
    const fixture = await createFixture();
    const original = Uint8Array.from(fixture.input.promptBytes);

    const result = await fixture.dispatcher.dispatch(fixture.input);

    expect(result).toMatchObject({
      outcome: "accepted",
      acceptanceSource: "start-response",
      hostState: "running",
      hostReplayed: false,
      storeReplayed: false,
    });
    expect(fixture.host.stageCalls).toBe(1);
    expect(fixture.host.startCalls).toBe(1);
    expect(fixture.host.startedParams?.resultConsumer).toBe(
      "ari-runtime-chat-v1",
    );
    expect(
      fixture.host.stagedMetadata?.start.resultConsumer,
    ).toBe("ari-runtime-chat-v1");
    expect(fixture.host.getCalls).toBe(0);
    expect(fixture.store.rollbackCalls).toHaveLength(0);
    expect(fixture.host.stagedPrompt).toBeDefined();
    expect(fixture.host.stagedPrompt).not.toBe(fixture.input.promptBytes);
    expect([...fixture.host.stagedPrompt!]).toEqual(
      Array(fixture.host.stagedPrompt!.byteLength).fill(0),
    );
    expect(fixture.input.promptBytes).toEqual(original);

    const workspacePath = fixture.host.stagedMetadata?.workspacePath;
    if (!workspacePath) {
      throw new Error("The fake Host did not retain stage metadata.");
    }
    expect(JSON.stringify(result)).not.toContain(workspacePath);
    expect(JSON.stringify(result)).not.toContain("workspacePath");
    expect(JSON.stringify(result)).not.toContain(
      fixture.store.binding.permissionPolicyHash,
    );
  });

  it("reads a prompt getter once and stages only the bounded owned copy", async () => {
    const fixture = await createFixture();
    const callerPrompt = Uint8Array.from(
      fixture.input.promptBytes,
    );
    const original = Uint8Array.from(callerPrompt);
    let getterReads = 0;
    const getterInput: AuthorizedRuntimeChatDispatchInput = {
      ...fixture.input,
      promptBytes: callerPrompt,
    };
    Object.defineProperty(getterInput, "promptBytes", {
      enumerable: true,
      configurable: false,
      get() {
        getterReads += 1;
        if (getterReads > 1) {
          throw new Error(
            "The dispatch input prompt getter was evaluated twice.",
          );
        }
        return callerPrompt;
      },
    });

    const result = await fixture.dispatcher.dispatch(getterInput);

    expect(result.outcome).toBe("accepted");
    expect(getterReads).toBe(1);
    expect(fixture.host.stagedMetadata?.start.promptByteCount).toBe(
      callerPrompt.byteLength,
    );
    expect(fixture.host.stagedPrompt).not.toBe(callerPrompt);
    expect([...fixture.host.stagedPrompt!]).toEqual(
      Array(fixture.host.stagedPrompt!.byteLength).fill(0),
    );
    expect(callerPrompt).toEqual(original);
  });

  it("rolls back only a new Store prepare when workspace resolution fails", async () => {
    const fixture = await createFixture({
      workspaceResolver: new RejectingWorkspaceResolver(),
    });

    await expect(
      fixture.dispatcher.dispatch(fixture.input),
    ).rejects.toBeInstanceOf(StoreConflictError);

    expect(fixture.store.rollbackCalls).toEqual([
      {
        threadId: fixture.input.threadId,
        responseId: fixture.input.responseId,
        binding: fixture.store.binding,
      },
    ]);
    expect(fixture.host.stageCalls).toBe(0);
    expect(fixture.host.startCalls).toBe(0);
  });

  it("rolls back a new prepare whose returned provenance does not match", async () => {
    const fixture = await createFixture();
    fixture.store.bindingMutator = (binding) => ({
      ...binding,
      promptHash: sha256("synthetic prepared prompt drift"),
    });

    await expect(
      fixture.dispatcher.dispatch(fixture.input),
    ).rejects.toBeInstanceOf(StoreConflictError);

    expect(fixture.store.rollbackCalls).toEqual([
      {
        threadId: fixture.input.threadId,
        responseId: fixture.input.responseId,
        binding: fixture.store.binding,
      },
    ]);
    expect(fixture.host.getCalls).toBe(0);
    expect(fixture.host.stageCalls).toBe(0);
    expect(fixture.host.startCalls).toBe(0);
  });

  it.each([
    {
      label: "missing result",
      mutate: (_prepared: PreparedStart): unknown => undefined,
    },
    {
      label: "missing exact rollback binding",
      mutate: (prepared: PreparedStart): unknown => ({
        replayed: false,
        assistantMessage: prepared.assistantMessage,
      }),
    },
  ])(
    "fails closed with a fixed conflict for a malformed Store prepare ($label)",
    async ({ mutate }) => {
      const fixture = await createFixture();
      fixture.store.prepareResultMutator = mutate;

      const dispatch = fixture.dispatcher.dispatch(fixture.input);

      await expect(dispatch).rejects.toBeInstanceOf(
        StoreConflictError,
      );
      await expect(dispatch).rejects.toThrow(
        "Authorized Runtime Chat preparation cleanup could not be confirmed.",
      );
      expect(fixture.store.rollbackCalls).toHaveLength(0);
      expect(fixture.host.getCalls).toBe(0);
      expect(fixture.host.stageCalls).toBe(0);
      expect(fixture.host.startCalls).toBe(0);
    },
  );

  it("preserves a replayed Store prepare when workspace resolution fails", async () => {
    const fixture = await createFixture({
      storeStartsReplayed: true,
      workspaceResolver: new RejectingWorkspaceResolver(),
    });
    fixture.host.getMode = "not-found";

    const result = await fixture.dispatcher.dispatch(fixture.input);

    expect(result).toMatchObject({
      outcome: "pending-reconciliation",
      reason: "replayed-start-rejected",
      storeReplayed: true,
    });
    expect(fixture.store.rollbackCalls).toHaveLength(0);
    expect(fixture.host.getCalls).toBe(1);
    expect(fixture.host.stageCalls).toBe(0);
    expect(fixture.host.startCalls).toBe(0);
  });

  it("reports pending reconciliation when Store rollback is not confirmed", async () => {
    const fixture = await createFixture({
      workspaceResolver: new RejectingWorkspaceResolver(),
    });
    fixture.store.rollbackResult = false;

    const result = await fixture.dispatcher.dispatch(fixture.input);

    expect(result).toMatchObject({
      outcome: "pending-reconciliation",
      reason: "store-cleanup-unconfirmed",
      storeReplayed: false,
    });
    expect(fixture.store.rollbackCalls).toHaveLength(1);
    expect(fixture.host.stageCalls).toBe(0);
    expect(fixture.host.startCalls).toBe(0);
  });

  it("never rolls back after entering the Host stage boundary", async () => {
    const fixture = await createFixture();
    fixture.host.stageError = new AgentHostClientError(
      "unavailable",
      "synthetic stage transport failure",
      503,
    );

    const result = await fixture.dispatcher.dispatch(fixture.input);

    expect(result).toMatchObject({
      outcome: "pending-reconciliation",
      reason: "stage-outcome-unconfirmed",
    });
    expect(fixture.store.rollbackCalls).toHaveLength(0);
    expect(fixture.host.stageCalls).toBe(1);
    expect(fixture.host.startCalls).toBe(0);
    expect([...fixture.host.stagedPrompt!]).toEqual(
      Array(fixture.host.stagedPrompt!.byteLength).fill(0),
    );
  });

  it.each([
    {
      boundary: "session",
      patch: { sessionId: "runtime:chat:other-session" },
    },
    {
      boundary: "canonical workspace hash",
      patch: { canonicalWorkspaceHash: sha256("C:\\other-workspace") },
    },
    {
      boundary: "canonical workspace byte count",
      patch: { canonicalWorkspaceByteCount: 1 },
    },
    {
      boundary: "prompt hash",
      patch: { promptHash: sha256("other-prompt") },
    },
    {
      boundary: "prompt byte count",
      patch: { promptByteCount: 1 },
    },
  ])(
    "does not start when the Host stage receipt drifts at the $boundary boundary",
    async ({ patch }) => {
      const fixture = await createFixture();
      fixture.host.stageReceiptPatch = patch;

      const result = await fixture.dispatcher.dispatch(fixture.input);

      expect(result).toMatchObject({
        outcome: "pending-reconciliation",
        reason: "stage-outcome-unconfirmed",
      });
      expect(fixture.host.stageCalls).toBe(1);
      expect(fixture.host.startCalls).toBe(0);
      expect(fixture.store.rollbackCalls).toHaveLength(0);
    },
  );

  it("accepts an exact durable session found after a start transport timeout", async () => {
    const fixture = await createFixture();
    fixture.host.startError = new AgentHostClientError(
      "unavailable",
      "synthetic start timeout",
      503,
    );
    fixture.host.persistSessionBeforeStartError = true;

    const result = await fixture.dispatcher.dispatch(fixture.input);

    expect(result).toMatchObject({
      outcome: "accepted",
      acceptanceSource: "session-probe",
      hostState: "running",
    });
    expect(fixture.host.startCalls).toBe(1);
    expect(fixture.host.getCalls).toBe(1);
    expect(fixture.store.rollbackCalls).toHaveLength(0);
  });

  it("keeps the Store pending when a start timeout probe returns 404", async () => {
    const fixture = await createFixture();
    fixture.host.startError = new AgentHostClientError(
      "unavailable",
      "synthetic start timeout",
      503,
    );
    fixture.host.getMode = "not-found";

    const result = await fixture.dispatcher.dispatch(fixture.input);

    expect(result).toMatchObject({
      outcome: "pending-reconciliation",
      reason: "start-outcome-unconfirmed",
    });
    expect(fixture.host.startCalls).toBe(1);
    expect(fixture.host.getCalls).toBe(1);
    expect(fixture.store.rollbackCalls).toHaveLength(0);
  });

  it.each([
    {
      label: "runtime provenance",
      mutate: (session: RuntimeSessionRecordDto) => ({
        ...session,
        runtimeProfileRevision: session.runtimeProfileRevision + 1,
      }),
    },
    {
      label: "optional attempt provenance",
      mutate: (session: RuntimeSessionRecordDto) => ({
        ...session,
        attemptId: "response:other-attempt",
      }),
    },
  ])(
    "keeps the Store pending when the start response drifts in $label",
    async ({ mutate }) => {
      const fixture = await createFixture();
      fixture.host.sessionMutator = mutate;

      const result = await fixture.dispatcher.dispatch(fixture.input);

      expect(result).toMatchObject({
        outcome: "pending-reconciliation",
        reason: "host-provenance-mismatch",
      });
      expect(fixture.host.startCalls).toBe(1);
      expect(fixture.store.rollbackCalls).toHaveLength(0);
    },
  );

  it.each([
    {
      boundary: "stage metadata",
      configure(host: FakeDispatchHost) {
        host.mutateStageInput = true;
      },
      reason: "stage-outcome-unconfirmed",
      expectedStartCalls: 0,
    },
    {
      boundary: "start parameters",
      configure(host: FakeDispatchHost) {
        host.mutateStartInput = true;
      },
      reason: "start-outcome-unconfirmed",
      expectedStartCalls: 1,
    },
  ])(
    "does not accept a Host mutation attempt against frozen $boundary",
    async ({ configure, reason, expectedStartCalls }) => {
      const fixture = await createFixture();
      configure(fixture.host);

      const result = await fixture.dispatcher.dispatch(fixture.input);

      expect(result).toMatchObject({
        outcome: "pending-reconciliation",
        reason,
      });
      expect(fixture.host.startCalls).toBe(expectedStartCalls);
      expect(fixture.store.rollbackCalls).toHaveLength(0);
    },
  );

  it("keeps an immutable prepared binding snapshot across Host awaits", async () => {
    const fixture = await createFixture();
    const expectedSessionId = `runtime:chat:${sha256(
      `ari-runtime-chat-session-v1\0${fixture.input.threadId}\0${fixture.input.responseId}`,
    )}`;
    const expectedRuntimeRevision =
      fixture.input.authorization.runtimeProfileRevision;
    fixture.host.stageHook = () => {
      fixture.store.binding.runtimeSessionId =
        "runtime:chat:mutated-after-prepare";
      fixture.store.binding.runtimeProfileRevision += 100;
    };

    const result = await fixture.dispatcher.dispatch(fixture.input);

    expect(fixture.store.binding.runtimeSessionId).toBe(
      "runtime:chat:mutated-after-prepare",
    );
    expect(fixture.store.binding.runtimeProfileRevision).toBe(
      expectedRuntimeRevision + 100,
    );
    expect(result).toMatchObject({
      outcome: "accepted",
      acceptanceSource: "start-response",
    });
    expect(fixture.host.startedParams).toMatchObject({
      sessionId: expectedSessionId,
      runtimeProfileRevision: expectedRuntimeRevision,
    });
    expect(fixture.host.startIdempotencyKey).toBe(
      `runtime.start.${sha256(
        `ari-runtime-chat-start-v1\0${expectedSessionId}`,
      )}`,
    );
  });

  it("single-flights concurrent dispatches for the same response", async () => {
    const fixture = await createFixture();

    const [first, second] = await Promise.all([
      fixture.dispatcher.dispatch(fixture.input),
      fixture.dispatcher.dispatch(fixture.input),
    ]);

    expect(first).toMatchObject({
      outcome: "accepted",
      acceptanceSource: "start-response",
      storeReplayed: false,
    });
    expect(second).toEqual(first);
    expect(fixture.store.beginCalls).toHaveLength(1);
    expect(fixture.host.stageCalls).toBe(1);
    expect(fixture.host.startCalls).toBe(1);
    expect(fixture.host.getCalls).toBe(0);
    expect(fixture.store.rollbackCalls).toHaveLength(0);
  });

  it("rejects concurrent provenance drift without another Store or Host call", async () => {
    const fixture = await createFixture();
    const first = fixture.dispatcher.dispatch(fixture.input);
    const drifted: AuthorizedRuntimeChatDispatchInput = {
      ...fixture.input,
      requestedReasoning: "low",
      resolvedReasoning: "low",
    };

    await expect(
      fixture.dispatcher.dispatch(drifted),
    ).rejects.toBeInstanceOf(StoreConflictError);
    const accepted = await first;

    expect(accepted.outcome).toBe("accepted");
    expect(fixture.store.beginCalls).toHaveLength(1);
    expect(fixture.host.stageCalls).toBe(1);
    expect(fixture.host.startCalls).toBe(1);
    expect(fixture.host.getCalls).toBe(0);
    expect(fixture.store.rollbackCalls).toHaveLength(0);
  });
});

interface FixtureOptions {
  storeStartsReplayed?: boolean;
  workspaceResolver?: RuntimeChatDispatchWorkspaceResolver;
}

async function createFixture(
  options: FixtureOptions = {},
): Promise<{
  dispatcher: AuthorizedRuntimeChatDispatcher;
  input: AuthorizedRuntimeChatDispatchInput;
  store: FakeDispatchStore;
  host: FakeDispatchHost;
}> {
  const dataDirectory = await temporaryDirectory("runtime-dispatch-data");
  const workspaceRoot = await temporaryDirectory(
    "runtime-dispatch-workspace",
  );
  const registryStore = new AriJsonStore({
    dataDir: dataDirectory,
    defaultProjectName: "Runtime dispatch test",
  });
  await registryStore.initialize();
  const project = (await registryStore.listProjects())[0]!;
  const workspaceBackend = new LocalWorkspaceBackend(registryStore, {
    workspaceRoot,
  });
  const workspace = await workspaceBackend.bindProject({
    projectId: project.id,
    kind: "managed",
  });
  const authorization = {
    agentDefinitionId: "agent:main:runtime-dispatch",
    agentDefinitionRevision: 3,
    runtimeProfileId: "runtime:codex:runtime-dispatch",
    runtimeProfileRevision: 4,
    modelProfileId: "model:codex:runtime-dispatch",
    modelProfileRevision: 5,
    workspaceBindingId: workspace.id,
    workspaceBindingRevision: workspace.revision,
  };
  const input: AuthorizedRuntimeChatDispatchInput = {
    threadId: "thread:runtime-dispatch",
    responseId: "response:runtime-dispatch",
    userContent: "Ari Runtime dispatch test",
    authorization,
    requestedReasoning: "high",
    resolvedReasoning: "high",
    promptBytes: Uint8Array.from(
      Buffer.from(
        "private runtime dispatch prompt canary 7c849cb5",
        "utf8",
      ),
    ),
  };
  const store = new FakeDispatchStore({
    projectId: project.id,
    startsReplayed: options.storeStartsReplayed ?? false,
  });
  const host = new FakeDispatchHost();
  const dispatcher = new AuthorizedRuntimeChatDispatcher({
    store,
    workspaceResolver:
      options.workspaceResolver ?? workspaceBackend,
    host,
  });
  return { dispatcher, input, store, host };
}

class FakeDispatchStore implements RuntimeChatDispatchStore {
  readonly beginCalls: BeginAuthorizedRuntimeChatInput[] = [];
  readonly rollbackCalls: RollbackAuthorizedRuntimeChatInput[] = [];
  rollbackResult = true;
  bindingMutator:
    | ((binding: AuthorizedBinding) => AuthorizedBinding)
    | undefined;
  prepareResultMutator:
    | ((prepared: PreparedStart) => unknown)
    | undefined;
  readonly #projectId: string;
  readonly #startsReplayed: boolean;
  #binding: AuthorizedBinding | undefined;
  #prepared = false;

  constructor(options: {
    projectId: string;
    startsReplayed: boolean;
  }) {
    this.#projectId = options.projectId;
    this.#startsReplayed = options.startsReplayed;
  }

  get binding(): AuthorizedBinding {
    if (!this.#binding) {
      throw new Error("The fake Store has not prepared a binding.");
    }
    return this.#binding;
  }

  async beginAuthorizedRuntimeChat(
    input: BeginAuthorizedRuntimeChatInput,
  ): Promise<PreparedStart> {
    this.beginCalls.push(structuredClone(input));
    const replayed = this.#startsReplayed || this.#prepared;
    this.#prepared = true;
    const baseBinding = bindingFromInput(input, this.#projectId);
    const binding = this.bindingMutator
      ? this.bindingMutator(baseBinding)
      : baseBinding;
    this.#binding = binding;
    const prepared: PreparedStart = {
      replayed,
      assistantMessage: {
        id: "message:assistant:runtime-dispatch",
      },
      binding,
    };
    if (this.prepareResultMutator) {
      return this.prepareResultMutator(prepared) as PreparedStart;
    }
    return prepared;
  }

  async rollbackAuthorizedRuntimeChatStart(
    input: RollbackAuthorizedRuntimeChatInput,
  ): Promise<RollbackAuthorizedRuntimeChatResult> {
    this.rollbackCalls.push(structuredClone(input));
    return { rolledBack: this.rollbackResult };
  }
}

class RejectingWorkspaceResolver
  implements RuntimeChatDispatchWorkspaceResolver
{
  async resolveManagedRuntimeWorkspace(
    _input: ManagedRuntimeWorkspaceRequest,
  ): Promise<never> {
    throw new StoreConflictError(
      "Synthetic managed workspace resolution failure.",
    );
  }
}

class FakeDispatchHost implements RuntimeChatDispatchHost {
  stageCalls = 0;
  startCalls = 0;
  getCalls = 0;
  stagedMetadata: RuntimeStageMetadata | undefined;
  stagedPrompt: Uint8Array | undefined;
  stageError: Error | undefined;
  startError: Error | undefined;
  persistSessionBeforeStartError = false;
  mutateStageInput = false;
  mutateStartInput = false;
  stageReceiptPatch: Partial<RuntimeStageReceipt> | undefined;
  stageHook: (() => void) | undefined;
  startedParams: RuntimeSessionStartParams | undefined;
  startIdempotencyKey: string | undefined;
  getMode: "stored" | "not-found" = "stored";
  sessionMutator:
    | ((session: RuntimeSessionRecordDto) => RuntimeSessionRecordDto)
    | undefined;
  #durableSession: RuntimeSessionRecordDto | undefined;

  async stageRuntimeSession(
    metadata: RuntimeStageMetadata,
    promptBytes: Uint8Array,
  ): Promise<RuntimeStageResult> {
    this.stageCalls += 1;
    this.stagedMetadata = structuredClone(metadata);
    this.stagedPrompt = promptBytes;
    this.stageHook?.();
    if (this.mutateStageInput) {
      metadata.start.runtimeProfileRevision += 1;
    }
    if (this.stageError) throw this.stageError;
    const receipt: RuntimeStageReceipt = {
      schemaVersion: 2,
      sessionId: metadata.start.sessionId,
      responseId: metadata.responseId,
      generation: 1,
      agentDefinitionId: metadata.agentDefinitionId,
      agentDefinitionRevision:
        metadata.agentDefinitionRevision,
      workspaceBindingId:
        metadata.start.workspaceBindingId,
      workspaceBindingRevision:
        metadata.workspaceBindingRevision,
      metadataHash: payloadHash(metadata),
      promptHash: metadata.start.promptHash,
      promptByteCount: metadata.start.promptByteCount,
      canonicalWorkspaceHash: sha256(metadata.workspacePath),
      canonicalWorkspaceByteCount: Buffer.byteLength(
        metadata.workspacePath,
        "utf8",
      ),
      expiresAtMs: Date.now() + 60_000,
      ...this.stageReceiptPatch,
    };
    return {
      receipt,
      replayed: false,
    };
  }

  async startRuntimeSession(
    params: RuntimeSessionStartParams,
    idempotencyKey: string,
  ): Promise<RuntimeSessionStartResultDto> {
    this.startCalls += 1;
    this.startedParams = structuredClone(params);
    this.startIdempotencyKey = idempotencyKey;
    if (this.mutateStartInput) {
      params.runtimeProfileRevision += 1;
    }
    const base = runtimeSession(params);
    const session = this.sessionMutator
      ? this.sessionMutator(base)
      : base;
    if (this.persistSessionBeforeStartError) {
      this.#durableSession = structuredClone(session);
    }
    if (this.startError) throw this.startError;
    this.#durableSession = structuredClone(session);
    return {
      session,
      replayed: false,
    };
  }

  async getRuntimeSession(
    _params: RuntimeSessionGetParams,
  ): Promise<RuntimeSessionGetResult> {
    this.getCalls += 1;
    if (
      this.getMode === "not-found" ||
      !this.#durableSession
    ) {
      throw new AgentHostClientError(
        "runtime_session_not_found",
        "Synthetic Runtime session not found.",
        404,
      );
    }
    return {
      session: structuredClone(this.#durableSession),
    };
  }
}

function bindingFromInput(
  input: BeginAuthorizedRuntimeChatInput,
  projectId: string,
): AuthorizedBinding {
  return {
    schemaVersion: 2,
    runtimeSessionId: input.execution.runtimeSessionId,
    generation: 1,
    runtimeKind: "codex-cli",
    runtimeProfileId: input.authorization.runtimeProfileId,
    runtimeProfileRevision:
      input.authorization.runtimeProfileRevision,
    modelProfileId: input.authorization.modelProfileId,
    modelProfileRevision:
      input.authorization.modelProfileRevision,
    workspaceBindingId:
      input.authorization.workspaceBindingId,
    workspaceBindingRevision:
      input.authorization.workspaceBindingRevision,
    permissionPolicyId: "policy:default:ask",
    permissionPolicyHash: sha256(
      "runtime dispatch read-only policy",
    ),
    providerId: "codex",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: input.execution.requestedReasoning,
    resolvedReasoning: input.execution.resolvedReasoning,
    promptHash: input.execution.promptHash,
    promptByteCount: input.execution.promptByteCount,
    agentSessionId: "agent-session:chat:runtime-dispatch",
    executionProjectId: projectId,
    agentDefinitionId:
      input.authorization.agentDefinitionId,
    agentDefinitionRevision:
      input.authorization.agentDefinitionRevision,
  };
}

function runtimeSession(
  start: RuntimeSessionStartParams,
): RuntimeSessionRecordDto {
  return {
    ...start,
    generation: 1,
    state: "running",
    version: 4,
    processId: 42,
    lastOutputSequence: 0,
    outputCheckpoint: { sequence: 0 },
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    startedAt: TIMESTAMP,
  };
}

async function temporaryDirectory(label: string): Promise<string> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), `ari-${label}-`),
  );
  temporaryDirectories.push(directory);
  return directory;
}
