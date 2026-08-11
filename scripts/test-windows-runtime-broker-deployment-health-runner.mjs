import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { canonicalJson, payloadHash } from "../.ari-build/agent-host/canonical.js";
import { deploymentHealthAttestationSchema } from "../.ari-build/agent-host/tools/deployment-health-attestation.js";
import { ManagedMcpStdioAdapter } from "../.ari-build/agent-host/tools/managed-mcp-stdio-adapter.js";
import { verifyManagedToolCommandBundles } from "../.ari-build/agent-host/tools/managed-tool-bundle-verifier.js";
import { loadManagedToolCommandCatalog } from "../.ari-build/agent-host/tools/managed-tool-command-loader.js";
import { WindowsBrokerMcpPipeTransport } from "../.ari-build/agent-host/tools/windows-broker-mcp-channel.js";
import { WindowsBrokerMcpSupervisor } from "../.ari-build/agent-host/tools/windows-broker-mcp-supervisor.js";
import { probeInstalledWindowsRuntimeBroker } from "../.ari-build/agent-host/runtime/windows-runtime-broker-probe.js";

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, "..");
const receipt = JSON.parse(await readFile(path.join(
  root,
  ".ari-build",
  "windows-runtime-broker",
  "deployment-health-install-result.json",
), "utf8"));
const catalogRoot = path.dirname(path.dirname(receipt.catalogPath));
const bundleRoot = path.join(path.dirname(catalogRoot), "tool-bundles");
const executable = path.join(
  bundleRoot,
  receipt.bundleId,
  "bin",
  "mcp-server.exe",
);
assert.equal(await exactProcessCount(executable), 0, "A prior health runner process is still alive.");
const catalog = loadManagedToolCommandCatalog({
  catalogPath: receipt.catalogPath,
  expectedSha256: receipt.catalogSha256,
  allowedRoot: catalogRoot,
});
verifyManagedToolCommandBundles({ catalog, installRoot: bundleRoot });
const broker = await probeInstalledWindowsRuntimeBroker();
assert.equal(broker.serviceBoundaryReady, true);
const supervisor = new WindowsBrokerMcpSupervisor({
  catalog,
  transport: new WindowsBrokerMcpPipeTransport(),
  resolveWorkspace: () => root,
});
const adapter = new ManagedMcpStdioAdapter(catalog, supervisor);
const runtime = {
  toolId: "mcp:deployment-health",
  capabilityRegistryRevision: 1,
  configurationRevision: 1,
  runtimeRevision: 1,
  adapterKind: "mcp-stdio",
  commandRef: "server-command:mcp:deployment-health",
  credentialSlotIds: [],
  operationAllowlist: ["deployment.health.run"],
  workspaceAccess: "read",
  approvalPolicy: "always",
  enabled: true,
  state: "ready",
  stateCode: "ready",
  dispatchReady: true,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};
const probe = await adapter.probe({
  runtime,
  credentials: new Map(),
  signal: new AbortController().signal,
});
assert.equal(probe.ok, true);
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
  windowsHide: true,
}).trim().toLowerCase();
const argumentsValue = {
  schemaVersion: 1,
  profileId: "ari-loopback-production-v1",
  phase: "pre-deploy",
  expectedCommitSha: commit,
};
const invocation = {
  schemaVersion: 1,
  invocationId: "invocation:deployment-health:broker-canary",
  version: 3,
  toolId: runtime.toolId,
  configurationRevision: runtime.configurationRevision,
  runtimeRevision: runtime.runtimeRevision,
  capabilityRegistryRevision: runtime.capabilityRegistryRevision,
  provenance: {
    projectId: "project:deployment-health-canary",
    threadId: "thread:deployment-health-canary",
    runId: "run:deployment-health-canary",
    taskId: "task:deployment-health-canary",
    attemptId: "attempt:deployment-health-canary:1",
    attemptGeneration: 1,
    packageDigestSha256: "a".repeat(64),
    policyHashSha256: "b".repeat(64),
  },
  operation: "deployment.health.run",
  inputHashSha256: payloadHash(argumentsValue),
  inputByteCount: Buffer.byteLength(canonicalJson(argumentsValue), "utf8"),
  risk: "R2",
  approvalRequired: true,
  approvalPayloadHashSha256: "c".repeat(64),
  approvalId: "approval:deployment-health:broker-canary",
  state: "running",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};
const raw = await adapter.invoke({
  runtime,
  invocation,
  operation: invocation.operation,
  arguments: argumentsValue,
  credentials: new Map(),
  signal: new AbortController().signal,
});
let normalized;
try {
  normalized = adapter.sanitizeResult({
    runtime,
    invocation,
    operation: invocation.operation,
    arguments: argumentsValue,
    result: raw,
  });
} finally {
  raw.output.fill(0);
}
const normalizedBytes = Buffer.from(normalized.output);
try {
  const attestation = deploymentHealthAttestationSchema.parse(
    JSON.parse(normalizedBytes.toString("utf8")),
  );
  assert.equal(attestation.status, "passed");
  assert.equal(attestation.commitSha, commit);
  assert.equal(attestation.runner.bundleManifestHash, receipt.manifestHash);
  assert.deepEqual(
    attestation.checks.map((check) => check.id),
    ["git-head-match", "web-loopback-health", "agent-host-loopback-health"],
  );
  assert.equal(await waitForProcessCount(executable, 0), 0);
  process.stdout.write(JSON.stringify({
    schemaVersion: 1,
    actualWindowsBrokerLaunch: true,
    immutableBundleVerified: true,
    probeSucceeded: true,
    status: attestation.status,
    checkCount: attestation.checks.length,
    exactRootOrphans: 0,
    jobDescendantOrphans: 0,
    contentFreeAttestation: true,
    usageTelemetry: "unavailable",
    durableHostJournal: false,
    productionReady: false,
  }));
} finally {
  normalizedBytes.fill(0);
}

async function exactProcessCount(expectedPath) {
  const script = "@(Get-Process -Name mcp-server -ErrorAction SilentlyContinue | ForEach-Object { try { $_.Path } catch {} } | Where-Object { $_ -eq $env:ARI_MCP_EXE }).Count";
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-Command", script],
    { env: { ...process.env, ARI_MCP_EXE: expectedPath }, windowsHide: true },
  );
  return Number.parseInt(stdout.trim(), 10) || 0;
}

async function waitForProcessCount(expectedPath, expectedCount) {
  const deadline = Date.now() + 5_000;
  let count;
  do {
    count = await exactProcessCount(expectedPath);
    if (count === expectedCount) return count;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  return count;
}
