import { createPublicKey, verify } from "node:crypto";

import {
  canonicalAgentPackagePayload,
  type AgentPackageManifest,
} from "@/core/agent-package";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function verifyAgentPackageSignature(
  manifest: AgentPackageManifest,
  rawPublicKeyBase64: string,
): boolean {
  if (manifest.source.kind !== "signed-archive") return false;
  try {
    const raw = Buffer.from(rawPublicKeyBase64, "base64");
    if (raw.byteLength !== 32 || raw.toString("base64") !== rawPublicKeyBase64) return false;
    const signature = Buffer.from(manifest.source.signature.valueBase64, "base64");
    if (signature.byteLength !== 64) return false;
    const publicKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: "der",
      type: "spki",
    });
    return verify(
      null,
      Buffer.from(canonicalAgentPackagePayload(manifest), "utf8"),
      publicKey,
      signature,
    );
  } catch {
    return false;
  }
}
