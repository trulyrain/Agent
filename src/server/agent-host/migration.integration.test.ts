import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "@/agent-host/database";
import { AriJsonStore } from "@/server/store";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("AriJsonStore to Agent Host SQLite migration", () => {
  it("dry-runs and round-trips a store-created JSON v3 fixture without touching user data", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-host-migration-"));
    temporaryDirectories.push(directory);
    const jsonDirectory = path.join(directory, "json");
    const store = new AriJsonStore({
      dataDir: jsonDirectory,
      defaultProjectName: "Isolated migration fixture",
      registryEnvironment: { ARI_DEMO_MODE: "true" },
    });
    await store.initialize();
    const project = (await store.listProjects())[0];
    const thread = await store.createThread({ projectId: project.id, mode: "chat" });
    await store.appendMessage({ threadId: thread.id, role: "user", content: "migration fixture" });

    const source = await readFile(store.filePath, "utf8");
    const database = new AgentHostDatabase(path.join(directory, "sqlite", "host.db"));
    const dryRun = database.migrateJson(source, "dry-run");
    const committed = database.migrateJson(source, "commit", "isolated-store-migration-0001");

    expect(dryRun.sourceHash).toBe(dryRun.importedHash);
    expect(committed.sourceHash).toBe(dryRun.sourceHash);
    expect(committed.collectionCounts).toMatchObject({ projects: 1, threads: 1, messages: 1 });
    expect(database.migrationSnapshot(committed.runId!)).toBeTruthy();
    expect(database.rollbackMigration(committed.runId!)).toBe(true);
    expect((await store.snapshot()).messages).toHaveLength(1);
    database.close();
  });
});
