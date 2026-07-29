import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { toPublicRegistrySnapshot } from "@/server/registry/public";
import { MemorySecretStore } from "@/server/secrets/store";
import { AriJsonStore, StoreConflictError } from "@/server/store";

import {
  ForgeConnectionService,
  probeForgeConnection,
  validateForgeBaseUrl,
} from "./connection-service";
import {
  discardForgeConnectionSetup,
  readForgeConnectionSetup,
  stageForgeConnectionSetup,
} from "./connection-setup";

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (directories.length) {
    const directory = directories.pop();
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("Forge connection security and persistence", () => {
  it("accepts only credential-free HTTPS origins", () => {
    expect(
      validateForgeBaseUrl("github", "https://github.com/"),
    ).toBe("https://github.com");
    expect(
      validateForgeBaseUrl(
        "gitlab",
        "https://gitlab.company.example",
      ),
    ).toBe("https://gitlab.company.example");
    for (const value of [
      "http://github.com",
      "https://user@example.com",
      "https://github.com/path",
      "https://github.com?token=test",
      "https://github.com#fragment",
    ]) {
      expect(() => validateForgeBaseUrl("github", value)).toThrow(
        StoreConflictError,
      );
    }
    expect(() =>
      validateForgeBaseUrl("github", "https://api.github.com"),
    ).toThrow(/API 주소가 아니라/);
  });

  it("probes GitHub.com through its fixed API origin without exposing the token", async () => {
    const credential = "test-only-github-token";
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe("https://api.github.com/user");
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${credential}`,
      );
      return Response.json({ id: 19603658, login: "fixture" });
    });

    const result = await probeForgeConnection({
      connectionId: "forge:test:github",
      connectionRevision: 1,
      kind: "github",
      baseUrl: "https://github.com",
      credential,
      fetchImpl,
    });

    expect(result).toEqual({
      status: "ready",
      detail: "연결과 인증을 확인했습니다.",
      authenticatedAccountId: "19603658",
    });
    expect(JSON.stringify(result)).not.toContain(credential);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("probes GitLab version and user under the fixed self-managed API root", async () => {
    const credential = "test-only-gitlab-token";
    const requested: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      requested.push(url);
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${credential}`,
      );
      return Response.json(
        url.endsWith("/version")
          ? { version: "18.0.0" }
          : { id: 42, username: "fixture" },
      );
    });

    const result = await probeForgeConnection({
      connectionId: "forge:test:gitlab",
      connectionRevision: 1,
      kind: "gitlab",
      baseUrl: "https://gitlab.company.example",
      credential,
      fetchImpl,
    });

    expect(result).toMatchObject({
      status: "ready",
      authenticatedAccountId: "42",
    });
    expect(requested.sort()).toEqual([
      "https://gitlab.company.example/api/v4/user",
      "https://gitlab.company.example/api/v4/version",
    ]);
  });

  it("persists only a secret reference, rejects stale edits, and redacts the reference from public Registry", async () => {
    const store = await temporaryStore();
    const service = new ForgeConnectionService(store);
    const created = await service.commit({
      newConnectionId: "forge:user:fixture",
      displayName: "GitHub",
      kind: "github",
      baseUrl: "https://github.com",
      enabled: true,
      secretReference: "ari:forge:forge:user:fixture:credential",
      authenticatedAccountId: "19603658",
    });
    expect(created).toMatchObject({
      id: "forge:user:fixture",
      revision: 1,
      secretConfigured: true,
      health: "ready",
    });

    await expect(
      service.commit({
        connectionId: created.id,
        expectedRevision: 999,
        displayName: "Stale",
        kind: "github",
        baseUrl: "https://github.com",
        enabled: true,
        secretReference: "ari:forge:stale",
      }),
    ).rejects.toThrow(/다시 확인/);

    const registry = await store.registrySnapshot();
    const projected = toPublicRegistrySnapshot(registry);
    expect(projected.forgeConnections[0]).toMatchObject({
      id: created.id,
      secretConfigured: true,
      credentialKind: "windows-dpapi",
      authenticatedAccountId: "19603658",
    });
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain(
      "ari:forge:forge:user:fixture:credential",
    );
    expect(serialized).not.toContain("secretRef");

    await service.removeCredential(created.id);
    expect(
      (await store.registrySnapshot()).forgeConnections[0],
    ).toMatchObject({
      enabled: false,
      secretConfigured: false,
      health: "unavailable",
      revision: 2,
    });
  });

  it("keeps setup credentials only in the secret store and discards them", async () => {
    const secrets = new MemorySecretStore();
    const token = await stageForgeConnectionSetup(secrets, {
      displayName: "GitHub",
      kind: "github",
      baseUrl: "https://github.com",
      credential: "test-only-setup-token",
      authenticatedAccountId: "19603658",
    });
    expect(token).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(await readForgeConnectionSetup(secrets, token)).toMatchObject({
      schemaVersion: 1,
      credential: "test-only-setup-token",
    });
    await discardForgeConnectionSetup(secrets, token);
    await expect(
      readForgeConnectionSetup(secrets, token),
    ).rejects.toThrow(/없거나 만료/);
  });
});

async function temporaryStore(): Promise<AriJsonStore> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-forge-connection-"),
  );
  directories.push(directory);
  const store = new AriJsonStore({
    dataDir: directory,
    registryEnvironment: { ARI_DEMO_MODE: "true" },
  });
  await store.initialize();
  return store;
}
