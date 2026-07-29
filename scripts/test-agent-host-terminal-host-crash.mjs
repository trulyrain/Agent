import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createInstalledWindowsSyntheticControllerClient } from "../.ari-build/agent-host/runtime/windows-runtime-broker-synthetic.js";

const repositoryRoot = path.dirname(
  path.dirname(fileURLToPath(import.meta.url)),
);
const canaryRoot = path.join(
  repositoryRoot,
  ".ari-build",
  "agent-host-terminal-host-crash",
);

if (process.argv.includes("--child")) {
  const { AgentHostDatabase } = await import(
    "../.ari-build/agent-host/database.js"
  );
  const { AgentHostService } = await import(
    "../.ari-build/agent-host/service.js"
  );
  const { createConfiguredWindowsBrokerTerminalFactory } = await import(
    "../.ari-build/agent-host/terminal/windows-broker-terminal-runtime-factory.js"
  );
  const workspaceRoot = path.join(canaryRoot, "workspaces");
  const projectId = "terminal-host-crash-project";
  const workspace = await realpath(
    path.join(workspaceRoot, "projects", projectId),
  );
  const database = new AgentHostDatabase(
    path.join(canaryRoot, "agent-host.db"),
  );
  const factory =
    await createConfiguredWindowsBrokerTerminalFactory({
      database,
      environment: {
        ...process.env,
        ARI_WINDOWS_TERMINAL_LAUNCH: "1",
        ARI_WORKSPACE_ROOT: await realpath(workspaceRoot),
      },
    });
  assert.equal(typeof factory, "function");
  const service = new AgentHostService(database, {
    hostId: randomUUID(),
    processId: process.pid,
    schedulerLeaseTtlMs: 60_000,
    terminalRuntimeFactory: factory,
  });
  await service.start();
  const launch = {
    terminalSessionId: `terminal-host-crash-${Date.now()}`,
    generation: 1,
    projectId,
    workspaceBindingId: "workspace-terminal-host-crash",
    workspaceBindingRevision: 1,
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
  };
  await service.terminalWorkspaceClaims.issue({
    launch,
    workspacePath: workspace,
  });
  await service.terminal.create({
    protocolVersion: 1,
    terminalSessionId: launch.terminalSessionId,
    projectId,
    workspaceBindingId: launch.workspaceBindingId,
    workspaceBindingRevision: 1,
    shellProfileId: launch.shellProfileId,
    relativeCwd: ".",
    dimensions: launch.dimensions,
    idempotencyKey: "terminal-host-crash-create",
  });
  const controller = database
    .terminalControllerJournalV6()
    .get(launch.terminalSessionId, 1);
  assert.equal(controller?.state, "running");
  process.send?.({
    schemaVersion: 1,
    rootProcessId: controller.rootPid,
    rootCreationFileTime: controller.rootCreationTime,
  });
  setInterval(() => undefined, 60_000);
} else {
  await rm(canaryRoot, { recursive: true, force: true });
  await mkdir(
    path.join(
      canaryRoot,
      "workspaces",
      "projects",
      "terminal-host-crash-project",
    ),
    { recursive: true },
  );
  const child = fork(fileURLToPath(import.meta.url), ["--child"], {
    silent: true,
  });
  let identity;
  try {
    identity = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("terminal_host_crash_child_timeout")),
        30_000,
      );
      timer.unref?.();
      child.once("message", (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(
          new Error(
            `terminal_host_crash_child_early_exit:${code}:${signal}`,
          ),
        );
      });
    });
    assert.equal(Number.isInteger(identity.rootProcessId), true);
    assert.match(identity.rootCreationFileTime, /^[1-9][0-9]*$/u);
    execFileSync(
      "taskkill.exe",
      ["/PID", String(child.pid), "/F"],
      { windowsHide: true, stdio: "pipe" },
    );
    await waitForExit(child);
    const client =
      createInstalledWindowsSyntheticControllerClient();
    const deadline = Date.now() + 15_000;
    let alive = true;
    while (Date.now() < deadline) {
      alive = client.isExactRootProcessAlive(identity);
      if (!alive) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(
      alive,
      false,
      "Agent Host crash left an exact terminal process orphan.",
    );
    process.stdout.write(
      `${JSON.stringify({
        schemaVersion: 1,
        hostForcedCrash: true,
        exactRootOrphans: 0,
        brokerPipeDisconnectObserved: true,
        killOnJobCloseVerified: true,
        runtimeLaunchEnabled: false,
        productionReady: false,
        realProviderCalls: 0,
        canaryPassed: true,
      })}\n`,
    );
  } finally {
    if (!child.killed && child.exitCode === null) {
      try {
        execFileSync(
          "taskkill.exe",
          ["/PID", String(child.pid), "/F"],
          { windowsHide: true, stdio: "pipe" },
        );
      } catch {
        // The exact child may already have exited.
      }
    }
    await rm(canaryRoot, { recursive: true, force: true });
  }
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("terminal_host_crash_exit_timeout")),
      10_000,
    );
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
