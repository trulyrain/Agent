import { describe, expect, it, vi } from "vitest";

import { createConfiguredManagedMcpStdioAdapter } from "./configured-managed-mcp-stdio";
import { ManagedToolCommandCatalog } from "./managed-tool-command-catalog";

describe("AC-09 configured managed MCP stdio adapter", () => {
  it("stays absent unless the explicit launch gate is enabled", async () => {
    const probe = vi.fn();
    await expect(createConfiguredManagedMcpStdioAdapter({ environment: { NODE_ENV: "test" }, probeBroker: probe })).resolves.toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it("loads one exact protected catalog and attests the installed Broker", async () => {
    const catalog = fixtureCatalog();
    const loadCatalog = vi.fn(() => catalog);
    const probeBroker = vi.fn(async () => ({ brokerProcessId: 1 }) as never);
    const resolveRealPath = vi.fn(async (candidate) => candidate.toString());
    const adapter = await createConfiguredManagedMcpStdioAdapter({
      platform: "win32",
      environment: {
        NODE_ENV: "test",
        ARI_MANAGED_MCP_STDIO_LAUNCH: "1",
        ARI_MANAGED_MCP_COMMAND_CATALOG_PATH: "C:\\Program Files\\Ari Runtime Broker\\tool-catalogs\\catalog.json",
        ARI_MANAGED_MCP_COMMAND_CATALOG_SHA256: "a".repeat(64),
        ARI_WORKSPACE_ROOT: "E:\\Ari\\workspaces",
        ARI_DEPLOYMENT_HEALTH_WORKSPACE_ROOT: "E:\\Ari\\deployment",
        ProgramFiles: "C:\\Program Files",
      },
      loadCatalog,
      verifyBundles: vi.fn(),
      probeBroker,
      resolveRealPath,
      transport: { open: async () => { throw new Error("not used"); } },
    });
    expect(adapter).toBeDefined();
    expect(loadCatalog).toHaveBeenCalledWith({
      catalogPath: "C:\\Program Files\\Ari Runtime Broker\\tool-catalogs\\catalog.json",
      expectedSha256: "a".repeat(64),
      allowedRoot: "C:\\Program Files\\Ari Runtime Broker\\tool-catalogs",
    });
    expect(probeBroker).toHaveBeenCalledOnce();
    expect(resolveRealPath).toHaveBeenCalledWith("E:\\Ari\\workspaces");
    expect(resolveRealPath).toHaveBeenCalledWith("E:\\Ari\\deployment");
  });

  it("fails closed when an enabled configuration is incomplete", async () => {
    await expect(createConfiguredManagedMcpStdioAdapter({
      platform: "win32",
      environment: { NODE_ENV: "test", ARI_MANAGED_MCP_STDIO_LAUNCH: "1", ProgramFiles: "C:\\Program Files" },
    })).rejects.toMatchObject({ code: "invalid_configuration" });
  });
});

function fixtureCatalog() {
  return new ManagedToolCommandCatalog({
    schemaVersion: 1,
    catalogId: "catalog:mcp",
    revision: 1,
    commands: [{ commandRef: "server-command:mcp:docs", bundleId: "mcp-docs-1.0.0-win32-x64", bundleManifestHash: "b".repeat(64), protocolVersion: "2025-06-18", enabled: true }],
    updatedAt: "2026-08-02T10:00:00.000Z",
  });
}
