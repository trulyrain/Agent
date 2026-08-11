import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "./database";
import {
  acquireDatabaseLineageLease,
  releaseDatabaseLineageLease,
} from "./database-lineage-lease";
import { AgentHostServer } from "./server";

const TOKEN = "unit-test-lineage-lease-token-00000000000000000000";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("database lineage execution lease", () => {
  it("serializes one lineage and permits a normal restart after release", async () => {
    const root = await temporaryRoot();
    const namespaceId = "a".repeat(64);
    const first = acquireDatabaseLineageLease(root, namespaceId);

    expect(() => acquireDatabaseLineageLease(root, namespaceId)).toThrowError(
      expect.objectContaining({ code: "database_lineage_in_use", status: 503 }),
    );

    releaseDatabaseLineageLease(first);
    const restarted = acquireDatabaseLineageLease(root, namespaceId);
    releaseDatabaseLineageLease(restarted);
  });

  it("recovers the exact stale lease after its owner process is hard-killed", async () => {
    const root = await temporaryRoot();
    const namespaceId = "b".repeat(64);
    const lockPath = path.join(
      root,
      `${namespaceId}.lineage.offline-maintenance.lock`,
    );
    const child = spawn(process.execPath, [
      "-e",
      [
        "const fs=require('node:fs')",
        "const crypto=require('node:crypto')",
        "const target=process.argv[1]",
        "fs.writeFileSync(target,JSON.stringify({schemaVersion:1,kind:'offline-maintenance',pid:process.pid,ownerToken:crypto.randomUUID(),createdAt:new Date().toISOString()})+'\\n',{flag:'wx',mode:0o600})",
        "process.stdout.write('ready\\n')",
        "setInterval(()=>undefined,1000)",
      ].join(";"),
      lockPath,
    ]);
    if (!child.stdout) throw new Error("The child stdout pipe is unavailable.");
    await once(child.stdout, "data");

    expect(() => acquireDatabaseLineageLease(root, namespaceId)).toThrowError(
      expect.objectContaining({ code: "database_lineage_in_use" }),
    );

    child.kill();
    await once(child, "exit");
    const recovered = acquireDatabaseLineageLease(root, namespaceId);
    releaseDatabaseLineageLease(recovered);
  });

  it("blocks a simultaneously started copied database across path roots, then permits takeover", async () => {
    const root = await temporaryRoot();
    const sourceRoot = path.join(root, "volume-a");
    const copiedRoot = path.join(root, "volume-b");
    const sourcePath = path.join(sourceRoot, "host.db");
    const copiedPath = path.join(copiedRoot, "host-copy.db");
    const seed = new AgentHostDatabase(sourcePath);
    const namespaceId = seed.assistantScheduleRequestNamespaceId();
    seed.close();
    await mkdir(copiedRoot, { recursive: true });
    await copyFile(sourcePath, copiedPath);

    const firstDatabase = new AgentHostDatabase(sourcePath);
    const copiedDatabase = new AgentHostDatabase(copiedPath);
    expect(copiedDatabase.assistantScheduleRequestNamespaceId()).toBe(namespaceId);
    const leaseDirectory = path.join(root, "machine-global-leases");
    const first = new AgentHostServer({
      database: firstDatabase,
      token: TOKEN,
      hostId: "lineage-first",
      port: 0,
      assistantScheduleRequestDirectory: path.join(sourceRoot, "requests"),
      databaseLineageLeaseDirectory: leaseDirectory,
    });
    const copied = new AgentHostServer({
      database: copiedDatabase,
      token: TOKEN,
      hostId: "lineage-copy",
      port: 0,
      assistantScheduleRequestDirectory: path.join(copiedRoot, "requests"),
      databaseLineageLeaseDirectory: leaseDirectory,
    });
    let restarted: AgentHostServer | undefined;
    let restartedDatabase: AgentHostDatabase | undefined;
    try {
      await first.start();
      await expect(copied.start()).rejects.toMatchObject({
        code: "database_lineage_in_use",
        status: 503,
      });
      await copied.close();
      copiedDatabase.close();

      await first.close();
      restartedDatabase = new AgentHostDatabase(copiedPath);
      restarted = new AgentHostServer({
        database: restartedDatabase,
        token: TOKEN,
        hostId: "lineage-copy-restarted",
        port: 0,
        assistantScheduleRequestDirectory: path.join(copiedRoot, "requests"),
        databaseLineageLeaseDirectory: leaseDirectory,
      });
      await expect(restarted.start()).resolves.toBeUndefined();
    } finally {
      await first.close();
      await copied.close();
      await restarted?.close();
      firstDatabase.close();
      copiedDatabase.close();
      restartedDatabase?.close();
    }
  });

  it("rejects ambiguous roots and namespace values before touching storage", async () => {
    const root = await temporaryRoot();
    expect(() => acquireDatabaseLineageLease("relative", "c".repeat(64)))
      .toThrowError(expect.objectContaining({ code: "invalid_configuration" }));
    expect(() => acquireDatabaseLineageLease(root, "../escape"))
      .toThrowError(expect.objectContaining({ code: "invalid_configuration" }));
  });
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-lineage-lease-"));
  roots.push(root);
  return root;
}
