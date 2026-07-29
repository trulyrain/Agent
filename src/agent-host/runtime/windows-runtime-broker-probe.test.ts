import { Duplex } from "node:stream";

import { describe, expect, it } from "vitest";

import {
  probeInstalledWindowsRuntimeBroker,
  WINDOWS_RUNTIME_BROKER_PIPE,
  WindowsRuntimeBrokerProbeError,
} from "./windows-runtime-broker-probe";

const CLIENT_PID = 4242;

describe("installed Windows Runtime Broker boundary probe", () => {
  it("accepts the exact authenticated binary receipt across partial reads", async () => {
    let openedPath = "";
    const receipt = await probeInstalledWindowsRuntimeBroker({
      expectedClientProcessId: CLIENT_PID,
      open: (pipePath) => {
        openedPath = pipePath;
        return new ProbeDuplex(validReceipt(), 7);
      },
    });

    expect(openedPath).toBe(WINDOWS_RUNTIME_BROKER_PIPE);
    expect(receipt).toMatchObject({
      schemaVersion: 1,
      serviceBoundaryReady: true,
      clientProcessVerified: true,
      restrictedClientToken: true,
      restrictedClientLaunch: true,
      brokerProcessId: 1234,
      clientProcessId: CLIENT_PID,
      runtimeLaunchEnabled: false,
      productionReady: false,
    });
  });

  it("takes ownership of a native addon receipt and zeroes its source buffer", async () => {
    const native = validReceipt();
    const receipt = await probeInstalledWindowsRuntimeBroker({
      expectedClientProcessId: CLIENT_PID,
      nativeProbe: () => native,
    });

    expect(receipt.serviceBoundaryReady).toBe(true);
    expect(native.equals(Buffer.alloc(native.byteLength))).toBe(true);
  });

  it.each([
    ["bad magic", (frame: Buffer) => frame.write("BADMAGIC", 0, "ascii")],
    ["wrong client", (frame: Buffer) => frame.writeUInt32LE(7, 20)],
    ["missing flag", (frame: Buffer) => frame.writeUInt32LE(0x1e, 12)],
    ["failure stage", (frame: Buffer) => frame.writeUInt32LE(2, 40)],
    ["nonzero padding", (frame: Buffer) => frame.writeUInt32LE(1, 44)],
  ])("rejects %s", async (_label, mutate) => {
    const frame = validReceipt();
    mutate(frame);
    await expect(
      probeInstalledWindowsRuntimeBroker({
        expectedClientProcessId: CLIENT_PID,
        open: () => new ProbeDuplex(frame),
      }),
    ).rejects.toMatchObject({ code: "probe_invalid" });
  });

  it("rejects truncated and timed-out receipts with fixed errors", async () => {
    await expect(
      probeInstalledWindowsRuntimeBroker({
        expectedClientProcessId: CLIENT_PID,
        open: () => new ProbeDuplex(validReceipt().subarray(0, 20)),
      }),
    ).rejects.toMatchObject({ code: "probe_truncated" });
    await expect(
      probeInstalledWindowsRuntimeBroker({
        timeoutMs: 5,
        expectedClientProcessId: CLIENT_PID,
        open: () => new SilentDuplex(),
      }),
    ).rejects.toBeInstanceOf(WindowsRuntimeBrokerProbeError);
  });

  it("rejects simultaneous transports before opening either one", async () => {
    let called = false;
    await expect(
      probeInstalledWindowsRuntimeBroker({
        expectedClientProcessId: CLIENT_PID,
        open: () => {
          called = true;
          return new SilentDuplex();
        },
        nativeProbe: () => {
          called = true;
          return validReceipt();
        },
      }),
    ).rejects.toMatchObject({ code: "probe_invalid" });
    expect(called).toBe(false);
  });
});

class ProbeDuplex extends Duplex {
  readonly #receipt: Buffer;
  readonly #chunkSize: number;

  constructor(receipt: Buffer, chunkSize = receipt.byteLength) {
    super();
    this.#receipt = Buffer.from(receipt);
    this.#chunkSize = chunkSize;
  }

  _read(): void {}

  _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (chunk.toString("ascii") !== "ARI2PROBE") {
      callback(new Error("invalid request"));
      return;
    }
    for (let offset = 0; offset < this.#receipt.byteLength; offset += this.#chunkSize) {
      this.push(this.#receipt.subarray(offset, offset + this.#chunkSize));
    }
    this.push(null);
    callback();
  }
}

class SilentDuplex extends Duplex {
  _read(): void {}
  _write(
    _chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    callback();
  }
}

function validReceipt(): Buffer {
  const frame = Buffer.alloc(48);
  frame.write("ARIPROBE", 0, "ascii");
  frame.writeUInt32LE(5, 8);
  frame.writeUInt32LE(0x7f, 12);
  frame.writeUInt32LE(1234, 16);
  frame.writeUInt32LE(CLIENT_PID, 20);
  frame.writeBigUInt64LE(100n, 24);
  frame.writeBigUInt64LE(200n, 32);
  frame.writeUInt32LE(0, 40);
  frame.writeUInt32LE(0, 44);
  return frame;
}
