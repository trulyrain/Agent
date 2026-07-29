import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync, fork } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sha256 } from "../.ari-build/agent-host/canonical.js";
import { runWindowsBrokerRuntime } from "../.ari-build/agent-host/runtime/windows-broker-runtime-channel.js";
import { WindowsBrokerRuntimeTransfer } from "../.ari-build/agent-host/runtime/windows-broker-runtime-transfer.js";
import { probeInstalledWindowsRuntimeBroker } from "../.ari-build/agent-host/runtime/windows-runtime-broker-probe.js";
import { createInstalledWindowsSyntheticControllerClient } from "../.ari-build/agent-host/runtime/windows-runtime-broker-synthetic.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspace = path.join(
  root,
  ".ari-build",
  "windows-runtime-broker",
  "codex-broker-crash-workspace",
);
const resultPath = path.join(
  root,
  ".ari-build",
  "windows-runtime-broker",
  "codex-broker-crash-result.json",
);

if (process.argv.includes("--child")) {
  await runChild();
} else {
  await runParent();
}

async function runParent() {
  await rm(resultPath, { force: true });
  await rm(workspace, { recursive: true, force: true });
  await mkdir(workspace, { recursive: true });
  const probe = await probeInstalledWindowsRuntimeBroker();
  const brokerIdentity = {
    schemaVersion: 1,
    rootProcessId: probe.brokerProcessId,
    rootCreationFileTime: probe.brokerCreationFileTime,
  };
  const child = fork(fileURLToPath(import.meta.url), ["--child"], {
    silent: true,
  });
  child.stdout?.resume();
  child.stderr?.resume();
  try {
    const runtimeIdentity = await childIdentity(child);
    const audit = createInstalledWindowsSyntheticControllerClient();
    assert.equal(audit.isExactRootProcessAlive(runtimeIdentity), true);
    assert.equal(audit.isExactRootProcessAlive(brokerIdentity), true);

    execFileSync(
      "taskkill.exe",
      ["/PID", String(probe.brokerProcessId), "/F"],
      { windowsHide: true, stdio: "pipe" },
    );
    waitForServiceState("Stopped");
    await childExit(child);

    const exactRootOrphans = (await exactIdentityRemainsAlive(
      audit,
      runtimeIdentity,
    ))
      ? 1
      : 0;
    const exactBrokerOrphans = (await exactIdentityRemainsAlive(
      audit,
      brokerIdentity,
    ))
      ? 1
      : 0;
    assert.equal(
      exactRootOrphans,
      0,
      "Broker crash left an exact Codex root orphan.",
    );
    assert.equal(
      exactBrokerOrphans,
      0,
      "Broker crash left the exact Broker process alive.",
    );

    startService();
    waitForServiceState("Running");
    const restarted = await probeInstalledWindowsRuntimeBroker();
    assert.equal(restarted.serviceBoundaryReady, true);

    const result = {
      schemaVersion: 1,
      actualCodexProcess: true,
      brokerProcessForcedExit: true,
      killOnJobCloseVerified: true,
      exactRootOrphans,
      exactBrokerOrphans,
      serviceBoundaryReadyAfterRestart:
        restarted.serviceBoundaryReady,
      providerUsageTelemetry: "unavailable",
      runtimeLaunchEnabled: false,
      productionReady: false,
      canaryPassed: true,
    };
    const serialized = `${JSON.stringify(result)}\n`;
    await writeFile(resultPath, serialized, {
      encoding: "utf8",
      flag: "wx",
    });
    process.stdout.write(serialized);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    ensureServiceRunning();
    await rm(workspace, { recursive: true, force: true });
  }
}

async function runChild() {
  const prompt = Buffer.from(
    "Reply with exactly ARI_BROKER_CRASH_CANARY_UNEXPECTED.",
    "utf8",
  );
  const sessionId = `broker-forced-crash-${Date.now()}`;
  const generation = 1;
  const launch = {
    sessionId,
    generation,
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime-codex-broker-crash",
    runtimeProfileRevision: 1,
    modelProfileId: "model-terra-broker-crash",
    modelProfileRevision: 1,
    workspaceBindingId: "workspace-broker-crash",
    permissionPolicyId: "permission-read-only",
    permissionPolicyHash: sha256("read-only"),
    effectiveSandbox: "read-only",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "low",
    resolvedReasoning: "low",
    promptHash: sha256(prompt),
    promptByteCount: prompt.byteLength,
  };
  try {
    const transfer = WindowsBrokerRuntimeTransfer.create({
      launch,
      workspace: {
        sessionId,
        generation,
        canonicalWorkspace: workspace,
        canonicalWorkspaceHash: sha256(workspace),
        canonicalWorkspaceByteCount: Buffer.byteLength(
          workspace,
          "utf8",
        ),
      },
      promptBytes: prompt,
      bundleId: "codex-0.144.4-win32-x64",
      bundleManifestHash:
        "69705b93481ba500f73bda91c504d718008c30044ce23bf5f08fc982999114e3",
      launchNonceHash: randomBytes(32).toString("hex"),
    });
    await runWindowsBrokerRuntime({
      transfer,
      signal: new AbortController().signal,
      timeoutMs: 60_000,
      onStarted: () => transfer.binding.launchBindingHash,
      onResumed: (identity) => {
        process.send?.({
          schemaVersion: 1,
          rootProcessId: identity.processId,
          rootCreationFileTime:
            identity.processCreationFileTime,
        });
      },
      onStdout: () => undefined,
      onStderr: () => undefined,
    });
  } finally {
    prompt.fill(0);
  }
}

function childIdentity(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            "Actual Codex Broker-crash child did not report identity.",
          ),
        ),
      15_000,
    );
    timer.unref?.();
    child.once("message", (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(
        new Error(
          "Actual Codex child exited before reporting identity.",
        ),
      );
    });
  });
}

function childExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            "Actual Codex child did not exit after Broker crash.",
          ),
        ),
      10_000,
    );
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function exactIdentityRemainsAlive(client, receipt) {
  const deadline = Date.now() + 5_000;
  do {
    if (!client.isExactRootProcessAlive(receipt)) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  return true;
}

function waitForServiceState(state) {
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `(Get-Service -Name 'AriRuntimeBroker').WaitForStatus('${state}', [TimeSpan]::FromSeconds(15))`,
    ],
    { windowsHide: true, stdio: "pipe" },
  );
}

function startService() {
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "Start-Service -Name 'AriRuntimeBroker'",
    ],
    { windowsHide: true, stdio: "pipe" },
  );
}

function ensureServiceRunning() {
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "$service = Get-Service -Name 'AriRuntimeBroker'; if ($service.Status -ne 'Running') { Start-Service -Name 'AriRuntimeBroker'; $service.WaitForStatus('Running', [TimeSpan]::FromSeconds(15)) }",
    ],
    { windowsHide: true, stdio: "pipe" },
  );
}
