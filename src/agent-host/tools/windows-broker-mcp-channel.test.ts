import { createHash } from "node:crypto";
import { Duplex } from "node:stream";

import { describe, expect, it } from "vitest";

import { payloadHash } from "../canonical";
import {
  encodeCredentialBlock,
  encodeWindowsBrokerMcpControl,
  WINDOWS_BROKER_MCP_CONTROL_BYTES,
  WindowsBrokerMcpPipeTransport,
} from "./windows-broker-mcp-channel";
import {
  encodeOwnedWindowsBrokerMcpFrame,
  sealWindowsBrokerMcpLaunchBinding,
  type WindowsBrokerMcpLaunchBinding,
} from "./windows-broker-mcp-protocol";

describe("AC-09 Windows Broker MCP production channel", () => {
  it("encodes only fixed provenance in the control and keeps credentials in owned blocks", () => {
    const binding = fixtureBinding();
    const control = encodeWindowsBrokerMcpControl(binding);
    expect(control).toHaveLength(WINDOWS_BROKER_MCP_CONTROL_BYTES);
    expect(control.toString("ascii", 0, 8)).toBe("ARIMCP1\0");
    expect(control.includes(Buffer.from(binding.commandRef))).toBe(true);
    expect(control.includes(Buffer.from("secret-canary"))).toBe(false);
    const block = encodeCredentialBlock("credential-slot:api-key", Buffer.from("secret-canary"));
    expect(block.readUInt16BE(0)).toBe(Buffer.byteLength("credential-slot:api-key"));
    expect(block.subarray(8).includes(Buffer.from("secret-canary"))).toBe(true);
    control.fill(0);
    block.fill(0);
  });

  it("round-trips stdio and performs a bounded cancel plus exit acknowledgement", async () => {
    const binding = fixtureBinding();
    const broker = new ScriptedMcpBroker(binding);
    const transport = new WindowsBrokerMcpPipeTransport({ open: () => broker, startTimeoutMs: 1_000 });
    const abort = new AbortController();
    const session = await transport.open({
      command: { commandRef: binding.commandRef, bundleId: binding.bundleId, bundleManifestHash: binding.bundleManifestHash, protocolVersion: "2025-06-18", enabled: true },
      runtime: {} as never,
      binding,
      launchNonce: Buffer.alloc(32, 7),
      credentials: new Map(),
      signal: abort.signal,
    });
    await session.write(Buffer.from("safe request\n"));
    expect(Buffer.from((await session.read())!).toString("utf8")).toBe("safe response\n");
    await session.close();
    expect(broker.cancelObserved).toBe(true);
    expect(broker.exitAckObserved).toBe(true);
  });

  it("surfaces only bounded Broker failure diagnostics and disposes the frame", async () => {
    const binding = fixtureBinding();
    const broker = new ScriptedMcpBroker(binding, { stage: 125, win32Code: 5 });
    const transport = new WindowsBrokerMcpPipeTransport({ open: () => broker, startTimeoutMs: 1_000 });

    await expect(transport.open({
      command: { commandRef: binding.commandRef, bundleId: binding.bundleId, bundleManifestHash: binding.bundleManifestHash, protocolVersion: "2025-06-18", enabled: true },
      runtime: {} as never,
      binding,
      launchNonce: Buffer.alloc(32, 7),
      credentials: new Map(),
      signal: new AbortController().signal,
    })).rejects.toMatchObject({
      code: "mcp_channel_rejected",
      failureStage: 125,
      win32Code: 5,
    });
  });
});

class ScriptedMcpBroker extends Duplex {
  cancelObserved = false;
  exitAckObserved = false;
  readonly #binding: WindowsBrokerMcpLaunchBinding;

  constructor(
    binding: WindowsBrokerMcpLaunchBinding,
    private readonly failure?: { stage: number; win32Code: number },
  ) {
    super();
    this.#binding = binding;
  }

  _read(): void {}

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    try {
      if (chunk.toString("ascii", 0, 4) !== "AMCP") { callback(); return; }
      const kind = chunk.readUInt8(5);
      if (kind === 14) {
        if (this.failure) {
          const failure = Buffer.alloc(8);
          failure.writeUInt32LE(this.failure.stage, 0);
          failure.writeUInt32LE(this.failure.win32Code, 4);
          void this.emitFrame("runtime-error", 0, failure);
          failure.fill(0);
          callback();
          return;
        }
        const start = Buffer.alloc(80);
        start.writeUInt32LE(4242, 0);
        start.fill(9, 16, 48);
        void this.emitFrame("process-start", 0, start);
        start.fill(0);
      } else if (kind === 3) {
        void this.emitFrame("stdout", 0, Buffer.from("safe response\n"));
      } else if (kind === 11) {
        this.cancelObserved = true;
        void this.emitFrame("stdout-close", 1);
        void this.emitFrame("stderr-close", 0);
        void this.emitFrame("process-exit", 0, Buffer.alloc(8));
      } else if (kind === 13) {
        this.exitAckObserved = true;
      }
      callback();
    } catch (error) { callback(error as Error); }
  }

  private async emitFrame(kind: Parameters<typeof encodeOwnedWindowsBrokerMcpFrame>[0]["kind"], sequence: number, payload?: Buffer): Promise<void> {
    const frame = encodeOwnedWindowsBrokerMcpFrame({ kind, sequence, launchBindingHash: this.#binding.launchBindingHash, ...(payload ? { payload } : {}) });
    await frame.writeAndDispose((bytes) => { this.push(Buffer.from(bytes)); });
  }
}

function fixtureBinding(): WindowsBrokerMcpLaunchBinding {
  const launchNonce = Buffer.alloc(32, 7);
  return sealWindowsBrokerMcpLaunchBinding({
    schemaVersion: 1,
    protocolVersion: 1,
    purpose: "invoke",
    invocationId: "invocation:mcp:test",
    attemptGeneration: 1,
    commandRef: "server-command:mcp:docs",
    commandCatalogId: "catalog:mcp",
    commandCatalogRevision: 1,
    bundleId: "mcp-docs-1.0.0-win32-x64",
    bundleManifestHash: "a".repeat(64),
    toolId: "mcp:docs",
    capabilityRegistryRevision: 1,
    configurationRevision: 1,
    runtimeRevision: 1,
    policyHash: "b".repeat(64),
    workspaceAccess: "none",
    workspacePathHash: null,
    workspacePathByteCount: 0,
    inputHash: payloadHash({ query: "safe" }),
    inputByteCount: 16,
    credentialSlotSetHash: payloadHash([]),
    credentialCount: 0,
    launchNonceHash: createHash("sha256").update(launchNonce).digest("hex"),
  });
}
