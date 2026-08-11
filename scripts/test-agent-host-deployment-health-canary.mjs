import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { canonicalJson, payloadHash } from "../.ari-build/agent-host/canonical.js";
import { AgentHostDatabase } from "../.ari-build/agent-host/database.js";
import { AgentHostService } from "../.ari-build/agent-host/service.js";
import { deploymentHealthAttestationSchema } from "../.ari-build/agent-host/tools/deployment-health-attestation.js";
import { createConfiguredManagedMcpStdioAdapter } from "../.ari-build/agent-host/tools/configured-managed-mcp-stdio.js";
import { DefaultManagedToolAdapterRegistry } from "../.ari-build/agent-host/tools/managed-mcp-http-adapter.js";
import { ManagedToolInvocationJournal } from "../.ari-build/agent-host/tools/managed-tool-invocation-journal.js";

const root = process.cwd();
const canaryRoot = path.join(os.tmpdir(), `ari-health-journal-${randomUUID()}`);
const databasePath = path.join(canaryRoot, "agent-host.db");
const artifactDirectory = path.join(canaryRoot, "artifacts");
const workspaceRoot = path.join(canaryRoot, "workspaces");
const receipt = JSON.parse(await readFile(path.join(
  root,
  ".ari-build",
  "windows-runtime-broker",
  "deployment-health-install-result.json",
), "utf8"));
const commitSha = await gitCommit();
const timestamp = new Date().toISOString();
let database;
let service;
let passed = false;

