import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fork } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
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
  "codex-host-crash-workspace",
);

if (process.argv.includes("--child")) {
  await runChild();
} else {
  await runParent();
}

async function runParent() {
  await rm(workspace, { recursive: true, force: true });
  await mkdir(workspace, { recursive: true });
  const child = fork(fileURLToPath(import.meta.url), ["--child"], {
    silent: true,
  });
  child.stdout?.resume();
  child.stderr?.resume();
  try {
    const identity = await childIdentity(child);
    assert.equal(
      createInstalledWindowsSyntheticControllerClient()
        .isExactRootProcessAlive(identity),
      true,
      "The exact Codex root was not alive before Host crash.",
    );
    assert.equal(child.kill("SIGKILL"), true);
    await childExit(child);

    const audit = createInstalledWindowsSyntheticControllerClient();
    const exactRootOrphans = (await exactIdentityRemainsAlive(
      audit,
      identity,
    ))
      ? 1
      : 0;
    assert.equal(
      exactRootOrphans,
      0,
      "Host crash left an exact Codex root orphan.",
    );
    const probe = await probeInstalledWindowsRuntimeBroker();
    assert.equal(probe.serviceBoundaryReady, true);

    process.stdout.write(
      `${JSON.stringify({
        schemaVersion: 1,
        actualCodexProcess: true,
        hostProcessForcedExit: true,
        brokerDetectedChannelLoss: true,
        exactRootOrphans,
        serviceBoundaryReadyAfterCrash: probe.serviceBoundaryReady,
        providerUsageTelemetry: "unavailable",
        runtimeLaunchEnabled: false,
        productionReady: false,
        canaryPassed: true,
      })}\n`,
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await rm(workspace, { recursive: true, force: true });
  }
}

async function runChild() {
  const prompt = Buffer.from(
    "Reply with exactly ARI_HOST_CRASH_CANARY_UNEXPECTED.",
    "utf8",
  );
  const sessionId = `broker-host-crash-${Date.now()}`;
  const generation = 1;
  const launch = {
    sessionId,
    generation,
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime-codex-host-crash",
    runtimeProfileRevision: 1,
    modelProfileId: "model-terra-host-crash",
    modelProfileRevision: 1,
    workspaceBindingId: "workspace-host-crash",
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
      onStarted: (prepared) =>
        transfer.binding.launchBindingHash,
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
          new Error("Actual Codex Host child did not report identity."),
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
          "Actual Codex Host child exited before reporting identity.",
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
      () => reject(new Error("Actual Codex Host child did not exit.")),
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
