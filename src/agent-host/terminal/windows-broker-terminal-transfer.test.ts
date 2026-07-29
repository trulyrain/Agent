import { createHash } from "node:crypto";
import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import {
  decodeOwnedWindowsBrokerTerminalFrame,
  encodeOwnedWindowsBrokerTerminalFrame,
  encodeWindowsBrokerTerminalControl,
  WINDOWS_BROKER_TERMINAL_CONTROL_BYTES,
  WindowsBrokerTerminalLaunchTransfer,
} from "./windows-broker-terminal-transfer";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

describe("Windows Broker terminal launch transfer", () => {
  it("encodes the fixed control ABI and keeps the absolute path out of metadata", async () => {
    const fixture = transferFixture();
    const transfer = WindowsBrokerTerminalLaunchTransfer.create(
      fixture,
    );
    const control = encodeWindowsBrokerTerminalControl(
      transfer.binding,
    );
    const frames: Buffer[] = [];
    try {
      expect(control.byteLength).toBe(
        WINDOWS_BROKER_TERMINAL_CONTROL_BYTES,
      );
      expect(control.toString("ascii", 0, 8)).toBe("ARITRM1\0");
      expect(control.readUInt32LE(8)).toBe(1);
      expect(control.readUInt32LE(16)).toBe(7);
      expect(control.readUInt32LE(20)).toBe(120);
      expect(control.readUInt32LE(24)).toBe(36);
      expect(control.toString("ascii", 168, 180)).toContain(
        "terminal-one",
      );
      expect(JSON.stringify(transfer)).not.toContain(
        fixture.workspace.canonicalWorkspace,
      );
      expect(inspect(transfer)).not.toContain(
        fixture.workspace.canonicalWorkspace,
      );

      await transfer.writeAndDispose((frame) => {
        frames.push(Buffer.from(frame));
      });
      expect(frames).toHaveLength(2);
      const workspace = decodeOwnedWindowsBrokerTerminalFrame(
        frames[0]!,
        {
          direction: "host-to-broker",
          launchBindingHash: transfer.binding.launchBindingHash,
        },
      );
      await expect(
        workspace.consumeAndDispose((payload) =>
          payload.toString("utf8"),
        ),
      ).resolves.toBe(fixture.workspace.canonicalWorkspace);
      const cwd = decodeOwnedWindowsBrokerTerminalFrame(frames[1]!, {
        direction: "host-to-broker",
        launchBindingHash: transfer.binding.launchBindingHash,
      });
      await expect(
        cwd.consumeAndDispose((payload) => payload.toString("utf8")),
      ).resolves.toBe(".");
      await expect(
        transfer.writeAndDispose(() => undefined),
      ).rejects.toMatchObject({
        code: "terminal_transfer_consumed",
      });
    } finally {
      control.fill(0);
      for (const frame of frames) frame.fill(0);
      transfer.dispose();
    }
  });

  it("rejects workspace revision, hash, and launch identity drift", () => {
    const fixture = transferFixture();
    expect(() =>
      WindowsBrokerTerminalLaunchTransfer.create({
        ...fixture,
        launch: {
          ...fixture.launch,
          workspaceBindingRevision: 8,
        },
      }),
    ).toThrow(/failed safely/u);
    expect(() =>
      WindowsBrokerTerminalLaunchTransfer.create({
        ...fixture,
        workspace: {
          ...fixture.workspace,
          canonicalWorkspaceHash: HASH_B,
        },
      }),
    ).toThrow(/failed safely/u);
  });

  it("binds every live frame to direction, size and launch hash", async () => {
    const output = Buffer.from("terminal-output", "utf8");
    const owned = encodeOwnedWindowsBrokerTerminalFrame({
      kind: "output",
      sequence: 3,
      launchBindingHash: HASH_A,
      payload: output,
    });
    let bytes: Buffer | undefined;
    await owned.writeAndDispose((frame) => {
      bytes = Buffer.from(frame);
    });
    expect(bytes).toBeDefined();
    expect(() =>
      decodeOwnedWindowsBrokerTerminalFrame(Buffer.from(bytes!), {
        direction: "host-to-broker",
        launchBindingHash: HASH_A,
      }),
    ).toThrow(/failed safely/u);
    expect(() =>
      decodeOwnedWindowsBrokerTerminalFrame(Buffer.from(bytes!), {
        direction: "broker-to-host",
        launchBindingHash: HASH_B,
      }),
    ).toThrow(/failed safely/u);
    const decoded = decodeOwnedWindowsBrokerTerminalFrame(bytes!, {
      direction: "broker-to-host",
      launchBindingHash: HASH_A,
    });
    await expect(
      decoded.consumeAndDispose((payload) => payload.toString("utf8")),
    ).resolves.toBe("terminal-output");
    output.fill(0);
  });
});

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
        .update(canonicalWorkspace, "utf8")
        .digest("hex"),
      canonicalWorkspaceByteCount: Buffer.byteLength(
        canonicalWorkspace,
        "utf8",
      ),
    },
    launchNonceHash: HASH_A,
  };
}
