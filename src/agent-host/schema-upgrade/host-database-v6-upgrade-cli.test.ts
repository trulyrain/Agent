import path from "node:path";

import { describe, expect, it } from "vitest";

import { HostDatabaseV6UpgradeError } from "./host-database-v6-upgrade";
import {
  runHostDatabaseV6RollbackCli,
  runHostDatabaseV6UpgradeCli,
} from "./host-database-v6-upgrade-cli";

const PRIVATE_PATH = path.resolve("private", "host.sqlite");

describe("Host database v6 upgrade CLI", () => {
  it("returns a safe receipt without the private database path", async () => {
    const result = await runHostDatabaseV6UpgradeCli([], {
      environment: {
        NODE_ENV: "test",
        ARI_AGENT_HOST_DB: PRIVATE_PATH,
      },
      upgrade: async () => ({
        schemaVersion: 1,
        sourceSchemaVersion: 5,
        targetSchemaVersion: 6,
        databaseBasename: "host.sqlite",
        backupBasename: "host.sqlite.pre-v5-to-v6.bak",
        sourceSha256: "a".repeat(64),
        sourceByteCount: 1,
        backupSha256: "a".repeat(64),
        backupByteCount: 1,
        migratedSha256: "b".repeat(64),
        migratedByteCount: 2,
        migrationChecksum: "c".repeat(64),
        completedAt: "2026-07-23T00:00:00.000Z",
      }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain(PRIVATE_PATH);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      receipt: { sourceSchemaVersion: 5, targetSchemaVersion: 6 },
    });
  });

  it("rejects argv and configuration before invoking upgrade", async () => {
    let calls = 0;
    const upgrade = async () => {
      calls += 1;
      throw new Error("must not run");
    };
    await expect(
      runHostDatabaseV6UpgradeCli(["private-path"], { upgrade }),
    ).resolves.toMatchObject({ exitCode: 2 });
    await expect(
      runHostDatabaseV6UpgradeCli([], {
        environment: { NODE_ENV: "test" },
        upgrade,
      }),
    ).resolves.toMatchObject({ exitCode: 2 });
    expect(calls).toBe(0);
  });

  it("maps failures without disclosing internal details", async () => {
    const known = await runHostDatabaseV6UpgradeCli([], {
      environment: {
        NODE_ENV: "test",
        ARI_AGENT_HOST_DB: PRIVATE_PATH,
      },
      upgrade: async () => {
        throw new HostDatabaseV6UpgradeError("restore_failed");
      },
    });
    const unknown = await runHostDatabaseV6UpgradeCli([], {
      environment: {
        NODE_ENV: "test",
        ARI_AGENT_HOST_DB: PRIVATE_PATH,
      },
      upgrade: async () => {
        throw new Error("private failure detail");
      },
    });
    expect(JSON.parse(known.stdout)).toMatchObject({
      ok: false,
      code: "restore_failed",
    });
    expect(JSON.parse(unknown.stdout)).toMatchObject({
      ok: false,
      code: "upgrade_failed",
    });
    expect(unknown.stdout).not.toContain("private failure detail");
    expect(unknown.stdout).not.toContain(PRIVATE_PATH);
  });
});

describe("Host database v6 rollback CLI", () => {
  it("returns only a safe zero-write rollback receipt", async () => {
    const result = await runHostDatabaseV6RollbackCli([], {
      environment: {
        NODE_ENV: "test",
        ARI_AGENT_HOST_DB: PRIVATE_PATH,
      },
      rollback: async () => ({
        schemaVersion: 1,
        sourceSchemaVersion: 6,
        targetSchemaVersion: 5,
        databaseBasename: "host.sqlite",
        backupBasename: "host.sqlite.pre-v5-to-v6.bak",
        restoredSha256: "d".repeat(64),
        restoredByteCount: 1,
        completedAt: "2026-07-23T00:00:00.000Z",
      }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain(PRIVATE_PATH);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      receipt: { sourceSchemaVersion: 6, targetSchemaVersion: 5 },
    });
  });

  it("reports post-write denial without private details", async () => {
    const result = await runHostDatabaseV6RollbackCli([], {
      environment: {
        NODE_ENV: "test",
        ARI_AGENT_HOST_DB: PRIVATE_PATH,
      },
      rollback: async () => {
        throw new HostDatabaseV6UpgradeError(
          "post_migration_write_detected",
        );
      },
    });
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      code: "post_migration_write_detected",
    });
    expect(result.stdout).not.toContain(PRIVATE_PATH);
  });
});
