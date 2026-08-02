import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { payloadHash } from "../canonical";
import { verifyManagedToolCommandBundles } from "./managed-tool-bundle-verifier";
import { ManagedToolCommandCatalog } from "./managed-tool-command-catalog";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("AC-09 immutable managed Tool bundle verification", () => {
  it("accepts exact manifest and executable bytes and rejects later drift", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "ari-mcp-bundle-"));
    roots.push(root);
    const bundleId = "mcp-canary-1.0.0-win32-x64";
    const bundleRoot = path.join(root, bundleId);
    mkdirSync(path.join(bundleRoot, "bin"), { recursive: true });
    const executable = Buffer.from("safe-mcp-executable", "utf8");
    writeFileSync(path.join(bundleRoot, "bin", "mcp-server.exe"), executable);
    const payload = {
      schemaVersion: 1,
      bundleId,
      runtimeKind: "mcp-stdio",
      platform: "win32",
      architecture: "x64",
      packageName: "ari-canary",
      packageVersion: "1.0.0",
      protocolVersion: "2025-06-18",
      entrypointRelativePath: "bin/mcp-server.exe",
      files: [{ relativePath: "bin/mcp-server.exe", sha256: createHash("sha256").update(executable).digest("hex"), byteCount: executable.byteLength }],
      totalByteCount: executable.byteLength,
    } as const;
    const manifestHash = payloadHash(payload);
    writeFileSync(path.join(bundleRoot, "bundle-manifest.json"), JSON.stringify({ ...payload, manifestHash }));
    const catalog = new ManagedToolCommandCatalog({
      schemaVersion: 1,
      catalogId: "catalog:mcp:test",
      revision: 1,
      commands: [{ commandRef: "server-command:mcp:test", bundleId, bundleManifestHash: manifestHash, protocolVersion: "2025-06-18", enabled: true }],
      updatedAt: "2026-08-02T00:00:00.000Z",
    });
    expect(() => verifyManagedToolCommandBundles({ catalog, installRoot: root })).not.toThrow();
    writeFileSync(path.join(bundleRoot, "bin", "mcp-server.exe"), "drift");
    expect(() => verifyManagedToolCommandBundles({ catalog, installRoot: root })).toThrow(/bytes changed/iu);
    executable.fill(0);
  });
});
