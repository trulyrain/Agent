import { describe, expect, it } from "vitest";

import {
  decodeOwnedWindowsBrokerDataFrame,
  encodeOwnedWindowsBrokerDataFrame,
  sealWindowsBrokerLaunchBinding,
  WINDOWS_BROKER_DATA_HEADER_BYTES,
  WINDOWS_BROKER_MAX_DATA_PAYLOAD_BYTES,
  WindowsBrokerDataProtocolError,
  WindowsBrokerDataSequenceGate,
  windowsBrokerLaunchBindingSchema,
} from "./windows-broker-launch-v2";

const HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);

describe("Windows Runtime Broker launch/data protocol v2 candidate", () => {
  it("seals only safe launch provenance and rejects launch smuggling", () => {
    const binding = launchBinding();
    expect(windowsBrokerLaunchBindingSchema.parse(binding)).toEqual(binding);
    expect(JSON.stringify(binding)).not.toContain("workspace\\private");

    for (const forbidden of [
      { executable: "C:\\untrusted.exe" },
      { argv: ["secret"] },
      { environment: { TOKEN: "secret" } },
      { prompt: "secret" },
      { workspacePath: "C:\\workspace\\private" },
    ]) {
      expect(
        windowsBrokerLaunchBindingSchema.safeParse({
          ...binding,
          ...forbidden,
        }).success,
      ).toBe(false);
    }
  });

  it("round-trips an owned stdin frame and zeroizes it after write", async () => {
    const encoded = encodeOwnedWindowsBrokerDataFrame({
      kind: "stdin",
      sequence: 0,
      launchBindingHash: HASH,
      payload: Buffer.from("private prompt", "utf8"),
    });
    let transferred: Buffer | undefined;
    await encoded.writeAndDispose((frame) => {
      transferred = frame;
      expect(frame.subarray(WINDOWS_BROKER_DATA_HEADER_BYTES).toString("utf8"))
        .toBe("private prompt");
    });
    expect(transferred).toBeDefined();
    expect(transferred?.every((byte) => byte === 0)).toBe(true);
    expect(JSON.stringify(encoded)).toBe("{}");
  });

  it("decodes an owned workspace frame and zeroizes after consumption", async () => {
    const encoded = encodeOwnedWindowsBrokerDataFrame({
      kind: "workspace-path",
      sequence: 0,
      launchBindingHash: HASH,
      payload: Buffer.from("C:\\workspace\\private", "utf8"),
    });
    let wire: Buffer | undefined;
    await encoded.writeAndDispose((frame) => {
      wire = Buffer.from(frame);
    });
    const decoded = decodeOwnedWindowsBrokerDataFrame(wire!, {
      direction: "host-to-broker",
      launchBindingHash: HASH,
    });
    let ownedPayload: Buffer | undefined;
    const value = await decoded.consumeAndDispose((payload) => {
      ownedPayload = payload;
      return payload.toString("utf8");
    });
    expect(value).toBe("C:\\workspace\\private");
    expect(ownedPayload?.every((byte) => byte === 0)).toBe(true);
  });

  it("zeroizes rejected frames and rejects wrong binding/direction/size", async () => {
    const encoded = encodeOwnedWindowsBrokerDataFrame({
      kind: "stdout",
      sequence: 0,
      launchBindingHash: HASH,
      payload: Buffer.from("result"),
    });
    let wrongDirection: Buffer | undefined;
    await encoded.writeAndDispose((frame) => {
      wrongDirection = Buffer.from(frame);
    });
    expect(() =>
      decodeOwnedWindowsBrokerDataFrame(wrongDirection!, {
        direction: "host-to-broker",
        launchBindingHash: HASH,
      }),
    ).toThrow(expectCode("data_frame_direction_invalid"));
    expect(wrongDirection?.every((byte) => byte === 0)).toBe(true);

    const bindingFrame = await wireFrame("stdin", Buffer.from("secret"));
    expect(() =>
      decodeOwnedWindowsBrokerDataFrame(bindingFrame, {
        direction: "host-to-broker",
        launchBindingHash: OTHER_HASH,
      }),
    ).toThrow(expectCode("data_frame_binding_mismatch"));
    expect(bindingFrame.every((byte) => byte === 0)).toBe(true);

    expect(() =>
      encodeOwnedWindowsBrokerDataFrame({
        kind: "stdin",
        sequence: 0,
        launchBindingHash: HASH,
        payload: Buffer.alloc(WINDOWS_BROKER_MAX_DATA_PAYLOAD_BYTES + 1),
      }),
    ).toThrow(expectCode("data_frame_too_large"));
  });

  it("enforces independent ordered streams and terminal close", async () => {
    const gate = new WindowsBrokerDataSequenceGate("broker-to-host");
    const processStart = await decodedFrame("process-start", 0);
    const processResumed = await decodedFrame("runtime-resumed", 0);
    const stdout0 = await decodedFrame("stdout", 0);
    const stderr0 = await decodedFrame("stderr", 0);
    const stdoutClose = await decodedFrame("stdout-close", 1);
    gate.accept(processStart);
    gate.accept(processResumed);
    gate.accept(stdout0);
    gate.accept(stderr0);
    gate.accept(stdoutClose);

    const late = await decodedFrame("stdout", 2);
    expect(() => gate.accept(late)).toThrow(expectCode("data_stream_closed"));
    late.dispose();

    const gapGate = new WindowsBrokerDataSequenceGate("host-to-broker");
    const gap = await decodedFrame("stdin", 1, "host-to-broker");
    expect(() => gapGate.accept(gap)).toThrow(
      expectCode("data_frame_sequence_invalid"),
    );
    gap.dispose();
  });

  it("accepts one bound host exit acknowledgement with an exact controller id", async () => {
    const gate = new WindowsBrokerDataSequenceGate("host-to-broker");
    const acknowledgement = await decodedFrame(
      "runtime-exit-ack",
      0,
      "host-to-broker",
    );
    gate.accept(acknowledgement);
    acknowledgement.dispose();

    const duplicate = await decodedFrame(
      "runtime-exit-ack",
      0,
      "host-to-broker",
    );
    expect(() => gate.accept(duplicate)).toThrow(
      expectCode("data_frame_sequence_invalid"),
    );
    duplicate.dispose();

    expect(() =>
      encodeOwnedWindowsBrokerDataFrame({
        kind: "runtime-exit-ack",
        sequence: 0,
        launchBindingHash: HASH,
        payload: Buffer.alloc(31),
      }),
    ).toThrow(expectCode("data_frame_invalid"));
  });
});

