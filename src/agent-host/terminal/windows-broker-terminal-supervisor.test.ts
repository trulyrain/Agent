import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentHostDatabase } from "../database";
import { TerminalSessionJournalV6 } from "./terminal-journal-v6";
import {
  TERMINAL_SCHEMA_V6_CHECKSUM,
  TERMINAL_SCHEMA_V6_SQL,
} from "./terminal-schema-v6";
import {
  TerminalWorkspaceClaimRegistry,
  TerminalWorkspaceClaimingSupervisor,
} from "./terminal-workspace-claim";
import {
  WindowsBrokerTerminalControllerJournal,
} from "./windows-broker-terminal-controller-journal";
import {
  WindowsBrokerConPtyTerminalSupervisor,
} from "./windows-broker-terminal-supervisor";

const HOST_CREATED = "2026-07-25T00:00:00.000Z";
const NOW_MS = Date.parse("2026-07-25T00:00:01.000Z");
const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (temporaryDirectories.length) {
    await rm(temporaryDirectories.pop()!, {
      recursive: true,
      force: true,
    });
  }
});

describe("Windows Broker ConPTY terminal supervisor", () => {
  it("commits the arm barrier before resume and settles an exact empty proof", async () => {
    const fixture = await createFixture();
    try {
      const order: string[] = [];
      const start = vi.fn(async (input: Parameters<
        typeof import("./windows-broker-terminal-channel").startWindowsBrokerTerminal
      >[0]) => {
        const armNonce = Buffer.from("f".repeat(64), "hex");
        try {
          const proof = await input.onStarted({
            processId: 4242,
            processCreationFileTime: "123456789",
            controllerId: "e".repeat(64),
            armNonce,
          });
          expect(proof).toMatch(/^[a-f0-9]{64}$/u);
          order.push("armed");
          await input.onResumed({
            processId: 4242,
            processCreationFileTime: "123456789",
            controllerId: "e".repeat(64),
          });
          order.push("resumed");
        } finally {
          armNonce.fill(0);
        }
        return {
          processId: 4242,
          processCreationFileTime: "123456789",
          controllerId: "e".repeat(64),
          completion: Promise.resolve({
            processId: 4242,
            processCreationFileTime: "123456789",
            controllerId: "e".repeat(64),
            exitCode: 0,
            terminatedByBroker: false,
            treeEmpty: true as const,
          }),
          input: vi.fn(async () => ({
            acceptedBytes: 1,
            inputSha256: "a".repeat(64),
          })),
          resize: vi.fn(async () => undefined),
          signal: vi.fn(async () => undefined),
          terminate: vi.fn(async () => undefined),
        };
      });
      const claimed = new WindowsBrokerConPtyTerminalSupervisor({
        controllerJournal: fixture.controllers,
        fence: () => fixture.fence,
        brokerInstanceId:
          "broker_instance_capability_12345678901234567890",
        brokerBuildHash: "c".repeat(64),
        start,
        now: monotonicClock(NOW_MS + 10),
        platform: "win32",
      });
      const supervisor = new TerminalWorkspaceClaimingSupervisor(
        fixture.claims,
        claimed,
      );
      await fixture.claims.issue({
        launch: fixture.launch,
        workspacePath: fixture.workspace,
      });
      const sink = {
        write: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      };
      const handle = await supervisor.start(fixture.launch, sink);
      await expect(handle.completion).resolves.toEqual({
        kind: "exited",
        exitCode: 0,
        treeEmpty: true,
      });
      expect(order).toEqual(["armed", "resumed"]);
      expect(
        fixture.controllers.get("terminal-one", 1),
      ).toMatchObject({
        state: "empty",
        controllerVersion: 4,
        rootPid: 4242,
      });
      expect(sink.close).toHaveBeenCalledOnce();
    } finally {
      fixture.database.close();
    }
  });
});

async function createFixture() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-terminal-supervisor-"),
  );
  temporaryDirectories.push(directory);
  const managedRoot = path.join(directory, "workspaces");
  const workspace = path.join(
    managedRoot,
    "projects",
    "project-one",
  );
  await import("node:fs/promises").then(({ mkdir }) =>
    mkdir(workspace, { recursive: true }),
  );
  const databasePath = path.join(directory, "host.sqlite");
  const host = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 5,
  });
  host.close();
  const database = new RawDatabase(databasePath);
  database.pragma("foreign_keys = ON");
  database.transaction(() => {
    database.exec(TERMINAL_SCHEMA_V6_SQL);
    database
      .prepare(
        `INSERT INTO schema_migrations(version, checksum, applied_at)
         VALUES (6, ?, ?)`,
      )
      .run(TERMINAL_SCHEMA_V6_CHECKSUM, HOST_CREATED);
  })();
  database
    .prepare(
      `INSERT INTO host_instances(
         host_id, process_id, started_at, heartbeat_at
       ) VALUES ('host-one', 1234, ?, ?)`,
    )
    .run(HOST_CREATED, HOST_CREATED);
  database
    .prepare(
      `INSERT INTO scheduler_leases(
         lease_name, owner_id, epoch, expires_at_ms, updated_at
       ) VALUES ('scheduler', 'host-one', 1, ?, ?)`,
    )
    .run(NOW_MS + 60_000, new Date(NOW_MS).toISOString());
  const fence = {
    hostId: "host-one",
    hostCreationTime: HOST_CREATED,
    schedulerLeaseName: "scheduler",
    schedulerEpoch: 1,
    nowMs: NOW_MS,
  };
  const launch = {
    terminalSessionId: "terminal-one",
    generation: 1,
    projectId: "project-one",
    workspaceBindingId: "workspace-one",
    workspaceBindingRevision: 7,
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
  };
  new TerminalSessionJournalV6(database).create({
    protocolVersion: 1,
    terminalSessionId: launch.terminalSessionId,
    projectId: launch.projectId,
    workspaceBindingId: launch.workspaceBindingId,
    workspaceBindingRevision: launch.workspaceBindingRevision,
    shellProfileId: launch.shellProfileId,
    relativeCwd: launch.relativeCwd,
    dimensions: launch.dimensions,
    idempotencyKey: "terminal-supervisor-idempotency",
    ...fence,
    timestamp: new Date(NOW_MS).toISOString(),
  });
  return {
    database,
    workspace,
    launch,
    fence,
    controllers: new WindowsBrokerTerminalControllerJournal(database),
    claims: new TerminalWorkspaceClaimRegistry({
      canonicalWorkspaceRoot: managedRoot,
      realpath,
    }),
  };
}

function monotonicClock(start: number): () => number {
  let value = start;
  return () => {
    value += 1;
    return value;
  };
}