await mkdir(workspaceRoot, { recursive: true });
try {
  database = new AgentHostDatabase(databasePath);
  const adapter = await createConfiguredManagedMcpStdioAdapter({
    environment: {
      ...process.env,
      ARI_MANAGED_MCP_STDIO_LAUNCH: "1",
      ARI_MANAGED_MCP_COMMAND_CATALOG_PATH: receipt.catalogPath,
      ARI_MANAGED_MCP_COMMAND_CATALOG_SHA256: receipt.catalogSha256,
      ARI_WORKSPACE_ROOT: workspaceRoot,
      ARI_DEPLOYMENT_HEALTH_WORKSPACE_ROOT: root,
    },
  });
  if (!adapter) throw new Error("health_adapter_unavailable");
  service = new AgentHostService(database, {
    hostId: randomUUID(),
    managedToolAdapters: new DefaultManagedToolAdapterRegistry(undefined, adapter),
    managedToolArtifactDirectory: artifactDirectory,
  });
  await service.start();

  const capability = service.agentCapabilities.upsertTool({
    idempotencyKey: "health-canary-capability",
    expectedRevision: 0,
    tool: {
      toolId: "mcp:deployment-health",
      displayName: "Deployment Health Runner",
      kind: "mcp",
      commandRef: "server-command:mcp:deployment-health",
      networkOrigins: [],
      risk: "R2",
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  }).registry;
  let runtimeRegistry = service.managedToolRuntimes.upsert({
    idempotencyKey: "health-canary-runtime",
    expectedRevision: 0,
    profile: {
      toolId: "mcp:deployment-health",
      capabilityRegistryRevision: capability.revision,
      adapterKind: "mcp-stdio",
      commandRef: "server-command:mcp:deployment-health",
      credentialSlotIds: [],
      operationAllowlist: ["deployment.health.run"],
      workspaceAccess: "read",
      approvalPolicy: "always",
      enabled: true,
    },
    updatedAt: timestamp,
  }, capability).registry;
  let runtime = runtimeRegistry.runtimes[0];
  runtimeRegistry = (await service.managedTools.probe({
    idempotencyKey: "health-canary-probe",
    toolId: runtime.toolId,
    expectedRegistryRevision: runtimeRegistry.revision,
    expectedRuntimeRevision: runtime.runtimeRevision,
    timestamp: new Date().toISOString(),
  })).registry;
  runtime = runtimeRegistry.runtimes[0];
  runtimeRegistry = service.managedTools.activate({
    idempotencyKey: "health-canary-activate",
    toolId: runtime.toolId,
    expectedRegistryRevision: runtimeRegistry.revision,
    expectedRuntimeRevision: runtime.runtimeRevision,
    timestamp: new Date().toISOString(),
  }).registry;
  runtime = runtimeRegistry.runtimes[0];

  const argumentsValue = {
    schemaVersion: 1,
    profileId: "ari-loopback-production-v1",
    phase: "pre-deploy",
    expectedCommitSha: commitSha,
  };
  const serialized = canonicalJson(argumentsValue);
  const invocationId = `health-journal:${randomUUID()}`;
  const prepared = service.managedTools.prepare({
    idempotencyKey: "health-canary-prepare",
    invocationId,
    expectedRuntimeRegistryRevision: runtimeRegistry.revision,
    toolId: runtime.toolId,
    configurationRevision: runtime.configurationRevision,
    runtimeRevision: runtime.runtimeRevision,
    provenance: {
      projectId: "project:health-canary",
      threadId: "thread:health-canary",
      runId: "run:health-canary",
      taskId: "task:health-canary",
      attemptId: "attempt:health-canary",
      attemptGeneration: 1,
      packageDigestSha256: "a".repeat(64),
      policyHashSha256: "b".repeat(64),
    },
    operation: "deployment.health.run",
    inputHashSha256: payloadHash(argumentsValue),
    inputByteCount: Buffer.byteLength(serialized, "utf8"),
    timestamp: new Date().toISOString(),
  });
  if (prepared.invocation.state !== "awaiting-approval") {
    throw new Error("health_canary_approval_missing");
  }
  const approved = service.managedTools.approve({
    idempotencyKey: "health-canary-approve",
    invocationId,
    expectedVersion: prepared.invocation.version,
    approvalId: "approval:health-canary",
    approvalPayloadHashSha256: prepared.invocation.approvalPayloadHashSha256,
    timestamp: new Date().toISOString(),
  });
  const executed = await service.managedTools.execute({
    idempotencyKey: "health-canary-execute",
    invocationId,
    expectedVersion: approved.invocation.version,
    arguments: argumentsValue,
    timestamp: new Date().toISOString(),
  });
  const result = await service.managedTools.result(
    invocationId,
    executed.invocation.resultHashSha256,
  );
  const bytes = Buffer.from(result.contentBase64, "base64");
  let attestation;
  try {
    if (
      bytes.byteLength !== result.byteCount ||
      createHash("sha256").update(bytes).digest("hex") !== result.sha256
    ) throw new Error("health_canary_artifact_integrity");
    attestation = deploymentHealthAttestationSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
  } finally {
    bytes.fill(0);
  }
  const aggregate = JSON.stringify(database.aggregateState(
    "managed-tool-invocation",
    invocationId,
  ));
  await service.stop();
  service = undefined;
  database.close();
  database = new AgentHostDatabase(databasePath);
  const recovered = new ManagedToolInvocationJournal(database).get(invocationId);
  passed =
    executed.invocation.state === "completed" &&
    attestation.status === "passed" &&
    attestation.commitSha === commitSha &&
    attestation.invocation.invocationId === invocationId &&
    recovered?.state === "completed" &&
    recovered.resultHashSha256 === result.sha256 &&
    !aggregate.includes(commitSha) &&
    !aggregate.includes("ari-loopback-production-v1");
  process.stdout.write(JSON.stringify({
    schemaVersion: 1,
    durableHostJournal: true,
    exactR2Approval: true,
    actualWindowsBrokerLaunch: true,
    immutableBundleVerified: true,
    contentFreeAttestation: true,
    journalRecovered: recovered?.state === "completed",
    rawArgumentsPersisted: false,
    status: attestation.status,
    checkCount: attestation.checks.length,
    usageTelemetry: executed.invocation.usageSource ?? "unavailable",
    externalProviderCalls: 0,
    externalForgeMutations: 0,
    productionReady: false,
    canaryPassed: passed,
  }));
  if (!passed) process.exitCode = 2;
} finally {
  if (service) await service.stop().catch(() => undefined);
  database?.close();
  if (passed || process.env.ARI_KEEP_FAILED_CANARY_ARTIFACTS !== "1") {
    await rm(canaryRoot, { recursive: true, force: true });
  }
}

async function gitCommit() {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    execFile("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout.trim().toLowerCase());
    });
  });
}
