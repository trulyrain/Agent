import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentHostDatabase } from "../database";
import { AGENT_HOST_PROTOCOL_VERSION, rpcRequestSchema } from "../protocol";
import {
  AgentHostService,
  type TerminalRuntimePort,
} from "../service";
import {
  TERMINAL_SESSION_PROTOCOL_VERSION,
  type TerminalSessionRecord,
} from "./terminal-protocol";

const directories: string[] = [];
const databases: AgentHostDatabase[] = [];

afterEach(async () => {
  while (databases.length) databases.pop()?.close();
  while (directories.length) {
    const directory = directories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("AgentHostService Host-owned terminal RPC", () => {
  it("reports an explicit disabled status when terminal activation is absent", async () => {
    const { service } = await fixture();

    await expect(
      service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-status-disabled",
          method: "terminal.status",
          params: {
            protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
          },
        }),
      ),
    ).resolves.toEqual({
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      status: "disabled",
      reasonCode: "runtime_not_activated",
    });
  });

  it("reports ready only when the terminal supervisor is available", async () => {
    const port = terminalPort();
    const { service } = await fixture(port);

    await expect(
      service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-status-ready",
          method: "terminal.status",
          params: {
            protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
          },
        }),
      ),
    ).resolves.toEqual({
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      status: "ready",
    });

    port.available.mockReturnValue(false);
    await expect(
      service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-status-supervisor-disabled",
          method: "terminal.status",
          params: {
            protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
          },
        }),
      ),
    ).resolves.toEqual({
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      status: "disabled",
      reasonCode: "process_supervisor_unavailable",
    });
  });

  it("fails explicitly when schema-v6 terminal activation is absent", async () => {
    const { service } = await fixture();

    await expect(
      service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-get-disabled",
          method: "terminal.session.get",
          params: {
            protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
            terminalSessionId: "terminal-one",
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: "terminal_unavailable",
      status: 503,
    });
  });

  it("dispatches create, get, attach and detach through the terminal port", async () => {
    const port = terminalPort();
    const { service } = await fixture(port);
    const createParams = {
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      terminalSessionId: "terminal-one",
      projectId: "project-one",
      workspaceBindingId: "workspace-one",
      workspaceBindingRevision: 3,
      agentSessionId: "agent-session-one",
      shellProfileId: "powershell-default",
      relativeCwd: ".",
      dimensions: { columns: 120, rows: 36 },
      idempotencyKey: "terminal-create-rpc-0001",
    } as const;

    expect(
      await service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-create-enabled",
          method: "terminal.session.create",
          idempotencyKey: createParams.idempotencyKey,
          params: createParams,
        }),
      ),
    ).toMatchObject({
      created: true,
      session: { terminalSessionId: "terminal-one" },
    });
    expect(
      await service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-get-enabled",
          method: "terminal.session.get",
          params: {
            protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
            terminalSessionId: "terminal-one",
          },
        }),
      ),
    ).toEqual({ session: runningSession() });
    expect(
      await service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-list-enabled",
          method: "terminal.session.list",
          params: {
            protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
            projectId: "project-one",
            limit: 20,
          },
        }),
      ),
    ).toEqual({ sessions: [runningSession()] });
    expect(
      await service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-attach-enabled",
          method: "terminal.session.attach",
          params: {
            protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
            terminalSessionId: "terminal-one",
            maxFrames: 20,
            maxBytes: 65_536,
          },
        }),
      ),
    ).toMatchObject({
      mode: "delta",
      frames: [],
      nextCursor: { generation: 1, sequence: 0 },
    });
    expect(
      await service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-detach-enabled",
          method: "terminal.session.detach",
          params: {
            protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
            terminalSessionId: "terminal-one",
            generation: 1,
          },
        }),
      ),
    ).toEqual({ detached: true });
    expect(port.create).toHaveBeenCalledTimes(1);
    expect(port.get).toHaveBeenCalledWith("terminal-one");
    expect(port.list).toHaveBeenCalledWith("project-one", 20);
    expect(port.attach).toHaveBeenCalledTimes(1);
    expect(port.detach).toHaveBeenCalledTimes(1);
  });

  it("dispatches transient input and controls without reflecting raw input", async () => {
    const port = terminalPort();
    const { service } = await fixture(port);
    const rawInput = "private-terminal-input-canary-7019\r\n";
    const inputParams = {
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      terminalSessionId: "terminal-one",
      generation: 1,
      inputSequence: 1,
      idempotencyKey: "terminal-input-rpc-0001",
      data: rawInput,
    } as const;

    const inputResult = await service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "terminal-input-enabled",
        method: "terminal.session.input",
        idempotencyKey: inputParams.idempotencyKey,
        params: inputParams,
      }),
    );
    const resizeResult = await service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "terminal-resize-enabled",
        method: "terminal.session.resize",
        idempotencyKey: "terminal-resize-rpc-001",
        params: {
          protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
          terminalSessionId: "terminal-one",
          generation: 1,
          dimensions: { columns: 140, rows: 44 },
          idempotencyKey: "terminal-resize-rpc-001",
        },
      }),
    );
    const signalResult = await service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "terminal-signal-enabled",
        method: "terminal.session.signal",
        idempotencyKey: "terminal-signal-rpc-001",
        params: {
          protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
          terminalSessionId: "terminal-one",
          generation: 1,
          signal: "interrupt",
          idempotencyKey: "terminal-signal-rpc-001",
        },
      }),
    );
    const terminateResult = await service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "terminal-terminate-enabled",
        method: "terminal.session.terminate",
        idempotencyKey: "terminal-terminate-rpc-1",
        params: {
          protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
          terminalSessionId: "terminal-one",
          generation: 1,
          reason: "user-request",
          idempotencyKey: "terminal-terminate-rpc-1",
        },
      }),
    );

    expect(inputResult).toEqual({
      accepted: true,
      inputSequence: 1,
      acceptedBytes: Buffer.byteLength(rawInput),
    });
    expect(JSON.stringify(inputResult)).not.toContain(rawInput);
    expect(resizeResult).toEqual({
      applied: true,
      dimensions: { columns: 140, rows: 44 },
    });
    expect(signalResult).toEqual({ accepted: true });
    expect(terminateResult).toMatchObject({
      accepted: true,
      session: { terminalSessionId: "terminal-one" },
    });
    expect(port.input).toHaveBeenCalledWith(inputParams);
  });
});

