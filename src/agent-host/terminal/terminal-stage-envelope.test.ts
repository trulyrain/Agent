import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import {
  decodeTerminalStageEnvelope,
  encodeTerminalStageEnvelope,
} from "./terminal-stage-envelope";

describe("terminal stage envelope", () => {
  it("owns and zeroizes the private workspace path", () => {
    const launch = fixtureLaunch();
    const workspacePath =
      "C:\\Ari\\workspaces\\projects\\project-one";
    const wire = encodeTerminalStageEnvelope(
      launch,
      workspacePath,
    );
    const decoded = decodeTerminalStageEnvelope(wire);
    try {
      expect(decoded.workspacePath).toBe(workspacePath);
      expect(decoded.metadata.launch).toEqual(launch);
      expect(JSON.stringify(decoded)).not.toContain(workspacePath);
      expect(inspect(decoded)).not.toContain(workspacePath);
      expect(decoded.toJSON()).toMatchObject({
        kind: "terminal-stage-envelope",
        workspacePathByteCount: Buffer.byteLength(workspacePath),
        zeroized: false,
      });
      decoded.zeroize();
      expect(decoded.zeroized).toBe(true);
    } finally {
      decoded.zeroize();
      wire.fill(0);
    }
  });

  it("rejects path/hash drift and unknown launch fields", () => {
    const wire = encodeTerminalStageEnvelope(
      fixtureLaunch(),
      "C:\\Ari\\workspaces\\projects\\project-one",
    );
    try {
      const drifted = Buffer.from(wire);
      drifted[drifted.byteLength - 1] ^= 1;
      expect(() =>
        decodeTerminalStageEnvelope(drifted),
      ).toThrow(/binding does not match/u);
      expect(() =>
        encodeTerminalStageEnvelope(
          {
            ...fixtureLaunch(),
            executable: "powershell.exe",
          } as never,
          "C:\\Ari\\workspaces\\projects\\project-one",
        ),
      ).toThrow();
    } finally {
      wire.fill(0);
    }
  });
});

function fixtureLaunch() {
  return {
    terminalSessionId: "terminal-one",
    generation: 1,
    projectId: "project-one",
    workspaceBindingId: "workspace-one",
    workspaceBindingRevision: 7,
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
  };
}
