import { createHash, randomBytes } from "node:crypto";
import { mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startWindowsBrokerTerminal } from "../.ari-build/agent-host/terminal/windows-broker-terminal-channel.js";
import { WindowsBrokerTerminalLaunchTransfer } from "../.ari-build/agent-host/terminal/windows-broker-terminal-transfer.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspace = path.join(
  root,
  ".ari-build",
  "windows-runtime-broker",
  "terminal-canary-workspace",
);
const marker = "ARI_TERMINAL_CANARY_OK";
const sessionId = `terminal-canary-${Date.now()}`;
const launch = {
  terminalSessionId: sessionId,
  generation: 1,
  projectId: "terminal-canary-project",
  workspaceBindingId: "terminal-canary-workspace",
  workspaceBindingRevision: 1,
  shellProfileId: "powershell-default",
  relativeCwd: ".",
  dimensions: { columns: 120, rows: 36 },
};

let output = Buffer.alloc(0);
let started = false;
let resumed = false;
let markerResolve;
let markerReject;
const markerObserved = new Promise((resolve, reject) => {
  markerResolve = resolve;
  markerReject = reject;
});
const markerTimeout = setTimeout(
  () => markerReject(new Error("terminal_marker_timeout")),
  15_000,
);
markerTimeout.unref?.();

await rm(workspace, { recursive: true, force: true });
await mkdir(workspace, { recursive: true });
try {
  const canonicalWorkspace = await realpath(workspace);
  const transfer = WindowsBrokerTerminalLaunchTransfer.create({
    launch,
    workspace: {
      terminalSessionId: launch.terminalSessionId,
      generation: launch.generation,
      workspaceBindingId: launch.workspaceBindingId,
      workspaceBindingRevision: launch.workspaceBindingRevision,
      canonicalWorkspace,
      canonicalWorkspaceHash: createHash("sha256")
        .update(canonicalWorkspace, "utf8")
        .digest("hex"),
      canonicalWorkspaceByteCount: Buffer.byteLength(
        canonicalWorkspace,
        "utf8",
      ),
    },
    launchNonceHash: randomBytes(32).toString("hex"),
  });
  const handle = await startWindowsBrokerTerminal({
    transfer,
    startTimeoutMs: 30_000,
    onStarted: () => {
      started = true;
      return createHash("sha256")
        .update(`terminal-canary:${sessionId}`)
        .digest("hex");
    },
    onResumed: () => {
      resumed = true;
    },
    onOutput: (chunk) => {
      if (output.byteLength + chunk.byteLength > 1024 * 1024) {
        throw new Error("terminal_canary_output_too_large");
      }
      output = Buffer.concat([output, Buffer.from(chunk)]);
      if (output.includes(Buffer.from(marker, "utf8"))) {
        markerResolve();
      }
    },
  });
  await handle.resize({ columns: 132, rows: 40 });
  const input = await handle.input(
    `Write-Output '${marker}'\r`,
  );
  await markerObserved;
  clearTimeout(markerTimeout);
  await handle.terminate();
  const result = await handle.completion;
  const passed =
    started &&
    resumed &&
    input.acceptedBytes > 0 &&
    /^[a-f0-9]{64}$/u.test(input.inputSha256) &&
    result.terminatedByBroker &&
    result.treeEmpty &&
    output.includes(Buffer.from(marker, "utf8"));
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      authenticatedBrokerTerminal: true,
      suspendedIdentityObserved: started,
      durableResumeFrameObserved: resumed,
      inputVerified: input.acceptedBytes > 0,
      resizeRequested: true,
      markerObserved: output.includes(Buffer.from(marker, "utf8")),
      treeEmptyVerified: result.treeEmpty,
      terminatedByBroker: result.terminatedByBroker,
      outputByteCount: output.byteLength,
      runtimeLaunchEnabled: false,
      productionReady: false,
      realProviderCalls: 0,
      canaryPassed: passed,
    })}\n`,
  );
  if (!passed) process.exitCode = 2;
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      authenticatedBrokerTerminal: false,
      runtimeLaunchEnabled: false,
      productionReady: false,
      realProviderCalls: 0,
      failureCode:
        error &&
        typeof error === "object" &&
        typeof error.code === "string"
          ? error.code
          : "terminal_canary_failed",
      canaryPassed: false,
    })}\n`,
  );
  process.exitCode = 2;
} finally {
  clearTimeout(markerTimeout);
  output.fill(0);
  await rm(workspace, { recursive: true, force: true });
}
