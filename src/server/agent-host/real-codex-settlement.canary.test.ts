import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "@/agent-host/database";
import {
  AGENT_HOST_PROTOCOL_VERSION,
  type RuntimeSessionGetResult,
  type RuntimeTerminalAckResult,
  type RuntimeTerminalClaimDueResult,
  type RuntimeTerminalConsumerStatusResult,
  type RuntimeTerminalDeferResult,
} from "@/agent-host/protocol";
import { AgentHostService } from "@/agent-host/service";
import { sha256 } from "@/agent-host/canonical";
import { createConfiguredWindowsBrokerRuntime } from "@/agent-host/runtime/windows-broker-runtime-factory";
import type {
  AgentDefinition,
  ModelProfile,
  RuntimeProfile,
  WorkspaceBinding,
} from "@/core/registry";
import type { BeginAuthorizedRuntimeChatInput } from "@/server/store";
import { AriJsonStore } from "@/server/store";
import {
  RuntimeTerminalConsumerReconciler,
  type RuntimeTerminalConsumerClient,
} from "./terminal-consumer-reconciler";

const REAL_CANARY =
  process.env.ARI_REAL_CODEX_SETTLEMENT_CANARY === "1";
const canaryIt = REAL_CANARY ? it : it.skip;
const directories: string[] = [];
const CANARY_ROOT = path.resolve(
  process.cwd(),
  ".ari-build",
  "real-codex-settlement-canaries",
);

afterAll(async () => {
  for (const directory of directories.splice(0)) {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(`${CANARY_ROOT}${path.sep}`)) {
      throw new Error("Refusing to clean a non-temporary canary directory.");
    }
    await rm(resolved, { recursive: true, force: true });
  }
});

