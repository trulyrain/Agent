import { describe, expect, it } from "vitest";

import {
  decodeOwnedWindowsBrokerMcpFrame,
  encodeOwnedWindowsBrokerMcpFrame,
  sealWindowsBrokerMcpLaunchBinding,
  WindowsBrokerMcpProtocolError,
  WindowsBrokerMcpSequenceGate,
  windowsBrokerMcpLaunchBindingSchema,
} from "./windows-broker-mcp-protocol";

const HASH = "a".repeat(64);

describe("AC-09 Windows Broker MCP protocol", () => {
  it("seals only server-owned command and exact invocation provenance", () => {
    const binding = sealWindowsBrokerMcpLaunchBinding(payload());
    expect(binding.launchBindingHash).toHaveLength(64);
    expect(windowsBrokerMcpLaunchBindingSchema.parse(binding)).toEqual(binding);
    expect(() => windowsBrokerMcpLaunchBindingSchema.parse({ ...binding, executable: "C:\\unsafe.exe" })).toThrow();
    expect(() => windowsBrokerMcpLaunchBindingSchema.parse({ ...binding, argv: ["--unsafe"] })).toThrow();
    expect(() => windowsBrokerMcpLaunchBindingSchema.parse({ ...binding, environment: { TOKEN: "secret" } })).toThrow();
    expect(() => windowsBrokerMcpLaunchBindingSchema.parse({ ...binding, runtimeRevision: 2 })).toThrow(/binding hash/iu);
  });

  it("requires a consistent read-only workspace hash and count", () => {
    expect(() => sealWindowsBrokerMcpLaunchBinding({ ...payload(), workspaceAccess: "read", workspacePathHash: null, workspacePathByteCount: 0 })).toThrow(/workspace binding/iu);
    expect(() => sealWindowsBrokerMcpLaunchBinding({ ...payload(), workspaceAccess: "none", workspacePathHash: HASH, workspacePathByteCount: 10 })).toThrow(/workspace binding/iu);
  });

  it("uses a distinct AMCP frame and zeroes rejected or consumed bytes", async () => {
    const binding = sealWindowsBrokerMcpLaunchBinding(payload());
    const owned = encodeOwnedWindowsBrokerMcpFrame({ kind: "stdin", sequence: 0, launchBindingHash: binding.launchBindingHash, payload: Buffer.from("safe\n") });
    let raw: Buffer | undefined;
    await owned.writeAndDispose((frame) => { raw = frame; expect(frame.toString("ascii", 0, 4)).toBe("AMCP"); });
    expect(raw?.every((byte) => byte === 0)).toBe(true);

    const wrong = Buffer.alloc(48);
    expect(() => decodeOwnedWindowsBrokerMcpFrame(wrong, { direction: "host-to-broker", launchBindingHash: binding.launchBindingHash })).toThrow(WindowsBrokerMcpProtocolError);
    expect(wrong.every((byte) => byte === 0)).toBe(true);
  });

  it("enforces direction, process lifecycle and per-stream ordering", () => {
    const binding = sealWindowsBrokerMcpLaunchBinding(payload());
    const host = new WindowsBrokerMcpSequenceGate("host-to-broker");
    const broker = new WindowsBrokerMcpSequenceGate("broker-to-host");
    const accept = (gate: WindowsBrokerMcpSequenceGate, direction: "host-to-broker" | "broker-to-host", kind: Parameters<typeof encodeOwnedWindowsBrokerMcpFrame>[0]["kind"], sequence: number, payload?: Buffer) => {
      const encoded = encodeOwnedWindowsBrokerMcpFrame({ kind, sequence, launchBindingHash: binding.launchBindingHash, payload });
      let wire!: Buffer;
      return encoded.writeAndDispose((frame) => { wire = Buffer.from(frame); }).then(() => {
        const decoded = decodeOwnedWindowsBrokerMcpFrame(wire, { direction, launchBindingHash: binding.launchBindingHash });
        try { gate.accept(decoded); } finally { decoded.dispose(); }
      });
    };
    return Promise.resolve()
      .then(() => accept(host, "host-to-broker", "stdin", 0, Buffer.from("{}\n")))
      .then(() => accept(host, "host-to-broker", "stdin-close", 1))
      .then(() => accept(broker, "broker-to-host", "process-start", 0, Buffer.alloc(80)))
      .then(() => accept(broker, "broker-to-host", "stdout", 0, Buffer.from("{}\n")))
      .then(() => accept(broker, "broker-to-host", "stdout-close", 1))
      .then(() => accept(broker, "broker-to-host", "stderr-close", 0))
      .then(() => accept(broker, "broker-to-host", "process-exit", 0, Buffer.alloc(8)))
      .then(async () => {
        await expect(accept(host, "broker-to-host", "stdout", 2, Buffer.from("bad"))).rejects.toMatchObject({
          code: "mcp_frame_direction_invalid",
        });
      });
  });
});

function payload() {
  return {
    schemaVersion: 1 as const,
    protocolVersion: 1 as const,
    purpose: "invoke" as const,
    invocationId: "tool-invocation:01",
    attemptGeneration: 1,
    commandRef: "server-command:mcp:docs",
    commandCatalogId: "catalog:mcp",
    commandCatalogRevision: 1,
    bundleId: "mcp-docs-1.0.0-win32-x64",
    bundleManifestHash: HASH,
    toolId: "mcp:docs",
    capabilityRegistryRevision: 1,
    configurationRevision: 1,
    runtimeRevision: 1,
    policyHash: "b".repeat(64),
    workspaceAccess: "none" as const,
    workspacePathHash: null,
    workspacePathByteCount: 0,
    inputHash: "c".repeat(64),
    inputByteCount: 10,
    credentialSlotSetHash: "d".repeat(64),
    credentialCount: 0,
    launchNonceHash: "e".repeat(64),
  };
}
