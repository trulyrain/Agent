import { describe, expect, it } from "vitest";

import {
  createInstalledWindowsProcessIdentityClient,
  WindowsProcessIdentityError,
} from "./windows-process-identity";

const PID = 4242;
const CREATION = 134_307_320_032_661_355n;

describe("trusted Windows process identity client", () => {
  it("binds the authenticated Broker receipt PID to its creation FILETIME", () => {
    const source = receipt();
    const calls: Array<[number, bigint]> = [];
    const client = createInstalledWindowsProcessIdentityClient({
      expectedProcessId: PID,
      addon: {
        probeReceipt: () => source,
        processIdentityAlive(processId, creationFileTime) {
          calls.push([processId, creationFileTime]);
          return processId === PID && creationFileTime === CREATION;
        },
      },
    });

    const identity = client.current();
    expect(identity).toEqual({
      processId: PID,
      creationFileTime: CREATION.toString(),
    });
    expect(source.equals(Buffer.alloc(source.byteLength))).toBe(true);
    expect(client.isAlive(identity)).toBe(true);
    expect(calls).toEqual([[PID, CREATION]]);
  });

  it("treats a reused PID with a different creation time as not alive", () => {
    const client = createInstalledWindowsProcessIdentityClient({
      expectedProcessId: PID,
      addon: {
        probeReceipt: receipt,
        processIdentityAlive: (_processId, creationFileTime) =>
          creationFileTime === CREATION,
      },
    });

    expect(
      client.isAlive({
        processId: PID,
        creationFileTime: (CREATION - 1n).toString(),
      }),
    ).toBe(false);
  });

  it("fails closed for malformed receipts and native query failures", () => {
    const malformed = receipt();
    malformed.writeUInt32LE(PID + 1, 20);
    const badReceipt = createInstalledWindowsProcessIdentityClient({
      expectedProcessId: PID,
      addon: {
        probeReceipt: () => malformed,
        processIdentityAlive: () => false,
      },
    });
    expect(() => badReceipt.current()).toThrowError(
      WindowsProcessIdentityError,
    );

    const unavailable = createInstalledWindowsProcessIdentityClient({
      expectedProcessId: PID,
      addon: {
        probeReceipt: receipt,
        processIdentityAlive: () => {
          throw new Error("native failure details must not escape");
        },
      },
    });
    expect(() =>
      unavailable.isAlive({
        processId: PID,
        creationFileTime: CREATION.toString(),
      }),
    ).toThrowError(
      expect.objectContaining({ code: "process_identity_unavailable" }),
    );
  });
});

function receipt(): Buffer {
  const frame = Buffer.alloc(48);
  frame.write("ARIPROBE", 0, "ascii");
  frame.writeUInt32LE(5, 8);
  frame.writeUInt32LE(0x7f, 12);
  frame.writeUInt32LE(1234, 16);
  frame.writeUInt32LE(PID, 20);
  frame.writeBigUInt64LE(100n, 24);
  frame.writeBigUInt64LE(CREATION, 32);
  return frame;
}
