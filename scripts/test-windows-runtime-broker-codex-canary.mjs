import { createHash, randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sha256 } from "../.ari-build/agent-host/canonical.js";
import { runWindowsBrokerRuntime } from "../.ari-build/agent-host/runtime/windows-broker-runtime-channel.js";
import { WindowsBrokerRuntimeTransfer } from "../.ari-build/agent-host/runtime/windows-broker-runtime-transfer.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspace = path.join(
  root,
  ".ari-build",
  "windows-runtime-broker",
  "codex-canary-workspace",
);
const promptText =
  "Reply with exactly ARI_HOST_OWNED_CODEX_CANARY_OK. Do not use tools.";
const prompt = Buffer.from(promptText, "utf8");
const sessionId = `broker-canary-${Date.now()}`;
const generation = 1;
const launch = {
  sessionId,
  generation,
  runtimeKind: "codex-cli",
  runtimeProfileId: "runtime-codex-canary",
  runtimeProfileRevision: 1,
  modelProfileId: "model-terra-canary",
  modelProfileRevision: 1,
  workspaceBindingId: "workspace-canary",
  permissionPolicyId: "permission-read-only",
  permissionPolicyHash: sha256("read-only"),
  effectiveSandbox: "read-only",
  requestedModel: "gpt-5.6-terra",
  resolvedModel: "gpt-5.6-terra",
  requestedReasoning: "low",
  resolvedReasoning: "low",
  promptHash: createHash("sha256").update(prompt).digest("hex"),
  promptByteCount: prompt.byteLength,
};

let stdout = Buffer.alloc(0);
let stderrBytes = 0;
let started;
let resumed = false;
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
      canonicalWorkspaceByteCount: Buffer.byteLength(workspace, "utf8"),
    },
    promptBytes: prompt,
    bundleId: "codex-0.144.4-win32-x64",
    bundleManifestHash:
      "69705b93481ba500f73bda91c504d718008c30044ce23bf5f08fc982999114e3",
    launchNonceHash: randomBytes(32).toString("hex"),
  });
  const result = await runWindowsBrokerRuntime({
    transfer,
    signal: new AbortController().signal,
    timeoutMs: 180_000,
    onStarted: (identity) => {
      started = {
        processId: identity.processId,
        processCreationFileTime: identity.processCreationFileTime,
        controllerId: identity.controllerId,
      };
      return transfer.binding.launchBindingHash;
    },
    onResumed: () => {
      resumed = true;
    },
    onStdout: (chunk) => {
      if (stdout.byteLength + chunk.byteLength > 4 * 1024 * 1024) {
        throw new Error("canary_stdout_too_large");
      }
      stdout = Buffer.concat([stdout, Buffer.from(chunk)]);
    },
    onStderr: (chunk) => {
      stderrBytes += chunk.byteLength;
    },
  });
  const jsonl = stdout.toString("utf8");
  const completed = jsonl.includes('"type":"turn.completed"');
  const expected = jsonl.includes("ARI_HOST_OWNED_CODEX_CANARY_OK");
  const usageLine = jsonl
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    })
    .find((event) => event?.type === "turn.completed");
  const usage = usageLine?.usage;
  const passed =
    Boolean(started) &&
    resumed &&
    result.exitCode === 0 &&
    !result.terminatedByBroker &&
    completed &&
    expected;
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      hostOwnedBrokerTransport: true,
      suspendedIdentityObserved: Boolean(started),
      durableResumeFrameObserved: resumed,
      jsonlTerminalObserved: completed,
      expectedMessageObserved: expected,
      exitCode: result.exitCode,
      stderrByteCount: stderrBytes,
      inputTokens:
        typeof usage?.input_tokens === "number"
          ? usage.input_tokens
          : null,
      cachedInputTokens:
        typeof usage?.cached_input_tokens === "number"
          ? usage.cached_input_tokens
          : null,
      outputTokens:
        typeof usage?.output_tokens === "number"
          ? usage.output_tokens
          : null,
      runtimeLaunchEnabled: false,
      productionReady: false,
      realProviderCalls:
        typeof usage?.input_tokens === "number" &&
        usage.input_tokens > 0
          ? 1
          : 0,
      canaryPassed: passed,
    })}\n`,
  );
  if (!passed) process.exitCode = 2;
} finally {
  prompt.fill(0);
  stdout.fill(0);
  await rm(workspace, { recursive: true, force: true });
}
