import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MemorySecretStore, WindowsDpapiSecretStore } from "./store";

describe("SecretStore contract", () => {
  it("is set-only to callers unless the server explicitly resolves it", async () => {
    const store = new MemorySecretStore();
    await store.set("ari:provider:test", "test-credential-value");
    expect(await store.has("ari:provider:test")).toBe(true);
    expect(await store.get("ari:provider:test")).toBe("test-credential-value");
    await store.delete("ari:provider:test");
    expect(await store.has("ari:provider:test")).toBe(false);
    expect(await store.get("ari:provider:test")).toBeUndefined();
  });

  it("rejects arbitrary references", async () => {
    const store = new MemorySecretStore();
    await expect(store.set("../../escape", "value")).rejects.toThrow("Invalid credential reference");
  });

  it("accepts opaque managed Tool credential references", async () => {
    const store = new MemorySecretStore();
    const reference = `ari:tool:${"a".repeat(64)}`;
    await store.set(reference, "fixture-tool-value");
    expect(await store.get(reference)).toBe("fixture-tool-value");
    await store.delete(reference);
    expect(await store.get(reference)).toBeUndefined();
  });

  it("accepts opaque managed Browser credential references", async () => {
    const store = new MemorySecretStore();
    const reference = `ari:browser:${"b".repeat(64)}`;
    await store.set(reference, "fixture-browser-value");
    expect(await store.get(reference)).toBe("fixture-browser-value");
    await store.delete(reference);
    expect(await store.get(reference)).toBeUndefined();
  });

  it.skipIf(process.platform !== "win32")("round-trips an encrypted blob with the current Windows account", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-dpapi-test-"));
    try {
      const store = new WindowsDpapiSecretStore(directory);
      await store.set("ari:provider:dpapi-test", "dpapi-roundtrip-fixture");
      expect(await store.has("ari:provider:dpapi-test")).toBe(true);
      expect(await store.get("ari:provider:dpapi-test")).toBe("dpapi-roundtrip-fixture");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
