import { describe, expect, it, vi } from "vitest";

import type { AgentPackageManifest } from "@/core/agent-package";

const runtime = vi.hoisted(() => ({ initialize: vi.fn() }));
const packageStore = vi.hoisted(() => ({ stage: vi.fn() }));

vi.mock("@/server/runtime", () => ({
  ariRuntime: { initialize: runtime.initialize },
}));

vi.mock("@/server/agent-studio/bundle-store", () => ({
  createAgentPackageBundleStore: () => packageStore,
}));

vi.mock("@/server/agent-studio/review-policy", async () => {
  const { LOCAL_AGENT_PACKAGE_REVIEW_POLICY } = await import("@/core/agent-package");
  return {
    resolveAgentPackageReviewPolicy: vi.fn(async () => ({
      ...LOCAL_AGENT_PACKAGE_REVIEW_POLICY,
      registeredToolIds: ["web-search", "mcp:docs"],
    })),
  };
});

import { POST as reviewPackage } from "./packages/review/route";
import { POST as stagePackage } from "./packages/stage/route";
import { POST as preparePackage } from "./packages/prepare/route";

const HASH = "a".repeat(64);

describe("AC-08 loopback Agent package review route", () => {
  it("returns a bounded no-store review without granting dispatch", async () => {
    const response = await reviewPackage(loopbackRequest(manifest()));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.review).toMatchObject({
      decision: "staging-eligible",
      dispatchAuthorized: false,
      package: { packageId: "ari.research" },
    });
  });

  it("reports ungranted requirements but never returns secret purposes", async () => {
    const candidate = manifest();
    candidate.agent.secretRequirements = [
      { id: "secret:production-api", purpose: "do-not-project-this-purpose" },
    ];
    candidate.agent.networkOrigins = ["https://internal.example"];
    candidate.agent.declaredRisk = "R2";
    const response = await reviewPackage(loopbackRequest(candidate));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("secret_not_granted");
    expect(text).toContain("network_origin_not_granted");
    expect(text).not.toContain("do-not-project-this-purpose");
  });

  it("rejects hostile origins, malformed JSON and oversized declarations", async () => {
    const hostile = await reviewPackage(
      new Request("http://127.0.0.1:3100/api/agent-studio/packages/review", {
        method: "POST",
        headers: {
          host: "127.0.0.1:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify(manifest()),
      }),
    );
    expect(hostile.status).toBe(409);

    const malformed = await reviewPackage(loopbackRequest("{", true));
    expect(malformed.status).toBe(400);

    const oversized = await reviewPackage(
      loopbackRequest(manifest(), false, { "content-length": "262145" }),
    );
    expect(oversized.status).toBe(400);
  });
});

describe("AC-08B loopback Agent package staging route", () => {
  it("returns only the immutable receipt with no-store", async () => {
    packageStore.stage.mockResolvedValueOnce({
      schemaVersion: 1,
      bundleId: `sha256:${HASH}`,
      packageId: "ari.research",
      version: "1.0.0",
      digestSha256: HASH,
      fileCount: 1,
      totalBytes: 4,
      files: [{
        path: "instructions.md",
        sha256: HASH,
        byteCount: 4,
        blobRef: `blobs/sha256/aa/${HASH}`,
      }],
      stagedAt: "2026-08-02T00:00:00.000Z",
      dispatchAuthorized: false,
    });
    const response = await stagePackage(loopbackRequest({ manifest: manifest(), files: [] }));
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).toContain("dispatchAuthorized");
    expect(text).not.toContain("contentBase64");
  });

  it("rejects hostile origins and oversized declarations before staging", async () => {
    const hostile = await stagePackage(
      new Request("http://127.0.0.1:3100/api/agent-studio/packages/stage", {
        method: "POST",
        headers: {
          host: "127.0.0.1:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: "{}",
      }),
    );
    expect(hostile.status).toBe(409);
    const oversized = await stagePackage(
      loopbackRequest({}, false, { "content-length": String(8 * 1024 * 1024 + 1) }),
    );
    expect(oversized.status).toBe(400);
    expect(packageStore.stage).toHaveBeenCalledTimes(1);
  });
});

describe("AC-08D Agent Studio package preparation", () => {
  it("binds execution limits and an optional budget into the reviewed manifest", async () => {
    packageStore.stage.mockResolvedValueOnce({
      schemaVersion: 1,
      bundleId: `sha256:${HASH}`,
      packageId: "ari.research",
      version: "1.0.0",
      digestSha256: HASH,
      fileCount: 1,
      totalBytes: 120,
      files: [],
      stagedAt: "2026-08-02T00:00:00.000Z",
      dispatchAuthorized: false,
    });
    const response = await preparePackage(loopbackRequest({
      packageId: "ari.research",
      version: "1.0.0",
      displayName: "Ari Research Agent",
      roles: ["researcher"],
      instructions: "Use first-party sources.",
      webSearch: true,
      requestedTools: ["mcp:docs"],
      workspaceAccess: "read",
      concurrency: 3,
      timeoutMs: 900_000,
      retryLimit: 2,
      budgetUsd: 4.25,
    }));
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.manifest.agent).toMatchObject({
      concurrency: 3,
      timeoutMs: 900_000,
      retryLimit: 2,
      budgetUsd: 4.25,
      requestedTools: ["web-search", "mcp:docs"],
    });
    expect(packageStore.stage).toHaveBeenLastCalledWith(expect.objectContaining({
      manifest: expect.objectContaining({ agent: expect.objectContaining({ budgetUsd: 4.25 }) }),
    }), expect.objectContaining({ registeredToolIds: expect.arrayContaining(["mcp:docs"]) }));
  });
});

function loopbackRequest(
  body: unknown,
  raw = false,
  extraHeaders: Record<string, string> = {},
) {
  return new Request("http://127.0.0.1:3100/api/agent-studio/packages/review", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      origin: "http://127.0.0.1:3100",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: raw ? String(body) : JSON.stringify(body),
  });
}

function manifest(): AgentPackageManifest {
  return {
    schemaVersion: 1,
    packageId: "ari.research",
    version: "1.0.0",
    displayName: "Ari Research Agent",
    publisher: { id: "publisher:local", displayName: "Local user" },
    source: { kind: "local-folder", digestSha256: HASH },
    agent: {
      roles: ["researcher"],
      instructions: { path: "instructions.md", sha256: HASH, byteCount: 120 },
      requiredModelCapabilities: ["chat", "tools"],
      requestedRuntimeCapabilities: ["chat", "tools", "workspace-read"],
      requestedTools: ["web-search"],
      secretRequirements: [],
      networkOrigins: [],
      workspaceAccess: "read",
      declaredRisk: "R1",
      concurrency: 1,
      timeoutMs: 600_000,
      retryLimit: 1,
    },
    files: [{ path: "instructions.md", sha256: HASH, byteCount: 120 }],
  };
}
