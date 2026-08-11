import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sha256 } from "../.ari-build/agent-host/canonical.js";
import { AgentHostDatabase } from "../.ari-build/agent-host/database.js";
import { AgentHostService } from "../.ari-build/agent-host/service.js";
import { createConfiguredWindowsBrokerRuntime } from "../.ari-build/agent-host/runtime/windows-broker-runtime-factory.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const canaryRoot = path.join(
  root,
  ".ari-build",
  "agent-host-codex-canary",
);
const workspaceRoot = path.join(canaryRoot, "workspaces");
const projectId = "project-agent-host-canary";
const workspace = path.join(workspaceRoot, "projects", projectId);
const databasePath = path.join(canaryRoot, "agent-host.db");
const runtimeDirectory = path.join(canaryRoot, "runtime");
const sessionId = `host-canary-${Date.now()}`;
const promptText =
  "Reply with exactly ARI_AGENT_HOST_STORE_CANARY_OK. Do not use tools.";
const prompt = Buffer.from(promptText, "utf8");
const promptHash = sha256(prompt);
const permissionPolicyHash = sha256("read-only-canary-policy");
const startedAt = Date.now();
let database;
let service;
let passed = false;

await rm(canaryRoot, { recursive: true, force: true });
await mkdir(workspace, { recursive: true });

try {
  database = new AgentHostDatabase(databasePath);
  const supervisor = await createConfiguredWindowsBrokerRuntime({
    database,
    environment: {
      ...process.env,
      ARI_WINDOWS_RUNTIME_LAUNCH: "1",
      ARI_WORKSPACE_ROOT: workspaceRoot,
      ARI_CODEX_RUNTIME_BUNDLE_ID: "codex-0.146.1-win32-x64",
    },
  });
  if (!supervisor?.runtimeStaging) {
    throw new Error("host_canary_runtime_unavailable");
  }
  service = new AgentHostService(database, {
    hostId: randomUUID(),
    runtimeDirectory,
    runtimeSupervisor: supervisor,
  });
  await service.start();

  const request = {
    sessionId,
    runtimeKind: "codex-cli",
    resultConsumer: "ari-runtime-chat-v1",
    runtimeProfileId: "runtime-codex-canary",
    runtimeProfileRevision: 1,
    modelProfileId: "model-terra-canary",
    modelProfileRevision: 1,
    projectId,
    threadId: "thread-agent-host-canary",
    attemptId: "response-agent-host-canary",
    agentSessionId: "agent-session-agent-host-canary",
    workspaceBindingId: "workspace-agent-host-canary",
    permissionPolicyId: "permission-read-only-canary",
    permissionPolicyHash,
    effectiveSandbox: "read-only",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "low",
    resolvedReasoning: "low",
    promptHash,
    promptByteCount: prompt.byteLength,
    generation: 1,
  };
  const stageStart = structuredClone(request);
  delete stageStart.generation;
  await supervisor.runtimeStaging.stage(
    {
      schemaVersion: 1,
      start: stageStart,
      generation: 1,
      responseId: "response-agent-host-canary",
      agentDefinitionId: "agent-definition-agent-host-canary",
      agentDefinitionRevision: 1,
      workspaceBindingRevision: 1,
      workspacePath: workspace,
    },
    prompt,
  );
  await service.runtime.start(
    request,
    `agent-host-canary-start-${sessionId}`,
    {
      sessionId,
      generation: 1,
      canonicalWorkspaceHash: sha256(workspace),
      canonicalWorkspaceByteCount: Buffer.byteLength(
        workspace,
        "utf8",
      ),
    },
  );

  const terminal = await waitForTerminal(service, sessionId, 180_000);
  const controller =
    database.runtimeControllerJournalV5().get(sessionId, 1);
  const claims = database.claimRuntimeTerminalDeliveries({
    consumerId: "ari-runtime-chat-v1",
    workerOwnerId: "agent-host-canary-worker",
    limit: 2,
    nowMs: Date.now(),
  });
  passed =
    terminal.state === "completed" &&
    terminal.sanitizedFinalResponse?.text ===
      "ARI_AGENT_HOST_STORE_CANARY_OK" &&
    terminal.sanitizedReportedUsage?.source === "cli_reported" &&
    (terminal.sanitizedReportedUsage.inputTokens ?? 0) > 0 &&
    (terminal.sanitizedReportedUsage.outputTokens ?? 0) > 0 &&
    controller?.state === "empty" &&
    claims.deliveries.length === 1 &&
    claims.deliveries[0]?.aggregateId === sessionId;

  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      hostOwnedRuntimeSession: true,
      sessionState: terminal.state,
      finalResponseObserved:
        terminal.sanitizedFinalResponse?.text ===
        "ARI_AGENT_HOST_STORE_CANARY_OK",
      usageSource:
        terminal.sanitizedReportedUsage?.source ?? "unavailable",
      inputTokens:
        terminal.sanitizedReportedUsage?.inputTokens ?? null,
      cachedInputTokens:
        terminal.sanitizedReportedUsage?.cachedInputTokens ?? null,
      outputTokens:
        terminal.sanitizedReportedUsage?.outputTokens ?? null,
      reasoningTokens:
        terminal.sanitizedReportedUsage?.reasoningTokens ?? null,
      controllerState: controller?.state ?? null,
      terminalDeliveryClaims: claims.deliveries.length,
      elapsedMs: Date.now() - startedAt,
      runtimeLaunchEnabled: false,
      productionReady: false,
      realProviderCalls:
        terminal.sanitizedReportedUsage?.source === "cli_reported"
          ? 1
          : 0,
      canaryPassed: passed,
    })}\n`,
  );
  if (!passed) process.exitCode = 2;
} catch (error) {
  const session = safeSessionSnapshot(service, sessionId);
  const controller =
    database?.runtimeControllerJournalV5().get(sessionId, 1);
  process.stderr.write(
    `${JSON.stringify({
      schemaVersion: 1,
      canaryFailure: safeError(error),
      sessionState: session?.state ?? null,
      sessionVersion: session?.version ?? null,
      sessionFailureCode: session?.failureCode ?? null,
      outputCheckpointSequence:
        session?.outputCheckpointSequence ?? null,
      terminalFrameSequence:
        session?.terminalFrameSequence ?? null,
      controllerState: controller?.state ?? null,
      controllerVersion: controller?.controllerVersion ?? null,
      controllerRootPid: controller?.rootPid ?? null,
      elapsedMs: Date.now() - startedAt,
    })}\n`,
  );
  throw error;
} finally {
  prompt.fill(0);
  if (service) {
    await service.stop().catch(() => undefined);
  }
  database?.close();
  if (
    passed ||
    process.env.ARI_KEEP_FAILED_CANARY_ARTIFACTS !== "1"
  ) {
    await rm(canaryRoot, { recursive: true, force: true });
  }
}

async function waitForTerminal(service, runtimeSessionId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const session = service.runtime.get(runtimeSessionId);
    if (
      session.state === "completed" ||
      session.state === "failed" ||
      session.state === "cancelled" ||
      session.state === "interrupted"
    ) {
      return session;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("host_canary_timeout");
}

function safeSessionSnapshot(service, runtimeSessionId) {
  try {
    return service?.runtime.get(runtimeSessionId);
  } catch {
    return undefined;
  }
}

function safeError(error) {
  if (!(error instanceof Error)) return { name: "Error" };
  return {
    name: error.name,
    ...("code" in error && typeof error.code === "string"
      ? { code: error.code }
      : {}),
  };
}
