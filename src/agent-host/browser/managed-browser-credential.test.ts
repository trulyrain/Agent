import { describe, expect, it, vi } from "vitest";

import { managedBrowserCredentialEnvelopeSchema, managedBrowserCredentialReference, WindowsDpapiManagedBrowserCredentialResolver } from "./managed-browser-credential";

describe("managed Browser DPAPI credential binding", () => {
  it("derives an opaque exact package/origin reference and resolves a bounded envelope", async () => {
    const digest = "a".repeat(64);
    const origin = "https://docs.example";
    const reference = managedBrowserCredentialReference(digest, origin);
    expect(reference).toMatch(/^ari:browser:[a-f0-9]{64}$/u);
    expect(reference).not.toContain(origin);
    const get = vi.fn(async (candidate: string) => candidate === reference
      ? JSON.stringify({ schemaVersion: 1, kind: "cookie", origin, name: "ari_session", value: "browser-canary" })
      : undefined);
    const resolver = new WindowsDpapiManagedBrowserCredentialResolver({ get });
    const result = await resolver.resolve({
      provenance: { projectId: "project:test", threadId: "thread:test", runId: "run:test", taskId: "task:test", attemptId: "attempt:test", packageDigestSha256: digest, policyHashSha256: "b".repeat(64) },
      allowedOrigins: [origin],
    });
    expect(get).toHaveBeenCalledWith(reference);
    expect(result).toHaveLength(1);
    expect(Buffer.from(result[0]!.value).toString("utf8")).toBe("browser-canary");
    Buffer.from(result[0]!.value).fill(0);
  });

  it("rejects origin drift and unsafe cookie values", async () => {
    expect(() => managedBrowserCredentialEnvelopeSchema.parse({ schemaVersion: 1, kind: "cookie", origin: "https://docs.example", name: "ari_session", value: "bad;cookie" })).toThrow();
    const resolver = new WindowsDpapiManagedBrowserCredentialResolver({
      get: async () => JSON.stringify({ schemaVersion: 1, kind: "cookie", origin: "https://attacker.example", name: "ari_session", value: "safe" }),
    });
    await expect(resolver.resolve({
      provenance: { projectId: "project:test", threadId: "thread:test", runId: "run:test", taskId: "task:test", attemptId: "attempt:test", packageDigestSha256: "a".repeat(64), policyHashSha256: "b".repeat(64) },
      allowedOrigins: ["https://docs.example"],
    })).rejects.toThrow();
  });
});