describe("real Host-owned Codex Store settlement canary", () => {
  canaryIt(
    "settles pending Store state before exact terminal acknowledgement",
    async () => {
      await mkdir(CANARY_ROOT, { recursive: true });
      const directory = await mkdtemp(
        path.join(CANARY_ROOT, "run-"),
      );
      directories.push(directory);
      const dataDirectory = path.join(directory, "data");
      const workspaceRoot = path.join(directory, "workspaces");
      const databasePath = path.join(directory, "agent-host.db");
      const runtimeDirectory = path.join(directory, "runtime");
      const promptText =
        "Reply with exactly ARI_STORE_SETTLEMENT_CANARY_OK. Do not use tools.";
      const prompt = Buffer.from(promptText, "utf8");
      let database: AgentHostDatabase | undefined;
      let service: AgentHostService | undefined;

      try {
        const store = new AriJsonStore({
          dataDir: dataDirectory,
          registryEnvironment: {},
        });
        await store.initialize();
        const project = (await store.listProjects())[0]!;
        const workspacePath = path.join(
          workspaceRoot,
          "projects",
          project.id,
        );
        await mkdir(workspacePath, { recursive: true });
        const thread = await store.createThread({
          projectId: project.id,
          mode: "chat",
          title: "Real Codex settlement canary",
        });
        const registry = registryFixture(project.id, workspacePath);
        await store.mutateRegistry((current) => {
          current.runtimeProfiles.push(registry.runtime);
          current.modelProfiles.push(registry.model);
          current.agentDefinitions.push(registry.agent);
          current.workspaceBindings.push(registry.workspace);
        });

        const runtimeSessionId = `store-canary-${Date.now()}`;
        const responseId = "response-real-codex-settlement-canary";
        const beginInput: BeginAuthorizedRuntimeChatInput = {
          threadId: thread.id,
          responseId,
          userContent: promptText,
          authorization: {
            agentDefinitionId: registry.agent.id,
            agentDefinitionRevision: registry.agent.revision,
            runtimeProfileId: registry.runtime.id,
            runtimeProfileRevision: registry.runtime.revision,
            modelProfileId: registry.model.id,
            modelProfileRevision: registry.model.revision,
            workspaceBindingId: registry.workspace.id,
            workspaceBindingRevision: registry.workspace.revision,
          },
          execution: {
            runtimeSessionId,
            generation: 1,
            requestedReasoning: "low",
            resolvedReasoning: "low",
            promptHash: sha256(promptText),
            promptByteCount: prompt.byteLength,
          },
        };
        const pending = await store.beginAuthorizedRuntimeChat(
          beginInput,
        );
        expect(pending.assistantMessage.status).toBe("pending");

        database = new AgentHostDatabase(databasePath);
        const programFiles =
          process.env.ProgramFiles ?? process.env.ProgramW6432;
        expect(process.platform).toBe("win32");
        expect(programFiles).toBeTruthy();
        expect(database).toBeInstanceOf(AgentHostDatabase);
        const supervisor = await createConfiguredWindowsBrokerRuntime({
          database,
          platform: "win32",
          environment: {
            ...process.env,
            ProgramFiles: programFiles,
            ARI_WINDOWS_RUNTIME_LAUNCH: "1",
            ARI_WORKSPACE_ROOT: workspaceRoot,
            ARI_CODEX_RUNTIME_BUNDLE_ID:
              "codex-0.144.4-win32-x64",
          },
        });
        if (!supervisor?.runtimeStaging) {
          throw new Error("real_canary_runtime_unavailable");
        }
        service = new AgentHostService(database, {
          hostId: randomUUID(),
          runtimeDirectory,
          runtimeSupervisor: supervisor,
        });
        await service.start();

        const binding = pending.binding;
        const start = {
          sessionId: binding.runtimeSessionId,
          runtimeKind: "codex-cli" as const,
          resultConsumer: "ari-runtime-chat-v1" as const,
          projectId: binding.executionProjectId,
          threadId: thread.id,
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
          effectiveSandbox: "read-only" as const,
          promptHash: binding.promptHash,
          promptByteCount: binding.promptByteCount,
        };
        await supervisor.runtimeStaging.stage(
          {
            schemaVersion: 1,
            start,
            generation: 1,
            responseId,
            agentDefinitionId: binding.agentDefinitionId,
            agentDefinitionRevision:
              binding.agentDefinitionRevision,
            workspaceBindingRevision:
              binding.workspaceBindingRevision,
            workspacePath,
          },
          prompt,
        );
        await service.runtime.start(
          { ...start, generation: 1 },
          `real-codex-settlement-start-${runtimeSessionId}`,
          {
            sessionId: runtimeSessionId,
            generation: 1,
            canonicalWorkspaceHash: sha256(workspacePath),
            canonicalWorkspaceByteCount: Buffer.byteLength(
              workspacePath,
              "utf8",
            ),
          },
        );
        const terminal = await waitForTerminal(
          service,
          runtimeSessionId,
          180_000,
        );
        expect(terminal).toMatchObject({
          state: "completed",
          sanitizedFinalResponse: {
            text: "ARI_STORE_SETTLEMENT_CANARY_OK",
          },
          sanitizedReportedUsage: {
            source: "cli_reported",
          },
        });
        expect(
          database
            .runtimeControllerJournalV5()
            .get(runtimeSessionId, 1),
        ).toMatchObject({ state: "empty" });

        const reconciler = new RuntimeTerminalConsumerReconciler(
          store,
          serviceClient(service),
          "real-codex-settlement-worker",
        );
        const settlement = await reconciler.reconcilePage({
          limit: 2,
        });
        expect(settlement).toMatchObject({
          claimed: 1,
          reconciled: 1,
          acknowledged: 1,
          deferred: 0,
        });
        const snapshot = await store.snapshot();
        const assistant = snapshot.messages.find(
          (message) =>
            message.role === "assistant" &&
            message.runtimeChat?.responseId === responseId,
        );
        expect(assistant).toMatchObject({
          status: "completed",
          content: "ARI_STORE_SETTLEMENT_CANARY_OK",
        });
        expect(
          snapshot.usageEntries.filter(
            (entry) =>
              entry.runtimeChat?.responseId === responseId,
          ),
        ).toHaveLength(1);
        const status = await reconciler.consumerStatus();
        expect(status.counts).toMatchObject({
          pending: 0,
          claimed: 0,
          deferred: 0,
          acknowledged: 1,
        });

        process.stdout.write(
          `${JSON.stringify({
            schemaVersion: 1,
            storePendingCreated: true,
            hostTerminalState: terminal.state,
            controllerState: "empty",
            storeAssistantState: assistant?.status ?? null,
            usageEntries: snapshot.usageEntries.filter(
              (entry) =>
                entry.runtimeChat?.responseId === responseId,
            ).length,
            terminalAcknowledged: status.counts.acknowledged,
            inputTokens:
              terminal.sanitizedReportedUsage?.inputTokens ?? null,
            cachedInputTokens:
              terminal.sanitizedReportedUsage?.cachedInputTokens ??
              null,
            outputTokens:
              terminal.sanitizedReportedUsage?.outputTokens ?? null,
            reasoningTokens:
              terminal.sanitizedReportedUsage?.reasoningTokens ??
              null,
            runtimeLaunchEnabled: false,
            productionReady: false,
            realProviderCalls: 1,
            canaryPassed: true,
          })}\n`,
        );
      } finally {
        prompt.fill(0);
        if (service) await service.stop().catch(() => undefined);
        database?.close();
      }
    },
    240_000,
  );
});

