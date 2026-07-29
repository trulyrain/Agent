import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MAX_TERMINAL_INPUT_BYTES,
  TERMINAL_SESSION_PROTOCOL_VERSION,
  terminalOutputFrameSchema,
  terminalRelativeCwdSchema,
  terminalSessionAttachResultSchema,
  terminalSessionCreateParamsSchema,
  terminalSessionRecordSchema,
  terminalSessionTransientInputParamsSchema,
} from "./terminal-protocol";

const now = "2026-07-23T14:00:00.000Z";

function runningSession() {
  return {
    protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
    terminalSessionId: "terminal:one",
    projectId: "project:one",
    workspaceBindingId: "workspace:one",
    workspaceBindingRevision: 3,
    agentSessionId: "agent-session:one",
    shellProfileId: "shell:powershell",
    relativeCwd: "src/tools",
    dimensions: { columns: 120, rows: 30 },
    generation: 1,
    state: "running" as const,
    nextOutputSequence: 3,
    lastCheckpointSequence: 1,
    capabilities: {
      canAttach: true as const,
      canInput: true,
      canResize: true,
      canSignal: true,
      canTerminate: true,
    },
    createdAt: now,
    updatedAt: now,
  };
}

function frame(sequence: number, data: string) {
  const bytes = Buffer.from(data, "utf8");
  return {
    protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
    terminalSessionId: "terminal:one",
    generation: 1,
    sequence,
    channel: "terminal" as const,
    dataBase64: bytes.toString("base64"),
    byteCount: bytes.byteLength,
    contentSha256: createHash("sha256").update(bytes).digest("hex"),
    sanitized: true as const,
    occurredAt: now,
  };
}

describe("AC-03B terminal protocol", () => {
  it("accepts only normalized relative workspace paths", () => {
    expect(terminalRelativeCwdSchema.parse(".")).toBe(".");
    expect(terminalRelativeCwdSchema.parse("src/tools")).toBe("src/tools");
    for (const value of [
      "",
      "/absolute",
      "C:/absolute",
      "../escape",
      "src/../escape",
      "src\\tools",
      "src//tools",
      "stream:name",
    ]) {
      expect(terminalRelativeCwdSchema.safeParse(value).success).toBe(false);
    }
  });

  it("rejects executable, argv, environment, absolute cwd and process identifiers", () => {
    const valid = {
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      terminalSessionId: "terminal:one",
      projectId: "project:one",
      workspaceBindingId: "workspace:one",
      workspaceBindingRevision: 3,
      agentSessionId: "agent-session:one",
      shellProfileId: "shell:powershell",
      relativeCwd: ".",
      dimensions: { columns: 120, rows: 30 },
      idempotencyKey: "terminal-create:0001",
    };
    expect(terminalSessionCreateParamsSchema.parse(valid)).toEqual(valid);
    for (const [name, value] of [
      ["executable", "powershell.exe"],
      ["argv", ["-Command", "Get-ChildItem"]],
      ["environment", { TOKEN: "forbidden" }],
      ["cwd", "C:/private"],
      ["processId", 1234],
    ] as const) {
      expect(
        terminalSessionCreateParamsSchema.safeParse({
          ...valid,
          [name]: value,
        }).success,
      ).toBe(false);
    }
  });

  it("requires terminal metadata and capabilities to match durable state", () => {
    expect(terminalSessionRecordSchema.parse(runningSession()).state).toBe(
      "running",
    );
    expect(
      terminalSessionRecordSchema.safeParse({
        ...runningSession(),
        state: "history-only",
      }).success,
    ).toBe(false);
    expect(
      terminalSessionRecordSchema.safeParse({
        ...runningSession(),
        state: "exited",
        capabilities: {
          canAttach: true,
          canInput: false,
          canResize: false,
          canSignal: false,
          canTerminate: false,
        },
        terminal: {
          kind: "failed",
          failureCode: "wrong_terminal_state",
          occurredAt: now,
        },
      }).success,
    ).toBe(false);
    expect(
      terminalSessionRecordSchema.safeParse({
        ...runningSession(),
        lastCheckpointSequence: 3,
      }).success,
    ).toBe(false);
  });

  it("validates sanitized frame byte counts and bounded contiguous attach deltas", () => {
    const first = frame(1, "hello");
    const second = frame(2, " world");
    expect(terminalOutputFrameSchema.parse(first)).toEqual(first);
    expect(
      terminalOutputFrameSchema.safeParse({
        ...first,
        byteCount: first.byteCount + 1,
      }).success,
    ).toBe(false);
    expect(
      terminalOutputFrameSchema.safeParse({
        ...first,
        sanitized: false,
      }).success,
    ).toBe(false);

    const delta = terminalSessionAttachResultSchema.parse({
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      mode: "delta",
      session: runningSession(),
      frames: [first, second],
      nextCursor: { generation: 1, sequence: 2 },
    });
    expect(delta.mode).toBe("delta");
    if (delta.mode !== "delta") {
      throw new Error("Expected a delta attach result.");
    }
    expect(delta.frames).toHaveLength(2);
    expect(
      terminalSessionAttachResultSchema.safeParse({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        mode: "delta",
        session: runningSession(),
        frames: [first, { ...second, sequence: 3 }],
        nextCursor: { generation: 1, sequence: 3 },
      }).success,
    ).toBe(false);
    expect(
      terminalSessionAttachResultSchema.safeParse({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        mode: "delta",
        session: runningSession(),
        frames: [{ ...first, terminalSessionId: "terminal:other" }],
        nextCursor: { generation: 1, sequence: 1 },
      }).success,
    ).toBe(false);
  });

  it("bounds transient input by UTF-8 bytes and rejects durable payload fields", () => {
    const valid = {
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      terminalSessionId: "terminal:one",
      generation: 1,
      inputSequence: 1,
      idempotencyKey: "terminal-input:0001",
      data: "Get-Location\r",
    };
    expect(terminalSessionTransientInputParamsSchema.parse(valid)).toEqual(
      valid,
    );
    expect(
      terminalSessionTransientInputParamsSchema.safeParse({
        ...valid,
        data: "가".repeat(Math.floor(MAX_TERMINAL_INPUT_BYTES / 3) + 1),
      }).success,
    ).toBe(false);
    for (const field of ["persist", "outbox", "auditLabel"] as const) {
      expect(
        terminalSessionTransientInputParamsSchema.safeParse({
          ...valid,
          [field]: true,
        }).success,
      ).toBe(false);
    }
  });

  it("requires ordered cursors for snapshot recovery", () => {
    expect(
      terminalSessionAttachResultSchema.safeParse({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        mode: "snapshot-required",
        session: runningSession(),
        reason: "stale-cursor",
        earliestAvailableCursor: { generation: 1, sequence: 20 },
        currentCursor: { generation: 1, sequence: 10 },
      }).success,
    ).toBe(false);
    expect(
      terminalSessionAttachResultSchema.safeParse({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        mode: "snapshot-required",
        session: runningSession(),
        reason: "generation-changed",
        earliestAvailableCursor: { generation: 2, sequence: 0 },
        currentCursor: { generation: 2, sequence: 0 },
      }).success,
    ).toBe(false);
  });
});
