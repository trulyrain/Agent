import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { canonicalJson, payloadHash } from "../.ari-build/agent-host/canonical.js";
import { ManagedMcpStdioAdapter } from "../.ari-build/agent-host/tools/managed-mcp-stdio-adapter.js";
import { verifyManagedToolCommandBundles } from "../.ari-build/agent-host/tools/managed-tool-bundle-verifier.js";
import { loadManagedToolCommandCatalog } from "../.ari-build/agent-host/tools/managed-tool-command-loader.js";
import { WindowsBrokerMcpPipeTransport } from "../.ari-build/agent-host/tools/windows-broker-mcp-channel.js";
import { WindowsBrokerMcpSupervisor } from "../.ari-build/agent-host/tools/windows-broker-mcp-supervisor.js";
import { createInstalledWindowsSyntheticControllerClient } from "../.ari-build/agent-host/runtime/windows-runtime-broker-synthetic.js";
import { probeInstalledWindowsRuntimeBroker } from "../.ari-build/agent-host/runtime/windows-runtime-broker-probe.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const receiptPath = path.join(root, ".ari-build", "windows-runtime-broker", "mcp-stdio-install-result.json");
const secret = Buffer.from(`ARI_MCP_SECRET_CANARY_${Date.now()}`, "utf8");
const execFileAsync = promisify(execFile);

if (process.argv.includes("--host-child")) await runHostChild();
else await runParent();