function registryFixture(
  projectId: string,
  workspacePath: string,
): {
  runtime: RuntimeProfile;
  model: ModelProfile;
  agent: AgentDefinition;
  workspace: WorkspaceBinding;
} {
  const timestamp = new Date().toISOString();
  const runtime: RuntimeProfile = {
    schemaVersion: 2,
    id: "runtime:user:real-codex-canary",
    revision: 1,
    displayName: "Real Codex canary Runtime",
    enabled: true,
    userDisabled: false,
    managedBy: "user",
    createdAt: timestamp,
    updatedAt: timestamp,
    kind: "codex-cli",
    commandRef: "codex",
    version: "0.144.4",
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
    id: "model:user:real-codex-canary",
    revision: 1,
    displayName: "GPT-5.6 Terra canary",
    enabled: true,
    userDisabled: false,
    managedBy: "user",
    createdAt: timestamp,
    updatedAt: timestamp,
    runtimeProfileId: runtime.id,
    modelId: "gpt-5.6-terra",
    capabilities: ["chat"],
    reasoningEfforts: ["low"],
    contextWindowSource: "unknown",
    availability: "verified",
    usageSource: "cli_reported",
  };
  const agent: AgentDefinition = {
    schemaVersion: 2,
    id: "agent:user:real-codex-canary",
    revision: 1,
    displayName: "Real Codex canary Main Agent",
    enabled: true,
    userDisabled: false,
    managedBy: "user",
    createdAt: timestamp,
    updatedAt: timestamp,
    familyId: "agent-family:user:real-codex-canary",
    isCurrent: true,
    instructionsRef: "registry:canary:real-codex",
    instructionsHash: sha256("real-codex-canary-instructions"),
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
    defaultReasoning: "low",
    toolAllowlist: [],
    permissionPolicyId: "policy:default:ask",
    workspaceAccess: "read",
    concurrency: 1,
    timeoutMs: 180_000,
    retryLimit: 0,
  };
  const workspace: WorkspaceBinding = {
    schemaVersion: 1,
    id: "workspace:user:real-codex-canary",
    revision: 1,
    displayName: "Real Codex canary workspace",
    enabled: true,
    userDisabled: false,
    managedBy: "system",
    createdAt: timestamp,
    updatedAt: timestamp,
    projectId,
    kind: "managed",
    rootPath: workspacePath,
    access: "read",
    status: "ready",
  };
  return { runtime, model, agent, workspace };
}

function serviceClient(
  service: AgentHostService,
): RuntimeTerminalConsumerClient {
  const call = async <T>(
    method:
      | "runtime.terminal.claimDue"
      | "runtime.terminal.ack"
      | "runtime.terminal.defer"
      | "runtime.terminal.consumerStatus"
      | "runtime.session.get",
    params: object,
  ): Promise<T> =>
    (await service.handle({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: randomUUID(),
      method,
      params,
    } as never)) as T;
  return {
    claimDueRuntimeTerminalDeliveries: (params) =>
      call<RuntimeTerminalClaimDueResult>(
        "runtime.terminal.claimDue",
        params,
      ),
    acknowledgeRuntimeTerminalDelivery: (params) =>
      call<RuntimeTerminalAckResult>("runtime.terminal.ack", params),
    deferRuntimeTerminalDelivery: (params) =>
      call<RuntimeTerminalDeferResult>(
        "runtime.terminal.defer",
        params,
      ),
    getRuntimeTerminalConsumerStatus: (params) =>
      call<RuntimeTerminalConsumerStatusResult>(
        "runtime.terminal.consumerStatus",
        params,
      ),
    getRuntimeSession: (params) =>
      call<RuntimeSessionGetResult>("runtime.session.get", params),
  };
}

async function waitForTerminal(
  service: AgentHostService,
  sessionId: string,
  timeoutMs: number,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const session = service.runtime.get(sessionId);
    if (
      session.state === "completed" ||
      session.state === "failed" ||
      session.state === "cancelled" ||
      session.state === "interrupted"
    ) {
      return session;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("real_codex_settlement_canary_timeout");
}
