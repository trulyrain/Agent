import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AgentHostConflictError } from "../errors";
import {
  type TerminalJournalFence,
  TerminalSessionJournalV6,
} from "./terminal-journal-v6";
import { TERMINAL_SESSION_PROTOCOL_VERSION } from "./terminal-protocol";
import {
  TERMINAL_SCHEMA_V6_CHECKSUM,
  TERMINAL_SCHEMA_V6_SQL,
} from "./terminal-schema-v6";

const HOST_ID = "host-terminal-one";
const HOST_STARTED = "2027-01-15T10:00:00.000Z";
const NOW_MS = Date.parse(HOST_STARTED);
const T0 = "2027-01-15T10:00:01.000Z";
const T1 = "2027-01-15T10:00:02.000Z";
const T2 = "2027-01-15T10:00:03.000Z";
const T3 = "2027-01-15T10:00:04.000Z";
const T4 = "2027-01-15T10:00:05.000Z";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("TerminalSessionJournalV6", () => {
  it("creates one session and replays only the exact create request", async () => {
    const fixture = await createFixture();
    try {
      const first = fixture.journal.create(createInput(fixture.fence));
      const replay = fixture.journal.create(createInput(fixture.fence));

      expect(first).toMatchObject({
        created: true,
        session: {
          terminalSessionId: "terminal-one",
          workspaceBindingRevision: 3,
          generation: 1,
          state: "starting",
          nextOutputSequence: 1,
          lastCheckpointSequence: 0,
          capabilities: {
            canAttach: true,
            canInput: false,
          },
        },
      });
      expect(replay).toEqual({ created: false, session: first.session });
      expect(
        fixture.database
          .prepare(
            "SELECT COUNT(*) AS count FROM terminal_sessions",
          )
          .get(),
      ).toEqual({ count: 1 });
      expect(
        fixture.database
          .prepare(
            "SELECT COUNT(*) AS count FROM outbox_events WHERE aggregate_type = 'terminal-session'",
          )
          .get(),
      ).toEqual({ count: 1 });

      expect(() =>
        fixture.journal.create({
          ...createInput(fixture.fence),
          shellProfileId: "powershell-other",
        }),
      ).toThrow(AgentHostConflictError);
      expect(() =>
        fixture.journal.create({
          ...createInput(fixture.fence),
          workspaceBindingRevision: 4,
        }),
      ).toThrow(AgentHostConflictError);
    } finally {
      fixture.database.close();
    }
  });

  it("uses CAS transitions and exposes interactive capability only while running", async () => {
    const fixture = await createFixture();
    try {
      const created = fixture.journal.create(createInput(fixture.fence));
      const running = fixture.journal.markRunning({
        ...fixture.fence,
        terminalSessionId: created.session.terminalSessionId,
        generation: 1,
        expectedVersion: 1,
        controllerId: "controller_terminal_0000000000001",
        rootPid: 4242,
        rootCreationTime: "132537600000000000",
        timestamp: T1,
      });

      expect(running).toMatchObject({
        state: "running",
        capabilities: {
          canInput: true,
          canResize: true,
          canSignal: true,
          canTerminate: true,
        },
      });
      expect(() =>
        fixture.journal.markRunning({
          ...fixture.fence,
          terminalSessionId: running.terminalSessionId,
          generation: 1,
          expectedVersion: 1,
          controllerId: "controller_terminal_0000000000001",
          rootPid: 4242,
          rootCreationTime: "132537600000000000",
          timestamp: T2,
        }),
      ).toThrow(AgentHostConflictError);

      const terminating = fixture.journal.markTerminating({
        ...fixture.fence,
        terminalSessionId: running.terminalSessionId,
        generation: 1,
        expectedVersion: 2,
        timestamp: T2,
      });
      const exited = fixture.journal.complete({
        ...fixture.fence,
        terminalSessionId: running.terminalSessionId,
        generation: 1,
        expectedVersion: 3,
        terminal: {
          kind: "exited",
          exitCode: 0,
          occurredAt: T3,
        },
        timestamp: T3,
      });
      const history = fixture.journal.markHistoryOnly({
        ...fixture.fence,
        terminalSessionId: running.terminalSessionId,
        generation: 1,
        expectedVersion: 4,
        timestamp: T4,
      });

      expect(terminating.capabilities.canInput).toBe(false);
      expect(exited).toMatchObject({
        state: "exited",
        terminal: { kind: "exited", exitCode: 0 },
      });
      expect(history).toMatchObject({
        state: "history-only",
        terminal: { kind: "exited", exitCode: 0 },
      });
      expect(
        fixture.database
          .prepare(
            "SELECT COUNT(*) AS count FROM outbox_events WHERE aggregate_id = 'terminal-one'",
          )
          .get(),
      ).toEqual({ count: 5 });
    } finally {
      fixture.database.close();
    }
  });

  it("persists only the input hash and byte count and replays commands exactly once", async () => {
    const fixture = await createRunningFixture();
    const secretInput = "echo canary-terminal-secret-9031\r\n";
    try {
      const params = {
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        terminalSessionId: "terminal-one",
        generation: 1,
        inputSequence: 1,
        idempotencyKey: "terminal-input-key-0001",
        data: secretInput,
      } as const;
      const reserved = fixture.journal.reserveInput(
        params,
        fixture.fence,
        T2,
      );
      const replay = fixture.journal.reserveInput(
        params,
        fixture.fence,
        T2,
      );

      expect(reserved).toMatchObject({
        replayed: false,
        command: {
          commandType: "input",
          transientInputByteCount: Buffer.byteLength(secretInput),
          state: "reserved",
          commandVersion: 1,
        },
      });
      expect(replay).toEqual({
        replayed: true,
        command: reserved.command,
      });
      expect(JSON.stringify(reserved)).not.toContain(secretInput);

      const durableRows = fixture.database
        .prepare(
          `SELECT command_id, request_hash, transient_input_hash,
                  transient_input_byte_count
           FROM terminal_commands`,
        )
        .all();
      const outboxRows = fixture.database
        .prepare(
          "SELECT event_type, payload_json FROM outbox_events",
        )
        .all();
      expect(JSON.stringify(durableRows)).not.toContain(secretInput);
      expect(JSON.stringify(outboxRows)).not.toContain(secretInput);
      expect(
        fixture.database
          .prepare("PRAGMA table_info(terminal_commands)")
          .all()
          .map((row) => (row as { name: string }).name),
      ).not.toContain("data");

      expect(() =>
        fixture.journal.reserveInput(
          { ...params, data: "different-input\r\n" },
          fixture.fence,
          T2,
        ),
      ).toThrow(AgentHostConflictError);

      const applied = fixture.journal.settleCommand({
        ...fixture.fence,
        commandId: reserved.command.commandId,
        expectedVersion: 1,
        state: "applied",
        resultCode: "accepted",
        inputReceipt: {
          acceptedBytes: Buffer.byteLength(secretInput),
          inputSha256: reserved.command.transientInputHash!,
        },
        timestamp: T3,
      });
      const appliedReplay = fixture.journal.settleCommand({
        ...fixture.fence,
        commandId: reserved.command.commandId,
        expectedVersion: 1,
        state: "applied",
        resultCode: "accepted",
        inputReceipt: {
          acceptedBytes: Buffer.byteLength(secretInput),
          inputSha256: reserved.command.transientInputHash!,
        },
        timestamp: T4,
      });
      expect(applied).toMatchObject({
        state: "applied",
        resultCode: "accepted",
        commandVersion: 2,
      });
      expect(appliedReplay).toEqual(applied);
      expect(
        fixture.database
          .prepare(
            "SELECT COUNT(*) AS count FROM outbox_events WHERE aggregate_type = 'terminal-command'",
          )
          .get(),
      ).toEqual({ count: 1 });
    } finally {
      fixture.database.close();
    }
  });

  it("reserves resize, signal, and terminate controls without public OS details", async () => {
    const fixture = await createRunningFixture();
    try {
      const resize = fixture.journal.reserveResize(
        {
          protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
          terminalSessionId: "terminal-one",
          generation: 1,
          dimensions: { columns: 132, rows: 42 },
          idempotencyKey: "terminal-resize-key-01",
        },
        fixture.fence,
        T2,
      );
      const signal = fixture.journal.reserveSignal(
        {
          protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
          terminalSessionId: "terminal-one",
          generation: 1,
          signal: "interrupt",
          idempotencyKey: "terminal-signal-key-01",
        },
        fixture.fence,
        T2,
      );
      const terminate = fixture.journal.reserveTerminate(
        {
          protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
          terminalSessionId: "terminal-one",
          generation: 1,
          reason: "user-request",
          idempotencyKey: "terminal-terminate-key-01",
        },
        fixture.fence,
        T2,
      );

      expect(
        [resize, signal, terminate].map(
          (reservation) => reservation.command.commandType,
        ),
      ).toEqual(["resize", "signal", "terminate"]);
      expect(
        fixture.database
          .prepare(
            `SELECT COUNT(*) AS count FROM terminal_commands
             WHERE transient_input_hash IS NULL
               AND transient_input_byte_count IS NULL`,
          )
          .get(),
      ).toEqual({ count: 3 });
      expect(
        JSON.stringify(
          fixture.database
            .prepare("SELECT * FROM terminal_commands")
            .all(),
        ),
      ).not.toMatch(/executable|argv|environment|processId/iu);
    } finally {
      fixture.database.close();
    }
  });

  it("commits a monotonic output checkpoint atomically and replays the exact checkpoint", async () => {
    const fixture = await createRunningFixture();
    try {
      const checkpointInput = {
        ...fixture.fence,
        terminalSessionId: "terminal-one",
        generation: 1,
        expectedVersion: 2,
        expectedNextOutputSequence: 1,
        sequence: 3,
        byteCount: 120,
        frameCount: 3,
        logReferenceHash: HASH_A,
        chainHash: HASH_B,
        timestamp: T2,
      };
      const committed =
        fixture.journal.commitOutputCheckpoint(checkpointInput);
      const replay =
        fixture.journal.commitOutputCheckpoint(checkpointInput);

      expect(committed).toMatchObject({
        replayed: false,
        session: {
          nextOutputSequence: 4,
          lastCheckpointSequence: 3,
          lastOutputAt: T2,
        },
        checkpoint: {
          sequence: 3,
          byteCount: 120,
          frameCount: 3,
        },
      });
      expect(replay).toEqual({ ...committed, replayed: true });
      expect(() =>
        fixture.journal.commitOutputCheckpoint({
          ...checkpointInput,
          chainHash: HASH_A,
        }),
      ).toThrow(AgentHostConflictError);
      expect(
        fixture.database
          .prepare(
            "SELECT COUNT(*) AS count FROM terminal_output_checkpoints",
          )
          .get(),
      ).toEqual({ count: 1 });
    } finally {
      fixture.database.close();
    }
  });

  it("normalizes all active sessions to interrupted on restart without respawn state", async () => {
    const fixture = await createFixture();
    try {
      fixture.journal.create(createInput(fixture.fence, "terminal-one"));
      const second = fixture.journal.create(
        createInput(fixture.fence, "terminal-two"),
      );
      fixture.journal.markRunning({
        ...fixture.fence,
        terminalSessionId: second.session.terminalSessionId,
        generation: 1,
        expectedVersion: 1,
        controllerId: "controller_terminal_0000000000002",
        rootPid: 5252,
        rootCreationTime: "132537600000000001",
        timestamp: T1,
      });

      const recovered = fixture.journal.recoverActiveSessions(
        fixture.fence,
        T2,
      );

      expect(recovered).toHaveLength(2);
      expect(
        recovered.map((session) => ({
          id: session.terminalSessionId,
          state: session.state,
          terminal: session.terminal,
          canInput: session.capabilities.canInput,
        })),
      ).toEqual([
        {
          id: "terminal-one",
          state: "interrupted",
          terminal: {
            kind: "interrupted",
            failureCode: "host_restart",
            occurredAt: T2,
          },
          canInput: false,
        },
        {
          id: "terminal-two",
          state: "interrupted",
          terminal: {
            kind: "interrupted",
            failureCode: "host_restart",
            occurredAt: T2,
          },
          canInput: false,
        },
      ]);
      expect(fixture.journal.recoverActiveSessions(fixture.fence, T3)).toEqual(
        [],
      );
    } finally {
      fixture.database.close();
    }
  });

  it("fails closed when the scheduler fence is expired or owned by another Host", async () => {
    const fixture = await createFixture();
    try {
      expect(() =>
        fixture.journal.create(
          createInput({
            ...fixture.fence,
            schedulerEpoch: fixture.fence.schedulerEpoch + 1,
          }),
        ),
      ).toThrow(AgentHostConflictError);
      expect(() =>
        fixture.journal.create(
          createInput({
            ...fixture.fence,
            nowMs: NOW_MS + 120_000,
          }),
        ),
      ).toThrow(AgentHostConflictError);
      expect(
        fixture.database
          .prepare(
            "SELECT COUNT(*) AS count FROM terminal_sessions",
          )
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      fixture.database.close();
    }
  });
});

async function createFixture(): Promise<{
  database: RawDatabase.Database;
  journal: TerminalSessionJournalV6;
  fence: TerminalJournalFence;
}> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-terminal-journal-v6-"),
  );
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const host = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 5,
  });
  host.registerHost(HOST_ID, 1234, HOST_STARTED);
  const lease = host.acquireLease(
    "scheduler",
    HOST_ID,
    60_000,
    NOW_MS,
  );
  host.close();

  const database = new RawDatabase(databasePath);
  database.pragma("foreign_keys = ON");
  database.transaction(() => {
    database.exec(TERMINAL_SCHEMA_V6_SQL);
    database
      .prepare(
        "INSERT INTO schema_migrations(version, checksum, applied_at) VALUES (6, ?, ?)",
      )
      .run(TERMINAL_SCHEMA_V6_CHECKSUM, T0);
  }).immediate();
  const fence = {
    hostId: HOST_ID,
    hostCreationTime: HOST_STARTED,
    schedulerLeaseName: "scheduler",
    schedulerEpoch: lease.epoch!,
    nowMs: NOW_MS + 1_000,
  };
  return {
    database,
    journal: new TerminalSessionJournalV6(database),
    fence,
  };
}

async function createRunningFixture() {
  const fixture = await createFixture();
  fixture.journal.create(createInput(fixture.fence));
  fixture.journal.markRunning({
    ...fixture.fence,
    terminalSessionId: "terminal-one",
    generation: 1,
    expectedVersion: 1,
    controllerId: "controller_terminal_0000000000001",
    rootPid: 4242,
    rootCreationTime: "132537600000000000",
    timestamp: T1,
  });
  return fixture;
}

function createInput(
  fence: TerminalJournalFence,
  terminalSessionId = "terminal-one",
) {
  return {
    ...fence,
    protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
    terminalSessionId,
    projectId: "project-one",
    workspaceBindingId: "workspace-one",
    workspaceBindingRevision: 3,
    agentSessionId: "agent-session-one",
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
    idempotencyKey: `terminal-create-${terminalSessionId}`,
    timestamp: T0,
  } as const;
}