async function runParent() {
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  const executable = path.join(path.dirname(path.dirname(path.dirname(receipt.catalogPath))), "tool-bundles", receipt.bundleId, "bin", "mcp-server.exe");
  assert.equal(await canaryProcessCount(executable), 0, "A prior MCP canary process is still alive.");
  const context = await createContext(receipt);
  try {
    const probe = await context.adapter.probe({ runtime: context.runtime, credentials: new Map([["credential-slot:api-key", secret]]), signal: new AbortController().signal });
    if (!probe.ok) {
      try {
        await context.adapter.invoke(invocationInput(context.runtime, "invocation:mcp:probe-diagnostic", "canary.echo", { diagnostic: true }));
      } catch (error) {
        const stage = Number.isInteger(error?.failureStage) ? error.failureStage : "unavailable";
        const win32 = Number.isInteger(error?.win32Code) ? error.win32Code : "unavailable";
        const code = typeof error?.code === "string" && /^[a-z_]{1,80}$/u.test(error.code) ? error.code : "unavailable";
        const kind = typeof error?.name === "string" && /^[A-Za-z]{1,80}(?:Error)?$/u.test(error.name) ? error.name : "Error";
        const detail = typeof error?.message === "string" && error.message.length <= 200 ? error.message : "unavailable";
        throw new Error(`MCP probe failed safely (kind=${kind}, code=${code}, brokerStage=${stage}, win32=${win32}, detail=${detail}).`);
      }
      throw new Error("MCP probe failed after a successful diagnostic invocation.");
    }
    let invocationCount = 0;
    for (let round = 1; round <= 3; round += 1) {
      const result = await context.adapter.invoke(invocationInput(context.runtime, `invocation:mcp:positive:${round}`, "canary.echo", { round }));
      const output = result.output.toString("utf8");
      assert.match(output, /ari-mcp-canary-safe/u);
      assert.equal(output.includes(secret.toString("utf8")), false);
      result.output.fill(0);
      invocationCount += 1;
    }

    let cancelIdentity;
    const cancelAbort = new AbortController();
    const cancelContext = await createContext(receipt, (identity) => { cancelIdentity = identity; });
    const cancelPromise = cancelContext.adapter.invoke(invocationInput(cancelContext.runtime, "invocation:mcp:cancel", "canary.block", {} , cancelAbort.signal));
    await waitFor(() => Boolean(cancelIdentity), 5_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    cancelAbort.abort();
    await cancelPromise.catch(() => undefined);
    assert.ok(cancelIdentity);
    assert.equal(await exactIdentityRemainsAlive(cancelIdentity), false, "MCP cancel left its exact root alive.");
    assert.equal(await waitForProcessCount(executable, 0), 0, "MCP cancel left a Job descendant orphan.");

    const child = fork(fileURLToPath(import.meta.url), ["--host-child"], { silent: true });
    child.stdout?.resume();
    child.stderr?.resume();
    const crashIdentity = await childMessage(child);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(child.kill("SIGKILL"), true);
    await childExit(child);
    assert.equal(await exactIdentityRemainsAlive(crashIdentity), false, "MCP Host crash left its exact root alive.");
    assert.equal(await waitForProcessCount(executable, 0), 0, "MCP Host crash left a Job descendant orphan.");
    const broker = await probeInstalledWindowsRuntimeBroker();
    assert.equal(broker.serviceBoundaryReady, true);
    process.stdout.write(`${JSON.stringify({
      schemaVersion: 1,
      actualMcpStdioProcess: true,
      probeSucceeded: true,
      invocationRounds: invocationCount,
      cancelExactRootOrphans: 0,
      cancelJobDescendantOrphans: 0,
      hostCrashExactRootOrphans: 0,
      hostCrashJobDescendantOrphans: 0,
      secretCanaryLeaks: 0,
      usageTelemetry: "unavailable",
      serviceBoundaryReadyAfterCrash: broker.serviceBoundaryReady,
      productionReady: true,
      canaryPassed: true,
    })}\n`);
  } finally { secret.fill(0); }
}

async function runHostChild() {
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  let started;
  const context = await createContext(receipt, (identity) => { started = identity; });
  const promise = context.adapter.invoke(invocationInput(context.runtime, "invocation:mcp:host-crash", "canary.block", {}));
  await waitFor(() => Boolean(started), 5_000);
  await new Promise((resolve) => setTimeout(resolve, 750));
  process.send?.(started);
  await promise;
}

async function createContext(receipt, onStarted) {
  const catalogRoot = path.dirname(path.dirname(receipt.catalogPath));
  const catalog = loadManagedToolCommandCatalog({ catalogPath: receipt.catalogPath, expectedSha256: receipt.catalogSha256, allowedRoot: catalogRoot });
  const toolBundleRoot = path.join(path.dirname(catalogRoot), "tool-bundles");
  verifyManagedToolCommandBundles({ catalog, installRoot: toolBundleRoot });
  const transport = new WindowsBrokerMcpPipeTransport({ ...(onStarted ? { onStarted } : {}) });
  const supervisor = new WindowsBrokerMcpSupervisor({ catalog, transport });
  const adapter = new ManagedMcpStdioAdapter(catalog, supervisor);
  const runtime = {
    toolId: "mcp:canary",
    capabilityRegistryRevision: 1,
    configurationRevision: 1,
    runtimeRevision: 1,
    adapterKind: "mcp-stdio",
    commandRef: "server-command:mcp:canary",
    credentialSlotIds: ["credential-slot:api-key"],
    workspaceAccess: "none",
    approvalPolicy: "risk-gated",
    enabled: true,
    state: "ready",
    stateCode: "ready",
    dispatchReady: true,
    createdAt: "2026-08-02T00:00:00.000Z",
    updatedAt: "2026-08-02T00:00:00.000Z",
  };
  return { adapter, runtime };
}

function invocationInput(runtime, invocationId, operation, args, signal = new AbortController().signal) {
  const serialized = canonicalJson(args);
  return {
    runtime,
    invocation: {
      schemaVersion: 1,
      invocationId,
      version: 2,
      toolId: runtime.toolId,
      configurationRevision: runtime.configurationRevision,
      runtimeRevision: runtime.runtimeRevision,
      capabilityRegistryRevision: runtime.capabilityRegistryRevision,
      provenance: { projectId: "project:mcp:canary", threadId: "thread:mcp:canary", runId: "run:mcp:canary", taskId: "task:mcp:canary", attemptId: "attempt:mcp:canary", attemptGeneration: 1, packageDigestSha256: "a".repeat(64), policyHashSha256: "b".repeat(64) },
      operation,
      inputHashSha256: payloadHash(args),
      inputByteCount: Buffer.byteLength(serialized, "utf8"),
      risk: "R1",
      approvalRequired: false,
      state: "running",
      createdAt: "2026-08-02T00:00:00.000Z",
      updatedAt: "2026-08-02T00:00:00.000Z",
    },
    operation,
    arguments: args,
    credentials: new Map([["credential-slot:api-key", secret]]),
    signal,
  };
}

async function exactIdentityRemainsAlive(identity) {
  const audit = createInstalledWindowsSyntheticControllerClient();
  const receipt = { schemaVersion: 1, rootProcessId: identity.processId, rootCreationFileTime: identity.processCreationFileTime };
  const deadline = Date.now() + 5_000;
  do {
    if (!audit.isExactRootProcessAlive(receipt)) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  return true;
}

async function canaryProcessCount(executable) {
  const script = "@(Get-Process -Name mcp-server -ErrorAction SilentlyContinue | ForEach-Object { try { $_.Path } catch {} } | Where-Object { $_ -eq $env:ARI_MCP_EXE }).Count";
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-Command", script], { env: { ...process.env, ARI_MCP_EXE: executable } });
  return Number.parseInt(stdout.trim(), 10) || 0;
}

async function waitForProcessCount(executable, expected) {
  const deadline = Date.now() + 5_000;
  let count;
  do {
    count = await canaryProcessCount(executable);
    if (count === expected) return count;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  return count;
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("MCP canary timed out.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function childMessage(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("MCP Host child did not report identity.")), 10_000);
    child.once("message", (message) => { clearTimeout(timer); resolve(message); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error("MCP Host child exited before reporting identity.")); });
  });
}

function childExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("MCP Host child did not exit.")), 10_000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
}
