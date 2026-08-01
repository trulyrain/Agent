import { generateKeyPairSync, sign } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  canonicalAgentPackagePayload,
  type AgentPackageManifest,
} from "@/core/agent-package";
import { verifyAgentPackageSignature } from "./signature";

describe("AC-08F Ed25519 Agent package signature", () => {
  it("accepts an exact semantic signature and rejects manifest drift", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const manifest = signedManifest();
    const signature = sign(
      null,
      Buffer.from(canonicalAgentPackagePayload(manifest), "utf8"),
      privateKey,
    ).toString("base64");
    if (manifest.source.kind !== "signed-archive") throw new Error("fixture");
    manifest.source.signature.valueBase64 = signature;
    const spki = publicKey.export({ format: "der", type: "spki" });
    const rawPublicKey = spki.subarray(spki.byteLength - 32).toString("base64");
    expect(verifyAgentPackageSignature(manifest, rawPublicKey)).toBe(true);
    manifest.displayName = "Drifted package";
    expect(verifyAgentPackageSignature(manifest, rawPublicKey)).toBe(false);
  });
});

function signedManifest(): AgentPackageManifest {
  const hash = "a".repeat(64);
  return {
    schemaVersion: 1,
    packageId: "ari.signed",
    version: "1.0.0",
    displayName: "Signed package",
    publisher: { id: "publisher:signed", displayName: "Signed publisher" },
    source: {
      kind: "signed-archive",
      digestSha256: "b".repeat(64),
      signature: {
        algorithm: "ed25519",
        keyId: "publisher-key:fixture",
        valueBase64: `${"A".repeat(86)}==`,
      },
    },
    agent: {
      roles: ["researcher"],
      instructions: { path: "instructions.md", sha256: hash, byteCount: 4 },
      requiredModelCapabilities: ["chat"],
      requestedRuntimeCapabilities: ["chat"],
      requestedTools: [],
      secretRequirements: [],
      networkOrigins: [],
      workspaceAccess: "none",
      declaredRisk: "R0",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    },
    files: [{ path: "instructions.md", sha256: hash, byteCount: 4 }],
  };
}
