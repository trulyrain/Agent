import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AgentCapabilityRegistryJournal } from "./capability-registry-journal";

const databases: AgentHostDatabase[] = [];
const directories: string[] = [];

afterEach(async () => {
  databases.splice(0).forEach((database) => database.close());
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("AC-08F Agent capability registry", () => {
  it("stores public verification keys and MCP grants without credentials", () => {
    const journal = fixture();
    const now = new Date().toISOString();
    const publisherInput = {
      idempotencyKey: "capability:publisher:0001",
      expectedRevision: 0,
      publisher: {
        keyId: "publisher-key:fixture",
        displayName: "Fixture publisher",
        algorithm: "ed25519" as const,
        publicKeyBase64: Buffer.alloc(32, 7).toString("base64"),
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
    };
    expect(journal.upsertPublisher(publisherInput).replayed).toBe(false);
    expect(journal.upsertPublisher(publisherInput).replayed).toBe(true);
    const tool = journal.upsertTool({
      idempotencyKey: "capability:tool:0001",
      expectedRevision: 1,
      tool: {
        toolId: "mcp:docs",
        displayName: "Docs MCP",
        kind: "mcp" as const,
        commandRef: "server-command:mcp:docs",
        networkOrigins: [],
        risk: "R1" as const,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
    });
    expect(tool.registry).toMatchObject({ revision: 2 });
    expect(JSON.stringify(tool.registry)).not.toMatch(/password|token|secret/iu);
  });
});

function fixture() {
  const directory = path.join(os.tmpdir(), `ari-capability-registry-${randomUUID()}`);
  directories.push(directory);
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  databases.push(database);
  return new AgentCapabilityRegistryJournal(database);
}