async function fixture(terminalRuntime?: TerminalRuntimePort) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-terminal-rpc-service-"),
  );
  directories.push(directory);
  const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
  databases.push(database);
  return {
    service: new AgentHostService(database, {
      hostId: "host-terminal-rpc-service",
      processId: 9912,
      terminalRuntime,
      now: () => Date.parse("2027-03-01T10:00:00.000Z"),
    }),
  };
}

function terminalPort(): TerminalRuntimePort & {
  [Key in keyof TerminalRuntimePort]: ReturnType<typeof vi.fn>;
} {
  const session = runningSession();
  return {
    recover: vi.fn(async () => []),
    available: vi.fn(() => true),
    stop: vi.fn(async () => undefined),
    create: vi.fn(async () => ({ created: true, session })),
    get: vi.fn(() => session),
    list: vi.fn(() => [session]),
    attach: vi.fn(async () => ({
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      mode: "delta" as const,
      session,
      frames: [],
      nextCursor: { generation: 1, sequence: 0 },
    })),
    detach: vi.fn(() => ({ detached: true })),
    input: vi.fn(async (params: { data: string; inputSequence: number }) => ({
      accepted: true,
      inputSequence: params.inputSequence,
      acceptedBytes: Buffer.byteLength(params.data),
    })),
    resize: vi.fn(async (params: { dimensions: { columns: number; rows: number } }) => ({
      applied: true,
      dimensions: params.dimensions,
    })),
    signal: vi.fn(async () => ({ accepted: true })),
    terminate: vi.fn(async () => ({ accepted: true, session })),
  } as TerminalRuntimePort & {
    [Key in keyof TerminalRuntimePort]: ReturnType<typeof vi.fn>;
  };
}

function runningSession(): TerminalSessionRecord {
  return {
    protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
    terminalSessionId: "terminal-one",
    projectId: "project-one",
    workspaceBindingId: "workspace-one",
    workspaceBindingRevision: 3,
    agentSessionId: "agent-session-one",
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
    generation: 1,
    state: "running",
    nextOutputSequence: 1,
    lastCheckpointSequence: 0,
    capabilities: {
      canAttach: true,
      canInput: true,
      canResize: true,
      canSignal: true,
      canTerminate: true,
    },
    createdAt: "2027-03-01T10:00:00.000Z",
    updatedAt: "2027-03-01T10:00:01.000Z",
  };
}
