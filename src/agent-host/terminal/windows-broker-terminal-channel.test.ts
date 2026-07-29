import { createHash } from "node:crypto";
import { Duplex } from "node:stream";

import { describe, expect, it } from "vitest";

import {
  startWindowsBrokerTerminal,
} from "./windows-broker-terminal-channel";
import {
  encodeOwnedWindowsBrokerTerminalFrame,
  type WindowsBrokerTerminalFrameKind,
  WindowsBrokerTerminalLaunchTransfer,
} from "./windows-broker-terminal-transfer";

const CONTROLLER_ID = "e".repeat(64);
const ARM_NONCE = "f".repeat(64);

describe("Windows Broker terminal channel", () => {
  it("establishes a durable controller before resume and streams live I/O", async () => {
    const fixture = transferFixture();
    const transfer = WindowsBrokerTerminalLaunchTransfer.create(
      fixture,
    );
    const pipe = new FakeTerminalPipe(
      transfer.binding.launchBindingHash,
    );
    const output: string[] = [];
    const resumed: string[] = [];
    const handle = await startWindowsBrokerTerminal({
      transfer,
      open: () => pipe,
      onOutput: (chunk) => {
        output.push(chunk.toString("utf8"));
      },
      onStarted: (identity) => {
        expect(identity.processId).toBe(4242);
        expect(identity.armNonce.toString("hex")).toBe(ARM_NONCE);
        return "d".repeat(64);
      },
      onResumed: (identity) => {
        resumed.push(identity.controllerId);
      },
    });

    expect(handle).toMatchObject({
      processId: 4242,
      processCreationFileTime: "123456789",
      controllerId: CONTROLLER_ID,
    });
    await expect(handle.input("Get-Date\r")).resolves.toMatchObject({
      acceptedBytes: 9,
    });
    await handle.resize({ columns: 132, rows: 40 });
    await handle.signal("interrupt");
    await handle.terminate();
    await expect(handle.completion).resolves.toEqual({
      processId: 4242,
      processCreationFileTime: "123456789",
      controllerId: CONTROLLER_ID,
      exitCode: 0x41524933,
      terminatedByBroker: true,
      treeEmpty: true,
    });
    expect(output).toEqual(["PowerShell ready\r\n"]);
    expect(resumed).toEqual([CONTROLLER_ID]);
    expect(pipe.writes[0]?.toString("ascii")).toBe("ARI2TERM0");
    expect(
      pipe.writes.some(
        (value) =>
          value.byteLength >= 48 &&
          value.toString("ascii", 0, 4) === "ARTM" &&
          value.readUInt8(5) === 8,
      ),
    ).toBe(true);
    expect(() =>
      pipe.emit(
        "error",
        Object.assign(new Error("late broker close"), {
          code: "EPIPE",
        }),
      ),
    ).not.toThrow();
    pipe.dispose();
  });

  it("rejects output sequence gaps and closes the authenticated channel", async () => {
    const fixture = transferFixture();
    const transfer = WindowsBrokerTerminalLaunchTransfer.create(
      fixture,
    );
    const pipe = new FakeTerminalPipe(
      transfer.binding.launchBindingHash,
      true,
    );
    const handle = await startWindowsBrokerTerminal({
      transfer,
      open: () => pipe,
      onOutput: () => undefined,
      onStarted: () => "d".repeat(64),
      onResumed: () => undefined,
    });
    await expect(handle.completion).rejects.toMatchObject({
      code: "terminal_channel_sequence_invalid",
    });
    expect(pipe.destroyed).toBe(true);
    pipe.dispose();
  });

  it("contains an early legacy-Broker EPIPE inside the channel promise", async () => {
    const transfer = WindowsBrokerTerminalLaunchTransfer.create(
      transferFixture(),
    );
    const pipe = new EarlyRejectPipe();
    await expect(
      startWindowsBrokerTerminal({
        transfer,
        open: () => pipe,
        onOutput: () => undefined,
        onStarted: () => "d".repeat(64),
        onResumed: () => undefined,
      }),
    ).rejects.toMatchObject({
      code: "terminal_channel_unavailable",
    });
  });
});

class EarlyRejectPipe extends Duplex {
  _read(): void {}

  _write(
    _chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const error = Object.assign(new Error("legacy broker rejected"), {
      code: "EPIPE",
    });
    callback(error);
  }
}

