import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  canonicalAgentPackagePayload,
  type AgentPackageManifest,
} from "@/core/agent-package";
import { AgentPackageBundleStore } from "./bundle-store";

const roots: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("AC-08B Agent package bundle staging", () => {
  it("stages immutable content-addressed blobs and returns the same receipt after restart", async () => {
    const root = temporaryRoot();
    const bundle = makeBundle("You are a bounded research agent.\n");
    const first = await new AgentPackageBundleStore(root).stage(bundle);
    const restarted = await new AgentPackageBundleStore(root).stage(bundle);

    expect(restarted).toEqual(first);
    expect(first).toMatchObject({
      packageId: "ari.research",
      dispatchAuthorized: false,
      fileCount: 1,
    });
    const stored = await readFile(path.join(root, ...first.files[0].blobRef.split("/")), "utf8");
    expect(stored).toBe("You are a bounded research agent.\n");
    expect(JSON.stringify(first)).not.toContain("bounded research");
  });

  it.each([
    ["wrong file hash", (bundle: ReturnType<typeof makeBundle>) => {
      bundle.files[0].contentBase64 = Buffer.from("changed\n").toString("base64");
    }],
    ["undeclared file", (bundle: ReturnType<typeof makeBundle>) => {
      bundle.files.push({ path: "tools/extra.md", contentBase64: Buffer.from("extra\n").toString("base64") });
    }],
    ["missing file", (bundle: ReturnType<typeof makeBundle>) => {
      bundle.files = [];
    }],
    ["non-canonical base64", (bundle: ReturnType<typeof makeBundle>) => {
      bundle.files[0].contentBase64 = "!!!!";
    }],
    ["invalid UTF-8", (bundle: ReturnType<typeof makeBundle>) => {
      const bytes = Buffer.from([0xc3, 0x28]);
      bundle.files[0].contentBase64 = bytes.toString("base64");
      bundle.manifest.files[0].sha256 = sha256(bytes);
      bundle.manifest.files[0].byteCount = bytes.byteLength;
      bundle.manifest.agent.instructions.sha256 = sha256(bytes);
      bundle.manifest.agent.instructions.byteCount = bytes.byteLength;
      bundle.manifest.source.digestSha256 = semanticDigest(bundle.manifest);
    }],
    ["credential-like content", (bundle: ReturnType<typeof makeBundle>) => {
      const bytes = Buffer.from("password=not-a-credential\n", "utf8");
      bundle.files[0].contentBase64 = bytes.toString("base64");
      bundle.manifest.files[0].sha256 = sha256(bytes);
      bundle.manifest.files[0].byteCount = bytes.byteLength;
      bundle.manifest.agent.instructions.sha256 = sha256(bytes);
      bundle.manifest.agent.instructions.byteCount = bytes.byteLength;
      bundle.manifest.source.digestSha256 = semanticDigest(bundle.manifest);
    }],
  ])("rejects %s before creating the staging root", async (_name, mutate) => {
    const root = temporaryRoot();
    const bundle = makeBundle("safe instructions\n");
    mutate(bundle);
    await expect(new AgentPackageBundleStore(root).stage(bundle)).rejects.toThrow();
    await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails closed if an immutable blob changes", async () => {
    const root = temporaryRoot();
    const bundle = makeBundle("immutable instructions\n");
    const receipt = await new AgentPackageBundleStore(root).stage(bundle);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(root, ...receipt.files[0].blobRef.split("/")), "tampered");
    await expect(new AgentPackageBundleStore(root).stage(bundle)).rejects.toThrow(
      "integrity verification",
    );
  });
});

function temporaryRoot(): string {
  const root = path.join(os.tmpdir(), `ari-agent-package-${crypto.randomUUID()}`);
  roots.push(root);
  return root;
}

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
    files: [{ path: "instructions.md", sha256: fileHash, byteCount: bytes.byteLength }],
  };
  manifest.source.digestSha256 = semanticDigest(manifest);
  return {
    manifest,
    files: [{ path: "instructions.md", contentBase64: bytes.toString("base64") }],
  };
}

function semanticDigest(manifest: AgentPackageManifest): string {
  return sha256(Buffer.from(canonicalAgentPackagePayload(manifest), "utf8"));
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
