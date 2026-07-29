import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AgentHostService } from "../service";
import { createConfiguredWindowsBrokerTerminalFactory } from "./windows-broker-terminal-runtime-factory";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("configured Windows Broker terminal runtime factory", () => {
  it("stays absent unless the explicit terminal activation flag is set", async () => {
    const fixture = await databaseFixture();
    try {
      await expect(
        createConfiguredWindowsBrokerTerminalFactory({
          database: fixture.database,
          environment: { NODE_ENV: "test" },
          platform: "win32",
        }),
      ).resolves.toBeUndefined();
    } finally {
      fixture.database.close();
    }
  });

  it("assembles one Host-owned runtime and private claim registry from an attested Broker", async () => {
    const fixture = await databaseFixture();
    const brokerBytes = Buffer.from("verified-terminal-broker");
    try {
      const factory =
        await createConfiguredWindowsBrokerTerminalFactory({
          database: fixture.database,
          environment: {
            NODE_ENV: "test",
            ARI_WINDOWS_TERMINAL_LAUNCH: "1",
            ARI_WORKSPACE_ROOT: fixture.workspaceRoot,
            ProgramFiles: "C:\\Program Files",
          },
          platform: "win32",
          resolveRealpath: realpath,
          readBinary: async () => brokerBytes,
          probe: async () => ({
            schemaVersion: 1,
            serviceBoundaryReady: true,
            explicitDacl: true,
            remoteClientsRejected: true,
            clientSidVerified: true,
            clientProcessVerified: true,
            restrictedServiceSid: true,
            restrictedClientToken: true,
            restrictedClientLaunch: true,
            brokerProcessId: 7_001,
            clientProcessId: process.pid,
            brokerCreationFileTime: "133700000000000000",
            clientCreationFileTime: "133700000000000001",
            failureStage: 0,
            runtimeLaunchEnabled: false,
            productionReady: false,
          }),
          now: () => 1_800_000_000_000,
        });
      expect(factory).toBeTypeOf("function");
      expect(brokerBytes.every((value) => value === 0)).toBe(true);

      const service = new AgentHostService(fixture.database, {
        hostId: "host-terminal-factory",
        processId: 7_002,
        schedulerLeaseTtlMs: 60_000,
        terminalRuntimeFactory: factory,
        now: () => 1_800_000_000_000,
      });
      expect(service.terminal).toBeDefined();
      expect(service.terminalWorkspaceClaims).toBeDefined();
      expect(service.terminal?.available()).toBe(true);
      expect(service.terminalWorkspaceClaims?.size).toBe(0);
    } finally {
      fixture.database.close();
    }
  });
});

async function databaseFixture() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-terminal-factory-"),
  );
  temporaryDirectories.push(directory);
  const workspaceRoot = path.join(directory, "workspaces");
  await mkdir(path.join(workspaceRoot, "projects"), {
    recursive: true,
  });
  return {
    database: new AgentHostDatabase(
      path.join(directory, "host.sqlite"),
    ),
    workspaceRoot: await realpath(workspaceRoot),
  };
}
