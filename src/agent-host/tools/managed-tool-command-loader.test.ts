import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadManagedToolCommandCatalog } from "./managed-tool-command-loader";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

describe("AC-09 protected MCP command catalog loader", () => {
  it("loads only exact bytes below the configured protected root", () => {
    const fixture = createFixture();
    expect(loadManagedToolCommandCatalog({ catalogPath: fixture.file, expectedSha256: fixture.hash, allowedRoot: fixture.root }).resolve("server-command:mcp:docs")).toMatchObject({ bundleId: "mcp-docs-1.0.0-win32-x64" });
    expect(() => loadManagedToolCommandCatalog({ catalogPath: fixture.file, expectedSha256: "0".repeat(64), allowedRoot: fixture.root })).toThrow(/hash/iu);
  });

  it("rejects paths outside the root and symlink indirection", () => {
    const fixture = createFixture();
    const outsideRoot = path.join(os.tmpdir(), `ari-mcp-outside-${randomUUID()}`);
    roots.push(outsideRoot);
    mkdirSync(outsideRoot);
    const outside = path.join(outsideRoot, "catalog.json");
    writeFileSync(outside, fixture.bytes);
    expect(() => loadManagedToolCommandCatalog({ catalogPath: outside, expectedSha256: fixture.hash, allowedRoot: fixture.root })).toThrow(/protected root/iu);
    const link = path.join(fixture.root, "linked");
    symlinkSync(outsideRoot, link, "junction");
    expect(() => loadManagedToolCommandCatalog({ catalogPath: path.join(link, "catalog.json"), expectedSha256: fixture.hash, allowedRoot: fixture.root })).toThrow(/symbolic link|junction/iu);
  });
});

function createFixture() {
  const root = path.join(os.tmpdir(), `ari-mcp-catalog-${randomUUID()}`);
  roots.push(root);
  mkdirSync(root, { recursive: true });
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, catalogId: "catalog:mcp", revision: 1, commands: [{ commandRef: "server-command:mcp:docs", bundleId: "mcp-docs-1.0.0-win32-x64", bundleManifestHash: "a".repeat(64), protocolVersion: "2025-06-18", enabled: true }], updatedAt: "2026-08-02T10:00:00.000Z" }));
  const file = path.join(root, "catalog.json");
  writeFileSync(file, bytes);
  return { root, file, bytes, hash: createHash("sha256").update(bytes).digest("hex") };
}
