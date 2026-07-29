import { describe, expect, it } from "vitest";

import {
  createInstalledWindowsSyntheticControllerClient,
  parseWindowsSyntheticControllerReceipt,
  WindowsSyntheticControllerError,
  type WindowsSyntheticControllerOperation,
} from "./windows-runtime-broker-synthetic";

describe("Windows Runtime Broker synthetic controller receipts", () => {
  it("strictly parses the prepare, resume, and empty states", () => {
    const prepare = parseWindowsSyntheticControllerReceipt(
      receipt("prepare", "armed-suspended", 1),
      "prepare",
      222,
    );
    expect(prepare).toMatchObject({
      state: "armed-suspended",
      activeProcessCount: 1,
      runtimeLaunchEnabled: false,
      productionReady: false,
      realProviderCalls: 0,
    });
    expect(prepare.armNonce).toHaveLength(43);

    const running = parseWindowsSyntheticControllerReceipt(
      receipt("resume", "running", 2),
      "resume",
      222,
    );
    expect(running.armNonce).toBeNull();
    expect(running.emptyProof).toBeNull();

    const empty = parseWindowsSyntheticControllerReceipt(
      receipt("terminate", "empty", 4),
      "terminate",
      222,
    );
    expect(empty.activeProcessCount).toBe(0);
    expect(empty.emptyProof).toHaveLength(43);
  });

  it("rejects status errors, unknown flags, reserved bytes, and identity drift", () => {
    for (const mutate of [
      (frame: Buffer) => frame.writeUInt32LE(4, 16),
      (frame: Buffer) => frame.writeUInt32LE(0xff, 20),
      (frame: Buffer) => frame.writeUInt32LE(1, 172),
      (frame: Buffer) => frame.writeUInt32LE(999, 28),
    ]) {
      const frame = receipt("prepare", "armed-suspended", 1);
      mutate(frame);
      expect(() =>
        parseWindowsSyntheticControllerReceipt(frame, "prepare", 222),
      ).toThrowError(WindowsSyntheticControllerError);
    }
  });

  it("rejects mismatched operation and impossible state projections", () => {
    expect(() =>
      parseWindowsSyntheticControllerReceipt(
        receipt("resume", "running", 2),
        "prepare",
        222,
      ),
    ).toThrowError(WindowsSyntheticControllerError);
    const impossible = receipt("terminate", "empty", 4);
    impossible.writeUInt32LE(1, 44);
    expect(() =>
      parseWindowsSyntheticControllerReceipt(impossible, "terminate", 222),
    ).toThrowError(WindowsSyntheticControllerError);
  });

  it("zeroes copied addon frames and command capabilities", () => {
    const frames: Buffer[] = [];
    const controllerId = Buffer.alloc(32, 0x22).toString("base64url");
    const armNonce = Buffer.alloc(32, 0x33).toString("base64url");
    const addon = {
      prepareSyntheticReceipt() {
        const frame = receipt("prepare", "armed-suspended", 1);
        frames.push(frame);
        return frame;
      },
      resumeSyntheticReceipt(id: Buffer, nonce: Buffer, version: number) {
        expect(id.toString("base64url")).toBe(controllerId);
        expect(nonce.toString("base64url")).toBe(armNonce);
        expect(version).toBe(1);
        const frame = receipt("resume", "running", 2);
        frames.push(frame);
        return frame;
      },
      terminateSyntheticReceipt() {
        throw new Error("not used");
      },
      querySyntheticReceipt() {
        throw new Error("not used");
      },
      processIdentityAlive() {
        return false;
      },
    };
    const client = createInstalledWindowsSyntheticControllerClient({
      addon,
      expectedClientProcessId: 222,
    });
    client.prepare();
    client.resume({
      controllerId,
      armNonce,
      expectedControllerVersion: 1,
    });
    expect(frames.every((frame) => frame.every((byte) => byte === 0))).toBe(
      true,
    );
  });
});

function receipt(
  operation: WindowsSyntheticControllerOperation,
  state: "armed-suspended" | "running" | "terminating" | "empty",
  controllerVersion: number,
): Buffer {
  const frame = Buffer.alloc(192);
  frame.write("ARICTRL1", 0, "ascii");
  frame.writeUInt32LE(1, 8);
  frame.writeUInt32LE(
    { prepare: 1, resume: 2, terminate: 3, query: 4 }[operation],
    12,
  );
  frame.writeUInt32LE(0, 16);
  frame.writeUInt32LE(0x7f, 20);
  frame.writeUInt32LE(111, 24);
  frame.writeUInt32LE(222, 28);
  frame.writeUInt32LE(333, 32);
  frame.writeUInt32LE(
    {
      "armed-suspended": 1,
      running: 2,
      terminating: 3,
      empty: 4,
    }[state],
    36,
  );
  frame.writeUInt32LE(controllerVersion, 40);
  frame.writeUInt32LE(state === "empty" ? 0 : 1, 44);
  frame.writeBigUInt64LE(1n, 48);
  frame.writeBigUInt64LE(2n, 56);
  frame.writeBigUInt64LE(3n, 64);
  frame.fill(0x22, 72, 104);
  if (state === "armed-suspended") frame.fill(0x33, 104, 136);
  if (state === "empty") frame.fill(0x44, 136, 168);
  return frame;
}
