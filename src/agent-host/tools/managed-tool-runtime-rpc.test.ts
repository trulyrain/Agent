import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AGENT_HOST_PROTOCOL_VERSION, rpcRequestSchema } from "../protocol";
import { AgentHostService } from "../service";

const roots: string[] = [];
const databases: AgentHostDatabase[] = [];
const NOW = "2026-08-02T00:00:00.000Z";

afterEach(() => {
  while (databases.length) databases.pop()!.close();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("AC-09A managed tool Host RPC", () => {
  it("configures and reads a fail-closed runtime through the authenticated service contract", async () => {
    const service = fixture();
    service.agentCapabilities.upsertTool({
      idempotencyKey: "capability:tool:rpc-0001",
      expectedRevision: 0,
      tool: {
        toolId: "mcp:docs",
        displayName: "Docs MCP",
        kind: "mcp",
        commandRef: "server-command:mcp:docs",
        networkOrigins: [],
        risk: "R1",
        enabled: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
    });
    const idempotencyKey = "tool-runtime:rpc:0001";
    const params = {
      idempotencyKey,
      expectedRevision: 0,
      profile: {
        toolId: "mcp:docs",
        capabilityRegistryRevision: 1,
        adapterKind: "mcp-stdio",
        commandRef: "server-command:mcp:docs",
        credentialSlotIds: [],
        workspaceAccess: "none",
        approvalPolicy: "risk-gated",
        enabled: true,
      },
      updatedAt: NOW,
    };
    const configured = await service.handle(request("tool.runtime.configure", params, idempotencyKey));
    const replay = await service.handle(request("tool.runtime.configure", params, idempotencyKey));
    expect(configured).toMatchObject({ replayed: false });
    expect(replay).toMatchObject({ replayed: true, registry: { revision: 1 } });
    expect(configured).toMatchObject({
      registry: { revision: 1, runtimes: [{ state: "unprobed", dispatchReady: false }] },
    });

    await expect(service.handle(request("tool.runtime.get", {}))).resolves.toEqual(
      expect.objectContaining({ registry: expect.objectContaining({ revision: 1 }) }),
    );
  });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "ari-managed-tool-rpc-"));
  roots.push(root);
  const database = new AgentHostDatabase(path.join(root, "host.db"));
  databases.push(database);
  return new AgentHostService(database, { hostId: "host-managed-tool-rpc" });
}

function request(
  method: "tool.runtime.get" | "tool.runtime.configure",
  params: unknown,
  idempotencyKey?: string,
) {
  return rpcRequestSchema.parse({
    protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
    requestId: `request-${method}`,
    method,
    params,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });
}
