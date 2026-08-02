import { createHash } from "node:crypto";

export function managedToolCredentialReference(toolId: string, slotId: string) {
  const digest = createHash("sha256").update(`${toolId}\0${slotId}`, "utf8").digest("hex");
  return `ari:tool:${digest}`;
}
