import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentHostDatabase } from "../database";
import {
  TerminalSessionJournalV6,
  type TerminalJournalFence,
} from "./terminal-journal-v6";
import { TerminalSessionRuntime } from "./terminal-runtime";
import { TERMINAL_SESSION_PROTOCOL_VERSION } from "./terminal-protocol";
import {
  TERMINAL_SCHEMA_V6_CHECKSUM,
  TERMINAL_SCHEMA_V6_SQL,
} from "./terminal-schema-v6";
import {
  DisabledTerminalProcessSupervisor,
  FakeTerminalProcessSupervisor,
  type TerminalProcessSupervisor,
} from "./terminal-supervisor";

const HOST_ID = "host-terminal-runtime";
const HOST_STARTED = "2027-02-20T10:00:00.000Z";
const NOW_MS = Date.parse(HOST_STARTED);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("TerminalSessionRuntime", () => {
  it("runs two independent fake terminals and attaches bounded output", async () => {
    const fixture = await createFixture(
      new FakeTerminalProcessSupervisor({
        "terminal-one": { chunks: ["one-output\r\n"] },
        "terminal-two": { chunks: ["two-output\r\n"] },
      }),
    );
    try {
      const [one, two] = await Promise.all([
        fixture.runtime.create(createParams("terminal-one")),
        fixture.runtime.create(createParams("terminal-two")),
      ]);
      expect([one.session.state, two.session.state]).toEqual([
        "running",
        "running",
      ]);

      await vi.waitFor(() => {
        expect(
          fixture.journal.get("terminal-one")?.nextOutputSequence,
        ).toBe(2);
        expect(
          fixture.journal.get("terminal-two")?.nextOutputSequence,
        ).toBe(2);
      });
      const attachedOne = await fixture.runtime.attach({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        terminalSessionId: "terminal-one",
        maxFrames: 20,
        maxBytes: 64 * 1024,
      });
      const attachedTwo = await fixture.runtime.attach({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        terminalSessionId: "terminal-two",
        maxFrames: 20,
        maxBytes: 64 * 1024,
      });

      expect(attachedOne.mode).toBe("delta");
      expect(attachedTwo.mode).toBe("delta");
      if (
        attachedOne.mode !== "delta" ||
        attachedTwo.mode !== "delta"
      ) {
        throw new Error("Expected terminal output deltas.");
      }
      expect(decodeFrames(attachedOne.frames)).toBe("one-output\r\n");
      expect(decodeFrames(attachedTwo.frames)).toBe("two-output\r\n");
      expect(attachedOne.nextCursor).toEqual({
        generation: 1,
        sequence: 1,
      });
    } finally {
      await fixture.runtime.stop();
      fixture.database.close();
    }
  });

  it("redacts transient input before durable output and replays input exactly once", async () => {
    const fixture = await createFixture(
      new FakeTerminalProcessSupervisor({
        "terminal-one": { chunks: [], echoInput: true },
      }),
    );
    const secretInput = "secret-command-canary-4455\r\n";
    try {
      await fixture.runtime.create(createParams("terminal-one"));
      const input = {
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        terminalSessionId: "terminal-one",
        generation: 1,
        inputSequence: 1,
        idempotencyKey: "runtime-input-key-0001",
        data: secretInput,
      } as const;
      const accepted = await fixture.runtime.input(input);
      const replayed = await fixture.runtime.input(input);
      expect(replayed).toEqual(accepted);

      const terminated = await fixture.runtime.terminate({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        terminalSessionId: "terminal-one",
        generation: 1,
        reason: "user-request",
        idempotencyKey: "runtime-terminate-key-01",
      });
      expect(terminated).toMatchObject({
        accepted: true,
        session: {
          state: "interrupted",
          terminal: { failureCode: "fake_terminal_terminated" },
        },
      });

      const attached = await fixture.runtime.attach({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        terminalSessionId: "terminal-one",
        maxFrames: 20,
        maxBytes: 64 * 1024,
      });
      expect(attached.mode).toBe("delta");
      if (attached.mode !== "delta") throw new Error("Expected output.");
      const output = decodeFrames(attached.frames);
      expect(output).toContain("[redacted]");
      expect(output).not.toContain(secretInput.trim());
      expect(
        JSON.stringify(
          fixture.database
            .prepare(
              "SELECT * FROM terminal_commands",
            )
            .all(),
        ),
      ).not.toContain(secretInput);
      expect(
        JSON.stringify(
          fixture.database
            .prepare(
              "SELECT payload_json FROM outbox_events",
            )
            .all(),
        ),
      ).not.toContain(secretInput);
    } finally {
      fixture.database.close();
    }
  });

  it("persists resize state and records signal-driven process completion", async () => {
    const fixture = await createFixture(
      new FakeTerminalProcessSupervisor(),
    );
    try {
      await fixture.runtime.create(createParams("terminal-one"));
      const resized = await fixture.runtime.resize({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        terminalSessionId: "terminal-one",
        generation: 1,
        dimensions: { columns: 160, rows: 48 },
        idempotencyKey: "runtime-resize-key-001",
      });
      expect(resized).toEqual({
        applied: true,
        dimensions: { columns: 160, rows: 48 },
      });
      expect(fixture.runtime.get("terminal-one").dimensions).toEqual({
        columns: 160,
        rows: 48,
      });

      expect(
        await fixture.runtime.signal({
          protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
          terminalSessionId: "terminal-one",
          generation: 1,
          signal: "interrupt",
          idempotencyKey: "runtime-signal-key-001",
        }),
      ).toEqual({ accepted: true });
      await vi.waitFor(() => {
        expect(fixture.runtime.get("terminal-one")).toMatchObject({
          state: "interrupted",
          terminal: { failureCode: "fake_terminal_interrupt" },
        });
      });
    } finally {
      fixture.database.close();
    }
  });

  it("reattaches history from a new runtime without respawning a process", async () => {
    const supervisor = new FakeTerminalProcessSupervisor({
      "terminal-one": {
        chunks: ["history-output\r\n"],
        exitAfterOutput: true,
      },
    });
    const fixture = await createFixture(supervisor);
    try {
      await fixture.runtime.create(createParams("terminal-one"));
      await vi.waitFor(() => {
        expect(fixture.runtime.get("terminal-one").state).toBe("exited");
      });

      const restarted = new TerminalSessionRuntime({
        journal: fixture.journal,
        supervisor: new DisabledTerminalProcessSupervisor(),
        outputDirectory: fixture.outputDirectory,
        fence: () => stripNow(fixture.fence),
        now: () => NOW_MS + 5_000,
      });
      const attached = await restarted.attach({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        terminalSessionId: "terminal-one",
        afterCursor: { generation: 1, sequence: 0 },
        maxFrames: 20,
        maxBytes: 64 * 1024,
      });
      expect(attached.mode).toBe("delta");
      if (attached.mode !== "delta") throw new Error("Expected history.");
      expect(decodeFrames(attached.frames)).toBe("history-output\r\n");
      expect(restarted.get("terminal-one").state).toBe("exited");
    } finally {
      fixture.database.close();
    }
  });

  it("recovers an active durable record as interrupted without starting the supervisor", async () => {
    let starts = 0;
    const supervisor: TerminalProcessSupervisor = {
      available: () => true,
      async start() {
        starts += 1;
        throw new Error("must not start during recovery");
      },
    };
    const fixture = await createFixture(supervisor);
    try {
      fixture.journal.create({
        ...createParams("terminal-one"),
        ...fixture.fence,
        timestamp: "2027-02-20T10:00:01.000Z",
      });
      const recovered = await fixture.runtime.recover();
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({
        state: "interrupted",
        terminal: { failureCode: "host_restart" },
      });
      expect(starts).toBe(0);
    } finally {
      fixture.database.close();
    }
  });

  it("fails before any durable mutation when the process supervisor is unavailable", async () => {
    const fixture = await createFixture(
      new DisabledTerminalProcessSupervisor(),
    );
    try {
      await expect(
        fixture.runtime.create(createParams("terminal-one")),
      ).rejects.toMatchObject({
        code: "unavailable",
        status: 503,
      });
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

async function createFixture(supervisor: TerminalProcessSupervisor) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-terminal-runtime-"),
  );
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const outputDirectory = path.join(directory, "terminal-output");
  const host = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 5,
  });
  host.registerHost(HOST_ID, 7788, HOST_STARTED);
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
      .run(
        TERMINAL_SCHEMA_V6_CHECKSUM,
        "2027-02-20T10:00:00.500Z",
      );
  }).immediate();
  const fence: TerminalJournalFence = {
    hostId: HOST_ID,
    hostCreationTime: HOST_STARTED,
    schedulerLeaseName: "scheduler",
    schedulerEpoch: lease.epoch!,
    nowMs: NOW_MS + 1_000,
  };
  const journal = new TerminalSessionJournalV6(database);
  const runtime = new TerminalSessionRuntime({
    journal,
    supervisor,
    outputDirectory,
    fence: () => stripNow(fence),
    now: () => NOW_MS + 1_000,
  });
  return {
    database,
    journal,
    runtime,
    fence,
    outputDirectory,
  };
}

function createParams(terminalSessionId: string) {
  return {
    protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
    terminalSessionId,
    projectId: "project-one",
    workspaceBindingId: "workspace-one",
    workspaceBindingRevision: 3,
    agentSessionId: "agent-session-one",
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
    idempotencyKey: `runtime-create-${terminalSessionId}`,
  } as const;
}

function stripNow(fence: TerminalJournalFence) {
  return {
    hostId: fence.hostId,
    hostCreationTime: fence.hostCreationTime,
    schedulerLeaseName: fence.schedulerLeaseName,
    schedulerEpoch: fence.schedulerEpoch,
  };
}

function decodeFrames(
  frames: ReadonlyArray<{ dataBase64: string }>,
): string {
  return frames
    .map((frame) =>
      Buffer.from(frame.dataBase64, "base64").toString("utf8"),
    )
    .join("");
}
