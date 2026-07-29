import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AgentHostDatabase } from "../.ari-build/agent-host/database.js";
import { AgentHostService } from "../.ari-build/agent-host/service.js";
import { createConfiguredWindowsBrokerTerminalFactory } from "../.ari-build/agent-host/terminal/windows-broker-terminal-runtime-factory.js";

const repositoryRoot = path.dirname(
  path.dirname(fileURLToPath(import.meta.url)),
);
const canaryRoot = path.join(
  repositoryRoot,
  ".ari-build",
  "agent-host-terminal-canary",
);
const workspaceRoot = path.join(canaryRoot, "workspaces");
const projects = ["terminal-project-one", "terminal-project-two"];
const workspaces = projects.map((projectId) =>
  path.join(workspaceRoot, "projects", projectId),
);
const secretCanary = `ARI_TERMINAL_SECRET_${randomBytes(24).toString("hex")}`;
const terminalIds = [
  `terminal-host-one-${Date.now()}`,
  `terminal-host-two-${Date.now()}`,
];
let database;
let service;
let passed = false;
let outputByteCount = 0;

await rm(canaryRoot, { recursive: true, force: true });
await Promise.all(
  workspaces.map((workspace) =>
    mkdir(workspace, { recursive: true }),
  ),
);

try {
  const canonicalWorkspaceRoot = await realpath(workspaceRoot);
  const canonicalWorkspaces = await Promise.all(
    workspaces.map((workspace) => realpath(workspace)),
  );
  database = new AgentHostDatabase(
    path.join(canaryRoot, "agent-host.db"),
  );
  const factory =
    await createConfiguredWindowsBrokerTerminalFactory({
      database,
      environment: {
        ...process.env,
        ARI_WINDOWS_TERMINAL_LAUNCH: "1",
        ARI_WORKSPACE_ROOT: canonicalWorkspaceRoot,
      },
      sensitiveValues: () => [secretCanary],
    });
  assert.equal(typeof factory, "function");
  service = new AgentHostService(database, {
    hostId: randomUUID(),
    processId: process.pid,
    schedulerLeaseTtlMs: 60_000,
    terminalRuntimeFactory: factory,
  });
  await service.start();
  const terminal = service.terminal;
  const claims = service.terminalWorkspaceClaims;
  assert.ok(terminal);
  assert.ok(claims);
  assert.equal(terminal.available(), true);

  const launches = terminalIds.map((terminalSessionId, index) => ({
    terminalSessionId,
    generation: 1,
    projectId: projects[index],
    workspaceBindingId: `workspace-${projects[index]}`,
    workspaceBindingRevision: 1,
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
  }));
  await Promise.all(
    launches.map((launch, index) =>
      claims.issue({
        launch,
        workspacePath: canonicalWorkspaces[index],
      }),
    ),
  );
  const created = await Promise.all(
    launches.map((launch, index) =>
      terminal.create({
        protocolVersion: 1,
        terminalSessionId: launch.terminalSessionId,
        projectId: launch.projectId,
        workspaceBindingId: launch.workspaceBindingId,
        workspaceBindingRevision:
          launch.workspaceBindingRevision,
        shellProfileId: launch.shellProfileId,
        relativeCwd: launch.relativeCwd,
        dimensions: launch.dimensions,
        agentSessionId: `agent-session-terminal-${index + 1}`,
        idempotencyKey: `terminal-host-create-${index + 1}`,
      }),
    ),
  );
  assert.equal(created.every((result) => result.created), true);
  const controllersBefore = launches.map((launch) =>
    database
      .terminalControllerJournalV6()
      .get(launch.terminalSessionId, launch.generation),
  );
  assert.equal(
    controllersBefore.every(
      (controller) => controller?.state === "running",
    ),
    true,
  );
  assert.notEqual(
    controllersBefore[0]?.rootPid,
    controllersBefore[1]?.rootPid,
  );

  const firstMarkers = ["ARI_HOST_TERMINAL_ONE", "ARI_HOST_TERMINAL_TWO"];
  await Promise.all(
    launches.map((launch, index) =>
      terminal.input({
        protocolVersion: 1,
        terminalSessionId: launch.terminalSessionId,
        generation: 1,
        inputSequence: 1,
        idempotencyKey: `terminal-host-input-${index + 1}-1`,
        data: `Write-Output '${firstMarkers[index]}'\r`,
      }),
    ),
  );
  const firstAttach = await Promise.all(
    launches.map((launch, index) =>
      waitForOutput(
        terminal,
        launch.terminalSessionId,
        firstMarkers[index],
      ),
    ),
  );
  for (const attached of firstAttach) {
    outputByteCount += attached.byteCount;
    assertContiguous(attached.sequences);
  }

  await terminal.detach({
    protocolVersion: 1,
    terminalSessionId: launches[0].terminalSessionId,
    generation: 1,
  });
  await terminal.input({
    protocolVersion: 1,
    terminalSessionId: launches[0].terminalSessionId,
    generation: 1,
    inputSequence: 2,
    idempotencyKey: "terminal-host-input-one-2",
    data: "Write-Output 'ARI_HOST_TERMINAL_WARM_ATTACH'\r",
  });
  const warmAttach = await waitForOutput(
    terminal,
    launches[0].terminalSessionId,
    "ARI_HOST_TERMINAL_WARM_ATTACH",
    firstAttach[0].cursor,
  );
  outputByteCount += warmAttach.byteCount;
  assertContiguous(warmAttach.sequences);
  const controllerAfterWarmAttach = database
    .terminalControllerJournalV6()
    .get(launches[0].terminalSessionId, 1);
  assert.equal(
    controllerAfterWarmAttach?.rootPid,
    controllersBefore[0]?.rootPid,
  );
  assert.equal(
    controllerAfterWarmAttach?.rootCreationTime,
    controllersBefore[0]?.rootCreationTime,
  );

  await terminal.input({
    protocolVersion: 1,
    terminalSessionId: launches[1].terminalSessionId,
    generation: 1,
    inputSequence: 2,
    idempotencyKey: "terminal-host-input-two-2",
    data: `Write-Output '${secretCanary}'\r`,
  });
  const redacted = await waitForOutput(
    terminal,
    launches[1].terminalSessionId,
    "[redacted]",
    firstAttach[1].cursor,
  );
  outputByteCount += redacted.byteCount;
  assert.equal(redacted.text.includes(secretCanary), false);

  await Promise.all(
    launches.map((launch, index) =>
      terminal.terminate({
        protocolVersion: 1,
        terminalSessionId: launch.terminalSessionId,
        generation: 1,
        reason: "user-request",
        idempotencyKey: `terminal-host-terminate-${index + 1}`,
      }),
    ),
  );
  const terminalStates = await Promise.all(
    launches.map((launch) =>
      waitForTerminalState(terminal, launch.terminalSessionId),
    ),
  );
  const controllersAfter = launches.map((launch) =>
    database
      .terminalControllerJournalV6()
      .get(launch.terminalSessionId, launch.generation),
  );
  await service.stop();
  database.close();
  service = undefined;
  database = new AgentHostDatabase(
    path.join(canaryRoot, "agent-host.db"),
  );
  const restartFactory =
    await createConfiguredWindowsBrokerTerminalFactory({
      database,
      environment: {
        ...process.env,
        ARI_WINDOWS_TERMINAL_LAUNCH: "1",
        ARI_WORKSPACE_ROOT: canonicalWorkspaceRoot,
      },
      sensitiveValues: () => [secretCanary],
    });
  assert.equal(typeof restartFactory, "function");
  service = new AgentHostService(database, {
    hostId: randomUUID(),
    processId: process.pid,
    schedulerLeaseTtlMs: 60_000,
    terminalRuntimeFactory: restartFactory,
  });
  await service.start();
  const restartedSessions = terminalIds.map((terminalSessionId) =>
    service.terminal.get(terminalSessionId),
  );
  const restartedControllers = launches.map((launch) =>
    database
      .terminalControllerJournalV6()
      .get(launch.terminalSessionId, launch.generation),
  );
  passed =
    terminalStates.every(
      (session) => session.state === "interrupted",
    ) &&
    controllersAfter.every(
      (controller) => controller?.state === "empty",
    ) &&
    restartedSessions.every(
      (session) => session.state === "interrupted",
    ) &&
    restartedControllers.every(
      (controller) => controller?.state === "empty",
    );
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      hostOwnedTerminalRuntime: true,
      parallelSessions: created.length,
      distinctRootProcesses:
        controllersBefore[0]?.rootPid !==
        controllersBefore[1]?.rootPid,
      warmAttachSameProcess:
        controllerAfterWarmAttach?.rootPid ===
        controllersBefore[0]?.rootPid,
      contiguousOutput: true,
      secretRedacted: !redacted.text.includes(secretCanary),
      controllerEmptyCount: controllersAfter.filter(
        (controller) => controller?.state === "empty",
      ).length,
      restartPreservedTerminalState:
        restartedSessions.every(
          (session) => session.state === "interrupted",
        ),
      automaticRespawns: 0,
      outputByteCount,
      usageTelemetry: "unavailable",
      runtimeLaunchEnabled: false,
      productionReady: false,
      realProviderCalls: 0,
      canaryPassed: passed,
    })}\n`,
  );
  if (!passed) process.exitCode = 2;
} finally {
  if (service) await service.stop().catch(() => undefined);
  database?.close();
  if (
    passed ||
    process.env.ARI_KEEP_FAILED_CANARY_ARTIFACTS !== "1"
  ) {
    await rm(canaryRoot, { recursive: true, force: true });
  }
}

async function waitForOutput(
  terminal,
  terminalSessionId,
  marker,
  initialCursor,
) {
  const deadline = Date.now() + 30_000;
  let cursor = initialCursor;
  let text = "";
  let byteCount = 0;
  const sequences = [];
  while (Date.now() < deadline) {
    const attached = await terminal.attach({
      protocolVersion: 1,
      terminalSessionId,
      ...(cursor ? { afterCursor: cursor } : {}),
      maxFrames: 100,
      maxBytes: 256 * 1024,
    });
    assert.equal(attached.mode, "delta");
    for (const frame of attached.frames) {
      const decoded = Buffer.from(frame.dataBase64, "base64");
      try {
        text += decoded.toString("utf8");
        byteCount += decoded.byteLength;
        sequences.push(frame.sequence);
      } finally {
        decoded.fill(0);
      }
    }
    cursor = attached.nextCursor;
    if (text.includes(marker)) {
      return { cursor, text, byteCount, sequences };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("terminal_output_timeout");
}

async function waitForTerminalState(terminal, terminalSessionId) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const session = terminal.get(terminalSessionId);
    if (
      ["exited", "failed", "interrupted", "history-only"].includes(
        session.state,
      )
    ) {
      return session;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("terminal_settlement_timeout");
}

function assertContiguous(sequences) {
  for (let index = 1; index < sequences.length; index += 1) {
    assert.equal(sequences[index], sequences[index - 1] + 1);
  }
}