function launchBinding() {
  return sealWindowsBrokerLaunchBinding({
    schemaVersion: 1,
    protocolVersion: 2,
    sessionId: "session-1",
    generation: 1,
    bundleId: "codex-0.144.4-win32-x64",
    bundleManifestHash: HASH,
    model: "gpt-5.6-terra",
    reasoning: "medium",
    toolGrant: ["web-search"],
    effectiveSandbox: "read-only",
    workspacePathHash: OTHER_HASH,
    workspacePathByteCount: 20,
    promptHash: HASH,
    promptByteCount: 20,
    launchNonceHash: HASH,
  });
}

async function wireFrame(
  kind: "stdin" | "stdout",
  payload: Buffer,
): Promise<Buffer> {
  const encoded = encodeOwnedWindowsBrokerDataFrame({
    kind,
    sequence: 0,
    launchBindingHash: HASH,
    payload,
  });
  let wire = Buffer.alloc(0);
  await encoded.writeAndDispose((frame) => {
    wire = Buffer.from(frame);
  });
  return wire;
}

async function decodedFrame(
  kind:
    | "stdin"
    | "stdout"
    | "stderr"
    | "stdout-close"
    | "process-start"
    | "runtime-resumed"
    | "runtime-exit-ack",
  sequence: number,
  direction: "host-to-broker" | "broker-to-host" = "broker-to-host",
) {
  const encoded = encodeOwnedWindowsBrokerDataFrame({
    kind,
    sequence,
    launchBindingHash: HASH,
    payload:
      kind.endsWith("-close")
        ? undefined
        : kind === "process-start"
          ? Buffer.alloc(80, 1)
          : kind === "runtime-resumed"
            ? Buffer.alloc(32, 1)
          : kind === "runtime-exit-ack"
            ? Buffer.alloc(32, 2)
          : Buffer.from("chunk"),
  });
  let wire = Buffer.alloc(0);
  await encoded.writeAndDispose((frame) => {
    wire = Buffer.from(frame);
  });
  return decodeOwnedWindowsBrokerDataFrame(wire, {
    direction,
    launchBindingHash: HASH,
  });
}

function expectCode(code: string) {
  return expect.objectContaining({
    name: "WindowsBrokerDataProtocolError",
    code,
  }) as unknown as WindowsBrokerDataProtocolError;
}
