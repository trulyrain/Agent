import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { TerminalSessionJournalV6 } from "./terminal-journal-v6";
import {
  TERMINAL_SCHEMA_V6_CHECKSUM,
  TERMINAL_SCHEMA_V6_SQL,
} from "./terminal-schema-v6";
import {
  WindowsBrokerTerminalControllerJournal,
} from "./windows-broker-terminal-controller-journal";

const HOST = "host-one";
const HOST_CREATED = "2026-07-25T00:00:00.000Z";
const NOW = "2026-07-25T00:00:01.000Z";
const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    await rm(temporaryDirectories.pop()!, {
      recursive: true,
      force: true,
    });
  }
});

describe("Windows Broker terminal controller journal", () => {
  it("durably arms before resume and requires exact CAS/fence transitions", async () => {
    const fixture = await createFixture();
    try {
      const journal = new WindowsBrokerTerminalControllerJournal(
        fixture.database,
      );
      const arm = journal.arm(armInput());
      expect(arm.controller).toMatchObject({
        state: "armed-suspended",
        controllerVersion: 1,
        rootPid: 4242,
      });
      expect(arm.durableArmProofHash).toMatch(/^[a-f0-9]{64}$/u);
      const running = journal.resume({
        ...fence(),
        terminalSessionId: "terminal-one",
        generation: 1,
        expectedVersion: 1,
        timestamp: "2026-07-25T00:00:02.000Z",
      });
      expect(running).toMatchObject({
        state: "running",
        controllerVersion: 2,
      });
      expect(() =>
        journal.resume({
          ...fence(),
          terminalSessionId: "terminal-one",
          generation: 1,
          expectedVersion: 1,
          timestamp: "2026-07-25T00:00:03.000Z",
        }),
      ).toThrow(/conflicts/u);
      const terminating = journal.beginTermination({
        ...fence(),
        terminalSessionId: "terminal-one",
        generation: 1,
        expectedVersion: 2,
        timestamp: "2026-07-25T00:00:03.000Z",
      });
      const empty = journal.finalizeEmpty({
        ...fence(),
        terminalSessionId: "terminal-one",
        generation: 1,
        expectedVersion: terminating.controllerVersion,
        emptyProofHash: "f".repeat(64),
        timestamp: "2026-07-25T00:00:04.000Z",
      });
      expect(empty).toMatchObject({
        state: "empty",
        controllerVersion: 4,
        emptyProofHash: "f".repeat(64),
      });
    } finally {
      fixture.database.close();
    }
  });

  it("rejects a controller arm whose workspace revision drifted", async () => {
    const fixture = await createFixture();
    try {
      const journal = new WindowsBrokerTerminalControllerJournal(
        fixture.database,
      );
      expect(() =>
        journal.arm({
          ...armInput(),
          launch: {
            ...armInput().launch,
            workspaceBindingRevision: 8,
          },
        }),
      ).toThrow(/conflicts/u);
      expect(
        journal.get("terminal-one", 1),
      ).toBeUndefined();
    } finally {
      fixture.database.close();
    }
  });
});

async function createFixture() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-terminal-controller-"),
  );
  temporaryDirectories.push(directory);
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
       ) VALUES (?, 1234, ?, ?)`,
    )
    .run(HOST, HOST_CREATED, HOST_CREATED);
  database
    .prepare(
      `INSERT INTO scheduler_leases(
         lease_name, owner_id, epoch, expires_at_ms, updated_at
       ) VALUES ('scheduler', ?, 1, ?, ?)`,
    )
    .run(HOST, Date.parse(NOW) + 60_000, NOW);
  const terminal = new TerminalSessionJournalV6(database);
  terminal.create({
    protocolVersion: 1,
    terminalSessionId: "terminal-one",
    projectId: "project-one",
    workspaceBindingId: "workspace-one",
    workspaceBindingRevision: 7,
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
    idempotencyKey: "idempotency-terminal-one",
    ...fence(),
    timestamp: NOW,
  });
  return { database };
}

function armInput() {
  return {
    ...fence(),
    launch: {
      terminalSessionId: "terminal-one",
      generation: 1,
      projectId: "project-one",
      workspaceBindingId: "workspace-one",
      workspaceBindingRevision: 7,
      shellProfileId: "powershell-default",
      relativeCwd: ".",
      dimensions: { columns: 120, rows: 36 },
    },
    controllerId: "e".repeat(64),
    launchBindingHash: "a".repeat(64),
    armNonceHash: "b".repeat(64),
    brokerInstanceId:
      "broker_instance_capability_12345678901234567890",
    brokerBuildHash: "c".repeat(64),
    rootPid: 4242,
    rootCreationTime: "123456789",
    timestamp: "2026-07-25T00:00:01.500Z",
  };
}

function fence() {
  return {
    hostId: HOST,
    hostCreationTime: HOST_CREATED,
    schedulerLeaseName: "scheduler",
    schedulerEpoch: 1,
    nowMs: Date.parse(NOW),
  };
}
