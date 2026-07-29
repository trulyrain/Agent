import { describe, expect, it } from "vitest";

import {
  sealWindowsBrokerTerminalLaunchBinding,
  windowsBrokerTerminalCommitParamsSchema,
  windowsBrokerTerminalControllerSchema,
  windowsBrokerTerminalLaunchBindingSchema,
  windowsBrokerTerminalPrepareParamsSchema,
  windowsBrokerTerminalResizeParamsSchema,
  windowsBrokerTerminalSignalParamsSchema,
  windowsBrokerTerminalTerminateParamsSchema,
} from "./windows-broker-terminal-protocol";

const HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);
const CAPABILITY = "controller_capability_12345678901234567890";
const NOW = "2027-03-03T10:00:00.000Z";

describe("Windows Broker terminal control protocol", () => {
  it("seals an exact launch binding without executable, argv, environment or path", () => {
    const binding = launchBinding();
    expect(windowsBrokerTerminalLaunchBindingSchema.parse(binding)).toEqual(
      binding,
    );
    const serialized = JSON.stringify(binding);
    expect(serialized).not.toContain("powershell.exe");
    expect(serialized).not.toContain("C:\\");

    for (const extra of [
      { executable: "powershell.exe" },
      { argv: ["-NoLogo"] },
      { environment: { TOKEN: "forbidden" } },
      { canonicalWorkspace: "C:\\private\\workspace" },
    ]) {
      expect(
        windowsBrokerTerminalLaunchBindingSchema.safeParse({
          ...binding,
          ...extra,
        }).success,
      ).toBe(false);
    }
  });

  it("rejects binding hash, workspace revision and relative cwd drift", () => {
    const binding = launchBinding();
    expect(
      windowsBrokerTerminalLaunchBindingSchema.safeParse({
        ...binding,
        workspaceBindingRevision: 8,
      }).success,
    ).toBe(false);
    expect(
      windowsBrokerTerminalLaunchBindingSchema.safeParse({
        ...binding,
        relativeCwd: "../escape",
      }).success,
    ).toBe(false);
    expect(
      windowsBrokerTerminalLaunchBindingSchema.safeParse({
        ...binding,
        launchBindingHash: OTHER_HASH,
      }).success,
    ).toBe(false);
  });

  it("keeps prepare metadata-only and requires exact Broker/Host fences", () => {
    const params = {
      operationId: "terminal-prepare-one",
      expectedBrokerInstanceId: CAPABILITY,
      expectedBuildId: HASH,
      ownerHostId: "host-one",
      ownerHostCreationTime: NOW,
      schedulerLeaseName: "agent-host-scheduler",
      schedulerEpoch: 3,
      launch: launchBinding(),
    };
    expect(windowsBrokerTerminalPrepareParamsSchema.parse(params)).toEqual(
      params,
    );
    expect(
      windowsBrokerTerminalPrepareParamsSchema.safeParse({
        ...params,
        workspacePath: "C:\\private\\workspace",
      }).success,
    ).toBe(false);
  });

  it("requires Job-before-resume and keeps prepared controllers process-free", () => {
    expect(
      windowsBrokerTerminalControllerSchema.parse(
        controller("prepared"),
      ),
    ).toMatchObject({
      state: "prepared",
      remoteHandlesExported: false,
    });
    expect(
      windowsBrokerTerminalControllerSchema.safeParse({
        ...controller("prepared"),
        rootPid: 42,
        rootCreationTime: "134100000000000000",
      }).success,
    ).toBe(false);
    expect(
      windowsBrokerTerminalControllerSchema.safeParse({
        ...controller("running"),
        rootSuspendedAssignedBeforeResume: false,
      }).success,
    ).toBe(false);
  });

  it("strictly binds commit, resize, signal and terminate commands", () => {
    const base = commandBase();
    expect(
      windowsBrokerTerminalCommitParamsSchema.parse({
        ...base,
        pathTransferHash: HASH,
      }),
    ).toBeDefined();
    expect(
      windowsBrokerTerminalResizeParamsSchema.parse({
        ...base,
        dimensions: { columns: 132, rows: 40 },
      }),
    ).toBeDefined();
    expect(
      windowsBrokerTerminalSignalParamsSchema.parse({
        ...base,
        signal: "interrupt",
      }),
    ).toBeDefined();
    expect(
      windowsBrokerTerminalTerminateParamsSchema.parse({
        ...base,
        reason: "user-request",
      }),
    ).toBeDefined();
    expect(
      windowsBrokerTerminalSignalParamsSchema.safeParse({
        ...base,
        signal: "kill-process-id",
        processId: 42,
      }).success,
    ).toBe(false);
  });
});

function launchBinding() {
  return sealWindowsBrokerTerminalLaunchBinding({
    schemaVersion: 1,
    protocolVersion: 1,
    terminalSessionId: "terminal-one",
    generation: 1,
    projectId: "project-one",
    workspaceBindingId: "workspace-one",
    workspaceBindingRevision: 7,
    canonicalWorkspaceHash: HASH,
    canonicalWorkspaceByteCount: 42,
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
    launchNonceHash: OTHER_HASH,
  });
}

function controller(state: "prepared" | "running") {
  return {
    schemaVersion: 1 as const,
    controllerId: CAPABILITY,
    brokerInstanceId: "broker_capability_123456789012345678901",
    buildId: HASH,
    terminalSessionId: "terminal-one",
    generation: 1,
    launchBindingHash: launchBinding().launchBindingHash,
    ownerHostId: "host-one",
    ownerHostCreationTime: NOW,
    schedulerLeaseName: "agent-host-scheduler",
    schedulerEpoch: 3,
    state,
    controllerVersion: 1,
    ...(state === "running"
      ? {
          rootPid: 42,
          rootCreationTime: "134100000000000000",
        }
      : {}),
    processTreeBoundary: "windows-job-kill-on-close-v1" as const,
    terminalBoundary: "conpty-v1" as const,
    rootSuspendedAssignedBeforeResume: state === "running",
    remoteHandlesExported: false as const,
  };
}

function commandBase() {
  return {
    operationId: "terminal-command-one",
    controllerId: CAPABILITY,
    brokerInstanceId: "broker_capability_123456789012345678901",
    buildId: HASH,
    terminalSessionId: "terminal-one",
    generation: 1,
    launchBindingHash: launchBinding().launchBindingHash,
    expectedControllerVersion: 2,
  };
}
