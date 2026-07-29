import { describe, expect, it, vi } from "vitest";

import {
  runHostDatabaseV7RollbackCli,
  runHostDatabaseV7UpgradeCli,
} from "./host-database-v7-upgrade-cli";

describe("Host database v7 upgrade CLI", () => {
  it("passes only the absolute environment path to the coordinator", async () => {
    const upgrade = vi.fn(async () => ({
      schemaVersion: 1 as const,
      sourceSchemaVersion: 6 as const,
      targetSchemaVersion: 7 as const,
      databaseBasename: "host.sqlite",
      backupBasename: "host.sqlite.pre-v6-to-v7.bak",
      sourceSha256: "a".repeat(64),
      sourceByteCount: 1,
      backupSha256: "a".repeat(64),
      backupByteCount: 1,
      migratedSha256: "b".repeat(64),
      migratedByteCount: 2,
      migrationChecksum: "c".repeat(64),
      completedAt: "2026-07-25T00:00:00.000Z",
    }));
    const databasePath =
      process.platform === "win32"
        ? "C:\\Ari\\host.sqlite"
        : "/tmp/ari/host.sqlite";
    const result = await runHostDatabaseV7UpgradeCli([], {
      environment: {
        NODE_ENV: "test",
        ARI_AGENT_HOST_DB: databasePath,
      },
      upgrade,
    });
    expect(result.exitCode).toBe(0);
    expect(upgrade).toHaveBeenCalledWith({ databasePath });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      receipt: { sourceSchemaVersion: 6, targetSchemaVersion: 7 },
    });
  });

  it("fails closed for arguments, relative paths and rollback errors", async () => {
    expect(
      (await runHostDatabaseV7UpgradeCli(["unexpected"])).exitCode,
    ).toBe(2);
    expect(
      (
        await runHostDatabaseV7UpgradeCli([], {
          environment: {
            NODE_ENV: "test",
            ARI_AGENT_HOST_DB: "relative.sqlite",
          },
        })
      ).exitCode,
    ).toBe(2);
    const rollback = vi.fn(async () => {
      throw new Error("failure");
    });
    const databasePath =
      process.platform === "win32"
        ? "C:\\Ari\\host.sqlite"
        : "/tmp/ari/host.sqlite";
    const result = await runHostDatabaseV7RollbackCli([], {
      environment: {
        NODE_ENV: "test",
        ARI_AGENT_HOST_DB: databasePath,
      },
      rollback,
    });
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual({
      code: "rollback_failed",
      ok: false,
      schemaVersion: 1,
    });
  });
});
