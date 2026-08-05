import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AGENT_HOST_PROTOCOL_VERSION } from "@/agent-host/protocol";
import {
  canonicalAgentPackagePayload,
  type AgentPackageManifest,
} from "@/core/agent-package";
import { AgentPackageBundleStore } from "./agent-studio/bundle-store";
import { DemoProvider, ProviderGateway } from "./providers";
import { RegistryService } from "./registry/service";
import { AriRuntime } from "./runtime";
import { MemorySecretStore } from "./secrets/store";
import { AriJsonStore } from "./store";

const directories: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("AC-08E package evaluation", () => {
  it("runs a bounded two-case model canary and stores hashes instead of response text", async () => {
    vi.stubEnv("ARI_DEMO_MODE", "true");
    const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "ari-package-eval-data-"));
    const packageRoot = await mkdtemp(path.join(os.tmpdir(), "ari-package-eval-bundle-"));
    directories.push(dataDirectory, packageRoot);
    vi.stubEnv("ARI_AGENT_PACKAGE_ROOT", packageRoot);
    const store = new AriJsonStore({
      dataDir: dataDirectory,
      registryEnvironment: { ARI_DEMO_MODE: "true" },
    });
    await store.initialize();
    const bundle = makeBundle("Use only bounded primary-source research.\n");
    const receipt = await new AgentPackageBundleStore(packageRoot).stage(bundle);
    const instruction = receipt.files[0];
    const agent = await new RegistryService(store).createPackagedAgent({
      displayName: bundle.manifest.displayName,
      roles: ["researcher"],
      enabled: true,
      allowedRuntimeIds: [],
      allowedModelIds: [],
      selectionMode: "auto",
      requiredCapabilities: ["chat"],
      fallbackPolicy: "policy-routed",
      defaultReasoning: "auto",
      toolAllowlist: [],
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    }, {
      packageId: bundle.manifest.packageId,
      version: bundle.manifest.version,
      digestSha256: bundle.manifest.source.digestSha256,
      publisherId: bundle.manifest.publisher.id,
      instructionsRef: instruction.blobRef,
      instructionsHash: instruction.sha256,
    });
    const catalog = pendingCatalog(bundle.manifest, agent.id, agent.revision, instruction.blobRef);
    const provider = new DemoProvider({ enabled: true });
    const complete = vi.spyOn(provider, "complete");
    const runtime = new AriRuntime({
      store,
      gateway: new ProviderGateway([provider]),
      secrets: new MemorySecretStore(),
    });
    await runtime.initialize();

    vi.stubEnv("ARI_AGENT_HOST_URL", "http://127.0.0.1:3210");
    vi.stubEnv("ARI_AGENT_HOST_TOKEN", "t".repeat(32));
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { requestId: string; method: string };
      return Response.json({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: request.requestId,
        ok: true,
        result: request.method === "agent.package.get"
          ? { catalog }
          : { catalogs: [catalog] },
      });
    }));

    const report = await runtime.evaluatePackageAgentCandidate({
      packageId: bundle.manifest.packageId,
      digestSha256: bundle.manifest.source.digestSha256,
    });
    expect(report).toMatchObject({ status: "passed", results: [{ passed: true }, { passed: true }] });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(report.results.every((item) => /^[a-f0-9]{64}$/u.test(item.responseSha256))).toBe(true);
    expect(JSON.stringify(report)).not.toContain("bounded primary-source");
    expect(JSON.stringify(report)).not.toContain("데모 조사 결과");
    const usage = await store.listUsage();
    expect(usage).toHaveLength(2);
    expect(usage.every((item) => item.agentRole === "researcher" && item.provider === "demo")).toBe(true);
  });
});

function makeBundle(content: string) {
  const bytes = Buffer.from(content, "utf8");
  const fileHash = sha256(bytes);
  const manifest: AgentPackageManifest = {
    schemaVersion: 1,
    packageId: "ari.research",
    version: "1.0.0",
    displayName: "Ari Research Agent",
    publisher: { id: "publisher:local", displayName: "Local user" },
    source: { kind: "local-folder", digestSha256: "0".repeat(64) },
    agent: {
      roles: ["researcher"],
      instructions: { path: "instructions.md", sha256: fileHash, byteCount: bytes.byteLength },
      requiredModelCapabilities: ["chat"],
      requestedRuntimeCapabilities: ["chat"],
      requestedTools: [],
      secretRequirements: [],
      networkOrigins: [],
      workspaceAccess: "read",
      declaredRisk: "R1",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    },
    files: [{ path: "instructions.md", sha256: fileHash, byteCount: bytes.byteLength }],
  };
  manifest.source.digestSha256 = sha256(Buffer.from(canonicalAgentPackagePayload(manifest), "utf8"));
  return { manifest, files: [{ path: "instructions.md", contentBase64: bytes.toString("base64") }] };
}

function pendingCatalog(
  manifest: AgentPackageManifest,
  agentDefinitionId: string,
  agentDefinitionRevision: number,
  instructionsBlobRef: string,
) {
  return {
    schemaVersion: 1 as const,
    packageId: manifest.packageId,
    catalogVersion: 1,
    updatedAt: "2026-08-02T00:00:00.000Z",
    versions: [{
      schemaVersion: 1 as const,
      packageId: manifest.packageId,
      version: manifest.version,
      digestSha256: manifest.source.digestSha256,
      publisherId: manifest.publisher.id,
      sourceKind: manifest.source.kind,
      agentDefinitionId,
      agentDefinitionRevision,
      instructionsSha256: manifest.agent.instructions.sha256,
      instructionsBlobRef,
      declaredRisk: manifest.agent.declaredRisk,
      workspaceAccess: manifest.agent.workspaceAccess,
      requestedTools: manifest.agent.requestedTools,
      requestedRuntimeCapabilities: manifest.agent.requestedRuntimeCapabilities,
      evaluation: { status: "pending" as const },
      approvalId: "11111111-1111-4111-8111-111111111111",
      publishedAt: "2026-08-02T00:00:00.000Z",
      status: "candidate" as const,
    }],
  };
}

function sha256(value: Buffer) {
  return createHash("sha256").update(value).digest("hex");
}
