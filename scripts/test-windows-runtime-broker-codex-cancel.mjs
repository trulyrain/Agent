import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sha256 } from "../.ari-build/agent-host/canonical.js";
import { runWindowsBrokerRuntime } from "../.ari-build/agent-host/runtime/windows-broker-runtime-channel.js";
import { WindowsBrokerRuntimeTransfer } from "../.ari-build/agent-host/runtime/windows-broker-runtime-transfer.js";
import { createInstalledWindowsSyntheticControllerClient } from "../.ari-build/agent-host/runtime/windows-runtime-broker-synthetic.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspace = path.join(
  root,
  ".ari-build",
  "windows-runtime-broker",
  "codex-cancel-workspace",
);
const promptText =
  "Reply with exactly ARI_CODEX_CANCEL_CANARY_UNEXPECTED.";
const prompt = Buffer.from(promptText, "utf8");
const sessionId = `broker-cancel-${Date.now()}`;
const generation = 1;
const abort = new AbortController();
const launch = {
  sessionId,
  generation,
  runtimeKind: "codex-cli",
  runtimeProfileId: "runtime-codex-cancel",
  runtimeProfileRevision: 1,
  modelProfileId: "model-terra-cancel",
  modelProfileRevision: 1,
  workspaceBindingId: "workspace-cancel",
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

let identity;
let resumed = false;
let stdoutBytes = 0;
let stderrBytes = 0;
await rm(workspace, { recursive: true, force: true });
await mkdir(workspace, { recursive: true });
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
  const result = await runWindowsBrokerRuntime({
    transfer,
    signal: abort.signal,
    timeoutMs: 60_000,
    onStarted: (prepared) => {
      identity = {
        schemaVersion: 1,
        rootProcessId: prepared.processId,
        rootCreationFileTime: prepared.processCreationFileTime,
      };
      return transfer.binding.launchBindingHash;
    },
    onResumed: () => {
      resumed = true;
      abort.abort();
    },
    onStdout: (chunk) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > 4 * 1024 * 1024) {
        throw new Error("cancel_canary_stdout_too_large");
      }
    },
    onStderr: (chunk) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > 4 * 1024 * 1024) {
        throw new Error("cancel_canary_stderr_too_large");
      }
    },
  });

  assert.ok(identity, "The Broker did not expose an exact root identity.");
  assert.equal(resumed, true, "The suspended Runtime was not resumed.");
  assert.equal(result.terminatedByBroker, true);
  assert.equal(result.exitCode, 0x41524932);
  const audit = createInstalledWindowsSyntheticControllerClient();
  const exactOrphans = (await exactIdentityRemainsAlive(
    audit,
    identity,
  ))
    ? 1
    : 0;
  assert.equal(exactOrphans, 0, "Cancellation left an exact root orphan.");

  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      actualCodexProcess: true,
      durableResumeObserved: resumed,
      brokerCancellationConfirmed: result.terminatedByBroker,
      exitCode: result.exitCode,
      exactRootOrphans: exactOrphans,
      stdoutByteCount: stdoutBytes,
      stderrByteCount: stderrBytes,
      providerUsageTelemetry: "unavailable",
      runtimeLaunchEnabled: false,
      productionReady: false,
      canaryPassed: true,
    })}\n`,
  );
} finally {
  abort.abort();
  prompt.fill(0);
  await rm(workspace, { recursive: true, force: true });
}

async function exactIdentityRemainsAlive(client, receipt) {
  const deadline = Date.now() + 5_000;
  do {
    if (!client.isExactRootProcessAlive(receipt)) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  return true;
}
