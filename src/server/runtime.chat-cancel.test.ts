import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type {
  ModelResponse,
  ProviderReadiness,
  RuntimeChatExecutionBinding,
} from "@/core/types";
import type {
  RuntimeSessionCancelParams,
  RuntimeSessionCancelResult,
  RuntimeSessionGetParams,
  RuntimeSessionGetResult,
  RuntimeSessionRecordDto,
} from "@/agent-host/protocol";
import {
  ProviderGateway,
  type CompleteRequest,
  type ModelProvider,
  type ProviderDescriptor,
} from "./providers";
import { AgentHostClientError } from "./agent-host/client";
import { AriRuntime } from "./runtime";
import { AriJsonStore } from "./store";

class CancellableChatProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor = {
    id: "runtime-cancellable",
    label: "Runtime cancellable",
    model: "runtime-cancellable-model",
    remote: false,
    costClass: 0,
    maxSensitivity: "confidential",
    capabilities: new Set(["text"]),
    roles: new Set(["main"]),
    qualityByRole: { main: 100 },
  };
  private started?: () => void;
  readonly startedPromise = new Promise<void>((resolve) => {
    this.started = resolve;
  });

  async readiness(): Promise<ProviderReadiness> {
    return { id: this.descriptor.id, configured: true, ready: true };
  }

  async complete(request: CompleteRequest): Promise<ModelResponse> {
    this.started?.();
    return new Promise<ModelResponse>((_resolve, reject) => {
      const abort = () => {
        const error = new Error("cancelled");
        error.name = "AbortError";
        reject(error);
      };
      if (request.signal?.aborted) abort();
      else request.signal?.addEventListener("abort", abort, { once: true });
    });
  }
}

