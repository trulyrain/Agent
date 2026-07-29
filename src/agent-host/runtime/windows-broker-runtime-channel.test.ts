import { createHash } from "node:crypto";
import { Duplex } from "node:stream";

import { describe, expect, it } from "vitest";

import { sha256 } from "../canonical";
import type {
  RuntimeCanonicalWorkspaceProof,
  SafeRuntimeLaunchSpec,
} from "./supervisor";
import {
  encodeOwnedWindowsBrokerDataFrame,
  type WindowsBrokerDataFrameKind,
} from "./windows-broker-launch-v2";
import {
  encodeRuntimeControl,
  runWindowsBrokerRuntime,
  WindowsBrokerRuntimeChannelError,
} from "./windows-broker-runtime-channel";
import { WindowsBrokerRuntimeTransfer } from "./windows-broker-runtime-transfer";

describe("Windows Broker runtime channel", () => {
  it("keeps raw input out of control metadata and consumes framed output", async () => {
    const prompt = Buffer.from("private prompt only on stdin", "utf8");
    const workspace = "E:\\managed\\workspace";
    const transfer = WindowsBrokerRuntimeTransfer.create(
      fixture(prompt, workspace),
    );
    const control = encodeRuntimeControl(transfer.binding);
    expect(control.byteLength).toBe(832);
    expect(control.includes(prompt)).toBe(false);
    expect(control.includes(Buffer.from(workspace, "utf8"))).toBe(false);
    control.fill(0);

    const fake = new FakeRuntimePipe(
      transfer.binding.launchBindingHash,
      "normal",
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    const result = await runWindowsBrokerRuntime({
      transfer,
      signal: new AbortController().signal,
      open: () => fake,
      onStdout: (chunk) => {
        stdout.push(chunk.toString("utf8"));
      },
      onStderr: (chunk) => {
        stderr.push(chunk.toString("utf8"));
      },
      onStarted: () => "d".repeat(64),
      onResumed: () => undefined,
    });

    expect(result).toEqual({
      processId: 4242,
      processCreationFileTime: "123456789",
      controllerId: "e".repeat(64),
      exitCode: 0,
      terminatedByBroker: false,
    });
    expect(stdout).toEqual(['{"type":"turn.completed"}\n']);
    expect(stderr).toEqual(["diagnostic\n"]);
    expect(fake.writes[0]?.toString("ascii")).toBe("ARI2RUN00");
    expect(fake.writes.some((value) => value.includes(prompt))).toBe(true);
    expect(
      fake.writes.some(
        (value) =>
          value.byteLength === 80 &&
          value.toString("ascii", 0, 4) === "ARI2" &&
          value.readUInt8(5) === 14 &&
          value.subarray(48).toString("hex") === "e".repeat(64),
      ),
    ).toBe(true);
    prompt.fill(0);
    fake.dispose();
  });

  it("destroys the authenticated channel when cancellation is requested", async () => {
    const prompt = Buffer.from("cancel me", "utf8");
    const transfer = WindowsBrokerRuntimeTransfer.create(
      fixture(prompt, "E:\\managed\\workspace"),
    );
    const fake = new FakeRuntimePipe(
      transfer.binding.launchBindingHash,
      "cancel",
    );
    const controller = new AbortController();
    const running = runWindowsBrokerRuntime({
      transfer,
      signal: controller.signal,
      open: () => fake,
      onStdout: () => undefined,
      onStderr: () => undefined,
      onStarted: () => "d".repeat(64),
      onResumed: () => undefined,
    });
    controller.abort();
    await expect(running).resolves.toEqual({
      processId: 4242,
      processCreationFileTime: "123456789",
      controllerId: "e".repeat(64),
      exitCode: 0x41524932,
      terminatedByBroker: true,
    });
    expect(fake.destroyed).toBe(true);
    expect(
      fake.writes.some(
        (value) =>
          value.byteLength === 80 &&
          value.readUInt8(5) === 14,
      ),
    ).toBe(true);
    prompt.fill(0);
    fake.dispose();
  });

  it("contains a late named-pipe error after an authenticated pre-spawn rejection", async () => {
    const prompt = Buffer.from("reject before process creation", "utf8");
    const transfer = WindowsBrokerRuntimeTransfer.create(
      fixture(prompt, "E:\\managed\\workspace"),
    );
    const fake = new FakeRuntimePipe(
      transfer.binding.launchBindingHash,
      "reject",
    );

    await expect(
      runWindowsBrokerRuntime({
        transfer,
        signal: new AbortController().signal,
        open: () => fake,
        onStdout: () => undefined,
        onStderr: () => undefined,
        onStarted: () => "d".repeat(64),
        onResumed: () => undefined,
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<WindowsBrokerRuntimeChannelError>>({
        code: "runtime_channel_rejected",
        failureStage: 2,
      }),
    );

    expect(() =>
      fake.emit("error", new Error("late named-pipe reset")),
    ).not.toThrow();
    prompt.fill(0);
    fake.dispose();
  });
});

class FakeRuntimePipe extends Duplex {
  readonly writes: Buffer[] = [];
  readonly #bindingHash: string;
  readonly #mode: "normal" | "cancel" | "reject";
  #responseStarted = false;
  #startPromise: Promise<void> = Promise.resolve();

  constructor(
    bindingHash: string,
    mode: "normal" | "cancel" | "reject",
  ) {
    super();
    this.#bindingHash = bindingHash;
    this.#mode = mode;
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
      !this.#responseStarted &&
      owned.byteLength >= 48 &&
      owned.toString("ascii", 0, 4) === "ARI2" &&
      owned.readUInt8(5) === 3
    ) {
      this.#responseStarted = true;
      this.#startPromise =
        this.#mode === "reject"
          ? this.emitRejection()
          : this.emitStart();
    } else if (
      this.#responseStarted &&
      owned.byteLength >= 48 &&
      owned.toString("ascii", 0, 4) === "ARI2" &&
      ((this.#mode === "normal" && owned.readUInt8(5) === 11) ||
        (this.#mode === "cancel" && owned.readUInt8(5) === 10))
    ) {
      void this.#startPromise.then(() =>
        this.emitResponse(this.#mode === "cancel"),
      );
    }
  }

  async emitStart(): Promise<void> {
    const start = await wireFrame(
      "process-start",
      0,
      this.#bindingHash,
      startPayload(4242, 123456789n),
    );
    this.push(Buffer.from(start));
    start.fill(0);
  }

  async emitResponse(terminated: boolean): Promise<void> {
    const frames = [
      ...(terminated
        ? [
            await wireFrame(
              "stdout-close",
              0,
              this.#bindingHash,
            ),
            await wireFrame(
              "stderr-close",
              0,
              this.#bindingHash,
            ),
          ]
        : [
            await wireFrame(
              "runtime-resumed",
              0,
              this.#bindingHash,
              Buffer.from("e".repeat(64), "hex"),
            ),
            await wireFrame(
              "stdout",
              0,
              this.#bindingHash,
              Buffer.from('{"type":"turn.completed"}\n'),
            ),
            await wireFrame(
              "stdout-close",
              1,
              this.#bindingHash,
            ),
            await wireFrame(
              "stderr",
              0,
              this.#bindingHash,
              Buffer.from("diagnostic\n"),
            ),
            await wireFrame(
              "stderr-close",
              1,
              this.#bindingHash,
            ),
          ]),
      await wireFrame(
        "process-exit",
        0,
        this.#bindingHash,
        exitPayload(terminated ? 0x41524932 : 0, terminated),
      ),
    ];
    const combined = Buffer.concat(frames);
    this.push(Buffer.from(combined.subarray(0, 31)));
    this.push(Buffer.from(combined.subarray(31)));
    for (const frame of frames) frame.fill(0);
    combined.fill(0);
  }

  async emitRejection(): Promise<void> {
    const failure = Buffer.alloc(8);
    failure.writeUInt32LE(2, 0);
    failure.writeUInt32LE(5, 4);
    const frame = await wireFrame(
      "runtime-error",
      0,
      this.#bindingHash,
      failure,
    );
    failure.fill(0);
    this.push(Buffer.from(frame));
    frame.fill(0);
  }

  dispose(): void {
    for (const value of this.writes) value.fill(0);
  }
}

async function wireFrame(
  kind: WindowsBrokerDataFrameKind,
  sequence: number,
  bindingHash: string,
  payload?: Buffer,
): Promise<Buffer> {
  const owned = encodeOwnedWindowsBrokerDataFrame({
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

function exitPayload(exitCode: number, terminated: boolean): Buffer {
  const value = Buffer.alloc(8);
  value.writeUInt32LE(exitCode, 0);
  value.writeUInt32LE(terminated ? 1 : 0, 4);
  return value;
}

function startPayload(processId: number, creationFileTime: bigint): Buffer {
  const value = Buffer.alloc(80);
  value.writeUInt32LE(processId, 0);
  value.writeBigUInt64LE(creationFileTime, 8);
  Buffer.from("e".repeat(64), "hex").copy(value, 16);
  Buffer.from("f".repeat(64), "hex").copy(value, 48);
  return value;
}

function fixture(
  prompt: Buffer,
  canonicalWorkspace: string,
): {
  launch: SafeRuntimeLaunchSpec;
  workspace: RuntimeCanonicalWorkspaceProof;
  promptBytes: Buffer;
  bundleId: string;
  bundleManifestHash: string;
  launchNonceHash: string;
} {
  const sessionId = "runtime-channel-1";
  const generation = 1;
  return {
    launch: {
      sessionId,
      generation,
      runtimeKind: "codex-cli",
      runtimeProfileId: "runtime-codex",
      runtimeProfileRevision: 1,
      modelProfileId: "model-terra",
      modelProfileRevision: 1,
      workspaceBindingId: "workspace-binding",
      permissionPolicyId: "permission-read-only",
      permissionPolicyHash: "a".repeat(64),
      effectiveSandbox: "read-only",
      requestedModel: "gpt-5.6-terra",
      resolvedModel: "gpt-5.6-terra",
      requestedReasoning: "low",
      resolvedReasoning: "low",
      promptHash: createHash("sha256").update(prompt).digest("hex"),
      promptByteCount: prompt.byteLength,
    },
    workspace: {
      sessionId,
      generation,
      canonicalWorkspace,
      canonicalWorkspaceHash: sha256(canonicalWorkspace),
      canonicalWorkspaceByteCount: Buffer.byteLength(
        canonicalWorkspace,
        "utf8",
      ),
    },
    promptBytes: prompt,
    bundleId: "codex-0.144.4-win32-x64",
    bundleManifestHash:
      "69705b93481ba500f73bda91c504d718008c30044ce23bf5f08fc982999114e3",
    launchNonceHash: "c".repeat(64),
  };
}