class FakeTerminalPipe extends Duplex {
  readonly writes: Buffer[] = [];
  readonly #bindingHash: string;
  readonly #gap: boolean;
  #started = false;
  #resumed = false;

  constructor(bindingHash: string, gap = false) {
    super();
    this.#bindingHash = bindingHash;
    this.#gap = gap;
  }

  _read(): void {}

  _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const owned = Buffer.from(chunk);
    this.writes.push(owned);
    callback();
    if (
      !this.#started &&
      owned.byteLength >= 48 &&
      owned.toString("ascii", 0, 4) === "ARTM" &&
      owned.readUInt8(5) === 2
    ) {
      this.#started = true;
      void this.emitStart();
    } else if (
      this.#started &&
      !this.#resumed &&
      owned.byteLength >= 48 &&
      owned.toString("ascii", 0, 4) === "ARTM" &&
      owned.readUInt8(5) === 7
    ) {
      this.#resumed = true;
      void this.emitRunning();
    } else if (
      this.#resumed &&
      owned.byteLength >= 48 &&
      owned.toString("ascii", 0, 4) === "ARTM" &&
      owned.readUInt8(5) === 6
    ) {
      void this.emitExit();
    }
  }

  async emitStart(): Promise<void> {
    const frame = await wireFrame(
      "process-start",
      0,
      this.#bindingHash,
      startPayload(),
    );
    this.push(Buffer.from(frame));
    frame.fill(0);
  }

  async emitRunning(): Promise<void> {
    const frames = [
      await wireFrame(
        "resumed",
        0,
        this.#bindingHash,
        Buffer.from(CONTROLLER_ID, "hex"),
      ),
      await wireFrame(
        "output",
        this.#gap ? 1 : 0,
        this.#bindingHash,
        Buffer.from("PowerShell ready\r\n", "utf8"),
      ),
    ];
    const combined = Buffer.concat(frames);
    this.push(Buffer.from(combined.subarray(0, 19)));
    this.push(Buffer.from(combined.subarray(19)));
    for (const frame of frames) frame.fill(0);
    combined.fill(0);
  }

  async emitExit(): Promise<void> {
    const frames = [
      await wireFrame(
        "output-close",
        1,
        this.#bindingHash,
      ),
      await wireFrame(
        "process-exit",
        0,
        this.#bindingHash,
        exitPayload(),
      ),
    ];
    this.push(Buffer.concat(frames));
    for (const frame of frames) frame.fill(0);
  }

  dispose(): void {
    for (const value of this.writes) value.fill(0);
  }
}

async function wireFrame(
  kind: WindowsBrokerTerminalFrameKind,
  sequence: number,
  bindingHash: string,
  payload?: Buffer,
): Promise<Buffer> {
  const owned = encodeOwnedWindowsBrokerTerminalFrame({
    kind,
    sequence,
    launchBindingHash: bindingHash,
    payload,
  });
  let result = Buffer.alloc(0);
  await owned.writeAndDispose((frame) => {
    result = Buffer.from(frame);
  });
  return result;
}

function startPayload(): Buffer {
  const payload = Buffer.alloc(80);
  payload.writeUInt32LE(4242, 0);
  payload.writeBigUInt64LE(123456789n, 8);
  Buffer.from(CONTROLLER_ID, "hex").copy(payload, 16);
  Buffer.from(ARM_NONCE, "hex").copy(payload, 48);
  return payload;
}

function exitPayload(): Buffer {
  const payload = Buffer.alloc(48);
  payload.writeUInt32LE(0x41524933, 0);
  payload.writeUInt32LE(1, 4);
  payload.writeUInt32LE(0, 8);
  Buffer.from(CONTROLLER_ID, "hex").copy(payload, 16);
  return payload;
}

function transferFixture() {
  const canonicalWorkspace = "C:\\Ari\\workspaces\\project-one";
  return {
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
    workspace: {
      terminalSessionId: "terminal-one",
      generation: 1,
      workspaceBindingId: "workspace-one",
      workspaceBindingRevision: 7,
      canonicalWorkspace,
      canonicalWorkspaceHash: createHash("sha256")
        .update(canonicalWorkspace)
        .digest("hex"),
      canonicalWorkspaceByteCount: Buffer.byteLength(
        canonicalWorkspace,
      ),
    },
    launchNonceHash: "a".repeat(64),
  };
}