describe("AriRuntime Chat response cancellation", () => {
  it("owns one response per thread and cancels the active provider execution", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-runtime-chat-cancel-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      const provider = new CancellableChatProvider();
      const runtime = new AriRuntime({
        store,
        gateway: new ProviderGateway([provider]),
      });
      await runtime.initialize();
      const project = (await store.listProjects())[0];
      const thread = await store.createThread({ projectId: project.id, mode: "chat" });
      const input = {
        projectId: project.id,
        threadId: thread.id,
        userMessage: "keep working until cancelled",
        preferredProvider: provider.descriptor.id,
        preferredModel: provider.descriptor.model,
      };
      const execution = runtime.executeChat(input, crypto.randomUUID());
      const executionRejected = expect(execution).rejects.toThrow();
      await provider.startedPromise;

      await expect(runtime.executeChat(input, crypto.randomUUID())).rejects.toThrow(
        "이미 응답을 생성",
      );
      const cancellation = await runtime.cancelChatResponse(thread.id);
      expect(cancellation).toMatchObject({
        cancellationRequested: true,
        message: {
          status: "failed",
          metadata: { cancelled: true },
        },
      });
      await executionRejected;
      expect(
        (await store.listMessages(thread.id)).filter(
          (message) => message.role === "assistant" && message.status === "pending",
        ),
      ).toHaveLength(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("honors a response-id cancellation that reaches the server before dispatch", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ari-runtime-chat-precancel-"));
    try {
      const store = new AriJsonStore({ dataDir: directory });
      const provider = new CancellableChatProvider();
      const runtime = new AriRuntime({
        store,
        gateway: new ProviderGateway([provider]),
      });
      await runtime.initialize();
      const project = (await store.listProjects())[0];
      const thread = await store.createThread({ projectId: project.id, mode: "chat" });
      const responseId = crypto.randomUUID();

      await expect(runtime.cancelChatResponse(thread.id, responseId)).resolves.toEqual({
        cancellationRequested: true,
      });
      await expect(
        runtime.executeChat(
          {
            projectId: project.id,
            threadId: thread.id,
            userMessage: "do not start",
            preferredProvider: provider.descriptor.id,
            preferredModel: provider.descriptor.model,
          },
          responseId,
        ),
      ).rejects.toThrow("cancelled");
      expect((await store.listMessages(thread.id)).at(-1)).toMatchObject({
        status: "failed",
        metadata: { cancelled: true },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not cancel a different persisted response when an exact ID is requested", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "ari-runtime-chat-cancel-identity-"),
    );
    try {
      const store = new AriJsonStore({ dataDir: directory });
      const runtime = new AriRuntime({
        store,
        gateway: new ProviderGateway([]),
      });
      await runtime.initialize();
      const project = (await store.listProjects())[0];
      const thread = await store.createThread({
        projectId: project.id,
        mode: "chat",
      });
      const started = await store.beginChat({
        threadId: thread.id,
        userContent: "identity test",
        responseId: "persisted-response-id",
      });

      await expect(
        runtime.cancelChatResponse(thread.id, "different-response-id"),
      ).rejects.toThrow("일치하지 않습니다");
      expect(await store.getMessage(started.assistantMessage.id)).toMatchObject({
        status: "pending",
        content: "",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("forwards Runtime Chat cancellation to Agent Host and leaves terminal state authoritative", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "ari-runtime-host-chat-cancel-"),
    );
    try {
      const store = new AriJsonStore({
        dataDir: directory,
        registryEnvironment: {},
      });
      const host = new FakeRuntimeCancellationClient();
      const runtime = new AriRuntime({
        store,
        gateway: new ProviderGateway([]),
        runtimeChatCancellationClient: host,
      });
      await runtime.initialize();
      const project = (await store.listProjects())[0];
      const thread = await store.createThread({
        projectId: project.id,
        mode: "chat",
      });
      const run = await store.createRun({
        projectId: project.id,
        threadId: thread.id,
        objective: "Host cancellation policy fixture",
        status: "running",
      });
      const binding = runtimeChatBinding();
      const agentSessionId = "agent-session-host-cancel";
      await store.mutateRegistry((registry) => {
        registry.runtimeProfiles.push({
          schemaVersion: 2,
          id: binding.runtimeProfileId,
          revision: binding.runtimeProfileRevision,
          displayName: "Codex test runtime",
          enabled: true,
          userDisabled: false,
          managedBy: "user",
          createdAt: "2026-07-18T00:00:00.000Z",
          updatedAt: "2026-07-18T00:00:00.000Z",
          kind: "codex-cli",
          availability: "ready",
          supportedRoles: ["main"],
          capabilities: ["chat"],
          workspaceMode: "scoped-folder",
          inputProtocol: "stdin",
          outputProtocol: "jsonl",
          maxSensitivity: "confidential",
        });
        registry.modelProfiles.push({
          schemaVersion: 1,
          id: binding.modelProfileId,
          revision: binding.modelProfileRevision,
          displayName: "Terra test model",
          enabled: true,
          userDisabled: false,
          managedBy: "user",
          createdAt: "2026-07-18T00:00:00.000Z",
          updatedAt: "2026-07-18T00:00:00.000Z",
          runtimeProfileId: binding.runtimeProfileId,
          modelId: binding.resolvedModel,
          capabilities: ["chat"],
          reasoningEfforts: ["medium"],
          contextWindowSource: "unknown",
          availability: "verified",
          usageSource: "cli_reported",
        });
        registry.agentDefinitions.push({
          schemaVersion: 2,
          id: "agent-definition-host-cancel",
          revision: 1,
          displayName: "Host cancellation test",
          enabled: true,
          userDisabled: false,
          managedBy: "user",
          createdAt: "2026-07-18T00:00:00.000Z",
          updatedAt: "2026-07-18T00:00:00.000Z",
          familyId: "agent-family-host-cancel",
          isCurrent: true,
          instructionsRef: "test-instructions",
          instructionsHash: "test-instructions-hash",
          roles: ["main"],
          runtimeSelector: {
            allowedRuntimeIds: [binding.runtimeProfileId],
            allowedKinds: ["codex-cli"],
          },
          modelSelector: {
            mode: "manual",
            allowedModelIds: [binding.modelProfileId],
            requiredCapabilities: [],
            fallbackPolicy: "none",
          },
          defaultReasoning: "medium",
          toolAllowlist: [],
          permissionPolicyId: binding.permissionPolicyId,
          workspaceAccess: "read",
          concurrency: 1,
          timeoutMs: 60_000,
          retryLimit: 0,
        });
        registry.agentSessions.push({
          schemaVersion: 1,
          id: agentSessionId,
          revision: 1,
          displayName: "Host cancellation session",
          enabled: true,
          userDisabled: false,
          managedBy: "system",
          createdAt: "2026-07-18T00:00:00.000Z",
          updatedAt: "2026-07-18T00:00:00.000Z",
          projectId: project.id,
          runId: run.id,
          agentDefinitionId: "agent-definition-host-cancel",
          agentDefinitionRevision: 1,
          runtimeProfileId: binding.runtimeProfileId,
          runtimeProfileRevision: binding.runtimeProfileRevision,
          modelProfileId: binding.modelProfileId,
          modelProfileRevision: binding.modelProfileRevision,
          state: "running",
          startedAt: "2026-07-18T00:00:00.000Z",
        });
      });
      const started = await store.beginRuntimeChat({
        threadId: thread.id,
        responseId: "response-runtime-host-cancel",
        userContent: "stop the Host session",
        binding,
      });
      host.session = runtimeSession({
        projectId: project.id,
        threadId: thread.id,
        binding,
        agentSessionId,
      });

      host.session = {
        ...host.session!,
        promptHash: "c".repeat(64),
      };
      await expect(
        runtime.cancelChatResponse(
          thread.id,
          "response-runtime-host-cancel",
        ),
      ).rejects.toThrow("provenance");
      expect(host.calls).toHaveLength(0);
      host.session = {
        ...host.session!,
        promptHash: binding.promptHash,
      };

      host.failNextCancellationAsUnavailable = true;
      await expect(
        runtime.cancelChatResponse(
          thread.id,
          "response-runtime-host-cancel",
        ),
      ).rejects.toBeInstanceOf(AgentHostClientError);
      await waitUntil(async () => host.calls.length === 2);
      await waitUntil(async () =>
        (await store.listPendingRuntimeCancellations()).length === 0
      );
      expect(host.calls).toEqual([
        {
          sessionId: binding.runtimeSessionId,
          generation: binding.generation,
          expectedVersion: 4,
          expectedAgentSessionId:
            "agent-session-host-cancel",
          expectedPermissionPolicyHash:
            binding.permissionPolicyHash,
          expectedWorkspaceBindingId:
            binding.workspaceBindingId,
        },
        {
          sessionId: binding.runtimeSessionId,
          generation: binding.generation,
          expectedVersion: 4,
          expectedAgentSessionId:
            "agent-session-host-cancel",
          expectedPermissionPolicyHash:
            binding.permissionPolicyHash,
          expectedWorkspaceBindingId:
            binding.workspaceBindingId,
        },
      ]);
      expect(host.idempotencyKeys).toHaveLength(2);
      expect(host.idempotencyKeys[0]).toMatch(/^runtime-cancel:[a-f0-9]{64}$/);
      expect(host.idempotencyKeys[1]).toBe(host.idempotencyKeys[0]);
      expect(host.getCalls).toEqual([
        binding.runtimeSessionId,
        binding.runtimeSessionId,
        binding.runtimeSessionId,
      ]);
      expect(await store.getMessage(started.assistantMessage.id)).toMatchObject({
        status: "pending",
        content: "",
        runtimeChat: {
          cancellation: {
            state: "applied",
            runtimeSessionId: binding.runtimeSessionId,
            generation: binding.generation,
          },
        },
      });
      expect((await store.snapshot()).usageEntries).toHaveLength(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

class FakeRuntimeCancellationClient {
  readonly calls: RuntimeSessionCancelParams[] = [];
  readonly getCalls: string[] = [];
  readonly idempotencyKeys: string[] = [];
  session?: RuntimeSessionRecordDto;
  failNextCancellationAsUnavailable = false;

  async getRuntimeSession(
    params: RuntimeSessionGetParams,
  ): Promise<RuntimeSessionGetResult> {
    this.getCalls.push(params.sessionId);
    if (!this.session || this.session.sessionId !== params.sessionId) {
      throw new Error("Fake Host session was not configured.");
    }
    return { session: structuredClone(this.session) };
  }

  async cancelRuntimeSession(
    params: RuntimeSessionCancelParams,
    idempotencyKey: string,
  ): Promise<RuntimeSessionCancelResult> {
    this.calls.push(structuredClone(params));
    this.idempotencyKeys.push(idempotencyKey);
    if (this.failNextCancellationAsUnavailable) {
      this.failNextCancellationAsUnavailable = false;
      throw new AgentHostClientError(
        "unavailable",
        "fixture ambiguous Host failure",
        503,
      );
    }
    if (!this.session) throw new Error("Fake Host session was not configured.");
    return {
      session: structuredClone(this.session),
      cancellationRequested: true,
    };
  }
}

async function waitUntil(
  predicate: () => Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for Runtime cancellation recovery.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function runtimeChatBinding(): RuntimeChatExecutionBinding {
  return {
    schemaVersion: 1,
    runtimeSessionId: "runtime-session-host-cancel",
    generation: 1,
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime-profile-codex",
    runtimeProfileRevision: 1,
    modelProfileId: "model-profile-terra",
    modelProfileRevision: 1,
    workspaceBindingId: "workspace-binding-runtime",
    permissionPolicyId: "policy:default:ask",
    permissionPolicyHash: "a".repeat(64),
    providerId: "codex",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "medium",
    resolvedReasoning: "medium",
    promptHash: "b".repeat(64),
    promptByteCount: 24,
  };
}

function runtimeSession(input: {
  projectId: string;
  threadId: string;
  binding: RuntimeChatExecutionBinding;
  agentSessionId: string;
}): RuntimeSessionRecordDto {
  return {
    sessionId: input.binding.runtimeSessionId,
    runtimeKind: "codex-cli",
    resultConsumer: "ari-runtime-chat-v1",
    projectId: input.projectId,
    threadId: input.threadId,
    agentSessionId: input.agentSessionId,
    runtimeProfileId: input.binding.runtimeProfileId,
    runtimeProfileRevision: input.binding.runtimeProfileRevision,
    modelProfileId: input.binding.modelProfileId,
    modelProfileRevision: input.binding.modelProfileRevision,
    requestedModel: input.binding.requestedModel,
    resolvedModel: input.binding.resolvedModel,
    requestedReasoning: input.binding.requestedReasoning,
    resolvedReasoning: input.binding.resolvedReasoning,
    workspaceBindingId: input.binding.workspaceBindingId,
    permissionPolicyId: input.binding.permissionPolicyId,
    permissionPolicyHash: input.binding.permissionPolicyHash,
    effectiveSandbox: "read-only",
    promptHash: input.binding.promptHash,
    promptByteCount: input.binding.promptByteCount,
    generation: input.binding.generation,
    state: "cancelling",
    version: 4,
    lastOutputSequence: 0,
    outputCheckpoint: { sequence: 0 },
    createdAt: "2026-07-18T00:00:00.000Z",
    updatedAt: "2026-07-18T00:00:01.000Z",
    cancelRequestedAt: "2026-07-18T00:00:01.000Z",
  };
}
