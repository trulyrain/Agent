import { createHash } from "node:crypto";
import { z } from "zod";

import type { ManagedToolCredentialResolver } from "../tools/managed-tool-adapter";
import type { ManagedBrowserCredentialResolver } from "./managed-browser-adapter";

const exactOriginSchema = z.string().url().max(2_048).superRefine((value, context) => {
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" || parsed.origin !== value || parsed.pathname !== "/" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    context.addIssue({ code: "custom", message: "Browser credentials require an exact HTTPS origin." });
  }
});
const packageDigestSchema = z.string().length(64).regex(/^[a-f0-9]{64}$/u);
const cookieNameSchema = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/u);
const cookieValueSchema = z.string().min(1).max(4_096).regex(/^[\x21-\x3A\x3C-\x7E]+$/u);

export const managedBrowserCredentialEnvelopeSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("cookie"),
  origin: exactOriginSchema,
  name: cookieNameSchema,
  value: cookieValueSchema,
}).strict();

export function managedBrowserCredentialReference(packageDigestSha256: string, origin: string): string {
  const digest = packageDigestSchema.parse(packageDigestSha256);
  const exactOrigin = exactOriginSchema.parse(origin);
  const referenceHash = createHash("sha256").update(`${digest}\0${exactOrigin}`, "utf8").digest("hex");
  return `ari:browser:${referenceHash}`;
}

export class WindowsDpapiManagedBrowserCredentialResolver implements ManagedBrowserCredentialResolver {
  constructor(private readonly secrets: ManagedToolCredentialResolver) {}

  async resolve(input: Parameters<ManagedBrowserCredentialResolver["resolve"]>[0]) {
    const credentials = [];
    try {
      for (const origin of input.allowedOrigins) {
        const reference = managedBrowserCredentialReference(input.provenance.packageDigestSha256, origin);
        const clear = await this.secrets.get(reference);
        if (!clear) continue;
        const envelope = managedBrowserCredentialEnvelopeSchema.parse(JSON.parse(clear));
        if (envelope.origin !== origin) throw new Error("Managed Browser credential origin binding drifted.");
        credentials.push({ kind: "cookie" as const, origin, name: envelope.name, value: Buffer.from(envelope.value, "utf8") });
      }
      return credentials;
    } catch (error) {
      credentials.forEach((credential) => credential.value.fill(0));
      throw error;
    }
  }
}
