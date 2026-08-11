import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import {
  ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM,
  ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT,
} from "../schedules/assistant-schedule-history-schema-v10";
import { sqliteApplicationSchemaFingerprint } from
  "./sqlite-schema-fingerprint";
import {
  coordinateHostDatabaseV10Rollback,
  coordinateHostDatabaseV10Upgrade,
  type HostDatabaseV10FailureStage,
  type HostDatabaseV10RollbackFailureStage,
} from "./host-database-v10-upgrade";
import {
  runHostDatabaseV10RollbackCli,
  runHostDatabaseV10UpgradeCli,
} from "./host-database-v10-upgrade-cli";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    rmSync(directories.pop()!, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 25,
    });
  }
});

describe("AC-10G-3 Host database v9 to v10 offline upgrade", () => {
  it("creates the exact index, manifest row, fingerprint and receipt", async () => {
    const databasePath = fixture();
    const source = bytes(databasePath);

    const receipt = await coordinateHostDatabaseV10Upgrade({ databasePath });

    expect(receipt).toMatchObject({
      schemaVersion: 1,
      sourceSchemaVersion: 9,
      targetSchemaVersion: 10,
      sourceSha256: sha256(source),
      backupSha256: sha256(source),
      migrationChecksum: ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM,
      targetSchemaFingerprint:
        ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT,
    });
    expect(bytes(`${databasePath}.pre-v9-to-v10.bak`).equals(source))
      .toBe(true);
    const database = new Database(databasePath, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      expect(database.prepare(
        "SELECT checksum FROM schema_migrations WHERE version = 10",
      ).get()).toEqual({
        checksum: ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM,
      });
      expect(sqliteApplicationSchemaFingerprint(database)).toBe(
        ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT,
      );
      expect(database.prepare(
        `SELECT type, tbl_name FROM sqlite_master
         WHERE name = 'outbox_events_assistant_schedule_history_v10'`,
      ).get()).toEqual({ type: "index", tbl_name: "outbox_events" });
    } finally {
      database.close();
    }
  });

  it("rolls an unchanged v10 image back to the byte-exact v9 source", async () => {
    const databasePath = fixture();
    const source = bytes(databasePath);
    const upgraded = await coordinateHostDatabaseV10Upgrade({ databasePath });

    const receipt = await coordinateHostDatabaseV10Rollback({ databasePath });

    expect(receipt).toMatchObject({
      sourceSchemaVersion: 10,
      targetSchemaVersion: 9,
      restoredSha256: sha256(source),
      restoredByteCount: source.byteLength,
      sourceSchemaFingerprint:
        ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT,
      targetSchemaFingerprint: upgraded.sourceSchemaFingerprint,
    });
    expect(bytes(databasePath).equals(source)).toBe(true);
    expect(existsSync(`${databasePath}.v10-upgrade-receipt.json`)).toBe(true);
    expect(existsSync(`${databasePath}.v10-rollback-intent.json`)).toBe(true);
    expect(existsSync(`${databasePath}.v10-upgrade-rolled-back.json`))
      .toBe(true);
    expect(await coordinateHostDatabaseV10Rollback({ databasePath }))
      .toEqual(receipt);
  });

  it.each([
    "after-intent",
    "after-restore",
    "after-final-receipt",
  ] satisfies readonly HostDatabaseV10RollbackFailureStage[])(
    "reconciles a rollback interrupted %s without losing either image",
    async (testFailureStage) => {
      const databasePath = fixture();
      const source = bytes(databasePath);
      const upgraded = await coordinateHostDatabaseV10Upgrade({ databasePath });

      await expect(coordinateHostDatabaseV10Rollback({
        databasePath,
        testFailureStage,
      })).rejects.toMatchObject({ code: "rollback_invalid" });

      const recovered = await coordinateHostDatabaseV10Rollback({
        databasePath,
      });
      expect(recovered).toMatchObject({
        sourceSchemaVersion: 10,
        targetSchemaVersion: 9,
        restoredSha256: sha256(source),
        sourceSchemaFingerprint:
          ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT,
        targetSchemaFingerprint: upgraded.sourceSchemaFingerprint,
      });
      expect(bytes(databasePath).equals(source)).toBe(true);
      expect(bytes(`${databasePath}.pre-v9-to-v10.bak`).equals(source))
        .toBe(true);
      expect(existsSync(`${databasePath}.v10-upgrade-receipt.json`))
        .toBe(true);
      expect(existsSync(`${databasePath}.v10-rollback-intent.json`))
        .toBe(true);
      expect(existsSync(`${databasePath}.v10-upgrade-rolled-back.json`))
        .toBe(true);
    },
  );

  it.each([
    "after-backup",
    "after-schema",
    "after-commit",
  ] satisfies readonly HostDatabaseV10FailureStage[])(
    "restores the exact v9 source after %s failure",
    async (testFailureStage) => {
      const databasePath = fixture();
      const source = bytes(databasePath);

      await expect(coordinateHostDatabaseV10Upgrade({
        databasePath,
        testFailureStage,
      })).rejects.toMatchObject({ code: "migration_failed" });

      expect(bytes(databasePath).equals(source)).toBe(true);
      expect(existsSync(`${databasePath}.v10-upgrade-receipt.json`))
        .toBe(false);
      expect(manifestVersions(databasePath)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    },
  );

  it("rejects receipt collisions without changing the source", async () => {
    const databasePath = fixture();
    const source = bytes(databasePath);
    const receiptPath = `${databasePath}.v10-upgrade-receipt.json`;
    writeFileSync(receiptPath, "foreign artifact", { flag: "wx" });

    await expect(coordinateHostDatabaseV10Upgrade({ databasePath }))
      .rejects.toMatchObject({ code: "artifact_collision" });
    expect(bytes(databasePath).equals(source)).toBe(true);
    expect(readFileSync(receiptPath, "utf8")).toBe("foreign artifact");
  });

  it("preserves a destination raced into backup publication", async () => {
    const databasePath = fixture();
    const source = bytes(databasePath);
    let racedPath = "";

    await expect(coordinateHostDatabaseV10Upgrade({
      databasePath,
      testHooks: {
        beforeBackupPublish(destinationPath) {
          racedPath = destinationPath;
          writeFileSync(destinationPath, "foreign backup", { flag: "wx" });
        },
      },
    })).rejects.toMatchObject({ code: "backup_failed" });

    expect(bytes(databasePath).equals(source)).toBe(true);
    expect(readFileSync(racedPath, "utf8")).toBe("foreign backup");
  });

  it("restores v9 and preserves a receipt raced in after commit", async () => {
    const databasePath = fixture();
    const source = bytes(databasePath);
    let racedPath = "";

    await expect(coordinateHostDatabaseV10Upgrade({
      databasePath,
      testHooks: {
        beforeUpgradeReceiptPublish(destinationPath) {
          racedPath = destinationPath;
          writeFileSync(destinationPath, "foreign receipt", { flag: "wx" });
        },
      },
    })).rejects.toMatchObject({ code: "artifact_collision" });

    expect(bytes(databasePath).equals(source)).toBe(true);
    expect(manifestVersions(databasePath)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(readFileSync(racedPath, "utf8")).toBe("foreign receipt");
  });

  it("rejects every SQLite sidecar before reading or copying the source", async () => {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const databasePath = fixture();
      const source = bytes(databasePath);
      writeFileSync(`${databasePath}${suffix}`, "active", { flag: "wx" });

      await expect(coordinateHostDatabaseV10Upgrade({ databasePath }))
        .rejects.toMatchObject({ code: "active_sidecar" });
      expect(bytes(databasePath).equals(source)).toBe(true);
      expect(existsSync(`${databasePath}.pre-v9-to-v10.bak`)).toBe(false);
    }
  });

  it("treats dangling sidecar and artifact links as occupied path entries", async () => {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const sidecarDatabasePath = fixture();
      const sidecarSource = bytes(sidecarDatabasePath);
      const sidecarPath = `${sidecarDatabasePath}${suffix}`;
      createDanglingLink(sidecarPath);
      expect(existsSync(sidecarPath)).toBe(false);
      expect(lstatSync(sidecarPath).isSymbolicLink()).toBe(true);
      await expect(coordinateHostDatabaseV10Upgrade({
        databasePath: sidecarDatabasePath,
      })).rejects.toMatchObject({ code: "active_sidecar" });
      expect(bytes(sidecarDatabasePath).equals(sidecarSource)).toBe(true);
      expect(lstatSync(sidecarPath).isSymbolicLink()).toBe(true);
      expect(existsSync(`${sidecarDatabasePath}.pre-v9-to-v10.bak`))
        .toBe(false);
    }

    const artifactDatabasePath = fixture();
    const artifactSource = bytes(artifactDatabasePath);
    createDanglingLink(
      `${artifactDatabasePath}.v10-upgrade-receipt.json`,
    );
    expect(existsSync(
      `${artifactDatabasePath}.v10-upgrade-receipt.json`,
    )).toBe(false);
    await expect(coordinateHostDatabaseV10Upgrade({
      databasePath: artifactDatabasePath,
    })).rejects.toMatchObject({ code: "artifact_collision" });
    expect(bytes(artifactDatabasePath).equals(artifactSource)).toBe(true);
    expect(lstatSync(
      `${artifactDatabasePath}.v10-upgrade-receipt.json`,
    ).isSymbolicLink()).toBe(true);
  });

  it("rejects a live writer and a hard-linked source", async () => {
    const databasePath = fixture();
    const live = new AgentHostDatabase(databasePath, {
      testTargetSchemaVersion: 9,
    });
    try {
      await expect(coordinateHostDatabaseV10Upgrade({ databasePath }))
        .rejects.toMatchObject({ code: "upgrade_invalid" });
    } finally {
      live.close();
    }

    const hardLinkedPath = fixture();
    linkSync(hardLinkedPath, `${hardLinkedPath}.alias`);
    await expect(coordinateHostDatabaseV10Upgrade({
      databasePath: hardLinkedPath,
    })).rejects.toMatchObject({ code: "upgrade_invalid" });
  });

  it("rejects rollback after a write and preserves both images", async () => {
    const databasePath = fixture();
    await coordinateHostDatabaseV10Upgrade({ databasePath });
    const backupPath = `${databasePath}.pre-v9-to-v10.bak`;
    const backupBefore = bytes(backupPath);
    const database = new Database(databasePath, { fileMustExist: true });
    database.prepare(
      `INSERT INTO outbox_events(
         event_id, aggregate_type, aggregate_id, aggregate_version,
         event_type, payload_json, created_at
       ) VALUES (?, ?, ?, 1, ?, '{}', ?)`,
    ).run(
      "event:v10-post-write",
      "v10-canary",
      "v10-canary",
      "v10.canary.recorded",
      "2026-08-06T00:00:00.000Z",
    );
    database.close();
    const currentAfterWrite = bytes(databasePath);

    await expect(coordinateHostDatabaseV10Rollback({ databasePath }))
      .rejects.toMatchObject({ code: "post_migration_write_detected" });
    expect(bytes(databasePath).equals(currentAfterWrite)).toBe(true);
    expect(bytes(backupPath).equals(backupBefore)).toBe(true);
    expect(existsSync(`${databasePath}.v10-upgrade-receipt.json`)).toBe(true);
  });

  it("does not overwrite a path raced into rollback displacement", async () => {
    const databasePath = fixture();
    await coordinateHostDatabaseV10Upgrade({ databasePath });
    const migrated = bytes(databasePath);
    let racedPath = "";

    await expect(coordinateHostDatabaseV10Rollback({
      databasePath,
      testHooks: {
        beforeDisplacedPublish(destinationPath) {
          racedPath = destinationPath;
          writeFileSync(destinationPath, "foreign displaced", {
            flag: "wx",
          });
        },
      },
    })).rejects.toMatchObject({ code: "rollback_invalid" });

    expect(bytes(databasePath).equals(migrated)).toBe(true);
    expect(readFileSync(racedPath, "utf8")).toBe("foreign displaced");
    await expect(coordinateHostDatabaseV10Rollback({ databasePath }))
      .resolves.toMatchObject({ targetSchemaVersion: 9 });
  });

  it("keeps the canonical database path present until the atomic replacement", async () => {
    const databasePath = fixture();
    await coordinateHostDatabaseV10Upgrade({ databasePath });
    const migrated = bytes(databasePath);
    let displacedPath = "";

    await expect(coordinateHostDatabaseV10Rollback({
      databasePath,
      testHooks: {
        afterDisplacedPublish(candidate, canonicalPath) {
          displacedPath = candidate;
          expect(canonicalPath).toBe(databasePath);
          expect(existsSync(databasePath)).toBe(true);
          expect(bytes(databasePath).equals(migrated)).toBe(true);
          expect(bytes(candidate).equals(migrated)).toBe(true);
          expect(statSync(databasePath, { bigint: true }).nlink).toBe(2n);
          expect(statSync(candidate, { bigint: true }).nlink).toBe(2n);
          throw new Error("injected before atomic replacement");
        },
      },
    })).rejects.toMatchObject({ code: "rollback_invalid" });

    expect(existsSync(databasePath)).toBe(true);
    expect(bytes(databasePath).equals(migrated)).toBe(true);
    expect(existsSync(displacedPath)).toBe(false);
    await expect(coordinateHostDatabaseV10Rollback({ databasePath }))
      .resolves.toMatchObject({ targetSchemaVersion: 9 });
  });

  it("atomically restores the prior image after a post-replacement failure", async () => {
    const databasePath = fixture();
    const source = bytes(databasePath);
    await coordinateHostDatabaseV10Upgrade({ databasePath });
    const migrated = bytes(databasePath);
    let displacedPath = "";

    await expect(coordinateHostDatabaseV10Rollback({
      databasePath,
      testHooks: {
        afterAtomicReplacement(candidate, canonicalPath) {
          displacedPath = candidate;
          expect(existsSync(canonicalPath)).toBe(true);
          expect(bytes(canonicalPath).equals(source)).toBe(true);
          expect(bytes(candidate).equals(migrated)).toBe(true);
          expect(statSync(canonicalPath, { bigint: true }).nlink).toBe(1n);
          expect(statSync(candidate, { bigint: true }).nlink).toBe(1n);
          throw new Error("injected after atomic replacement");
        },
      },
    })).rejects.toMatchObject({ code: "rollback_invalid" });

    expect(existsSync(databasePath)).toBe(true);
    expect(bytes(databasePath).equals(migrated)).toBe(true);
    expect(existsSync(displacedPath)).toBe(false);
    await expect(coordinateHostDatabaseV10Rollback({ databasePath }))
      .resolves.toMatchObject({ targetSchemaVersion: 9 });
  });

  it("rejects a changed target fingerprint and preserves the backup", async () => {
    const databasePath = fixture();
    await coordinateHostDatabaseV10Upgrade({ databasePath });
    const backupPath = `${databasePath}.pre-v9-to-v10.bak`;
    const backupBefore = bytes(backupPath);
    const database = new Database(databasePath, { fileMustExist: true });
    database.exec("DROP INDEX outbox_events_assistant_schedule_history_v10");
    database.close();
    const changedTarget = bytes(databasePath);

    await expect(coordinateHostDatabaseV10Rollback({ databasePath }))
      .rejects.toMatchObject({ code: "verification_failed" });
    expect(bytes(databasePath).equals(changedTarget)).toBe(true);
    expect(bytes(backupPath).equals(backupBefore)).toBe(true);
  });

  it("provides strict non-interactive upgrade and rollback CLI contracts", async () => {
    expect(await runHostDatabaseV10UpgradeCli(["unexpected"], {
      NODE_ENV: "test",
    }))
      .toMatchObject({ exitCode: 2 });
    const databasePath = fixture();
    const upgraded = await runHostDatabaseV10UpgradeCli([], {
      NODE_ENV: "test",
      ARI_AGENT_HOST_DB: databasePath,
    });
    expect(upgraded.exitCode).toBe(0);
    expect(JSON.parse(upgraded.stdout)).toMatchObject({
      schemaVersion: 1,
      ok: true,
      receipt: { targetSchemaVersion: 10 },
    });
    const rolledBack = await runHostDatabaseV10RollbackCli([], {
      NODE_ENV: "test",
      ARI_AGENT_HOST_DB: databasePath,
    });
    expect(rolledBack.exitCode).toBe(0);
    expect(JSON.parse(rolledBack.stdout)).toMatchObject({
      schemaVersion: 1,
      ok: true,
      receipt: { targetSchemaVersion: 9 },
    });
  });
});

function fixture(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "ari-v10-upgrade-"));
  directories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const database = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 9,
  });
  database.transitionState({
    aggregateType: "v10-fixture",
    aggregateId: "v10-fixture",
    expectedVersion: 0,
    nextState: "ready",
    statePayload: { ready: true },
    eventType: "v10.fixture.created",
    eventPayload: {},
    idempotencyKey: "v10-fixture:create",
    commandPayload: { action: "create" },
  });
  database.close();
  return databasePath;
}

function bytes(filePath: string): Buffer {
  return readFileSync(filePath);
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function createDanglingLink(linkPath: string): void {
  const missingTarget = path.join(
    path.dirname(linkPath),
    `missing-${path.basename(linkPath)}`,
  );
  symlinkSync(
    missingTarget,
    linkPath,
    process.platform === "win32" ? "junction" : "file",
  );
}

function manifestVersions(databasePath: string): number[] {
  const database = new Database(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return (database.prepare(
      "SELECT version FROM schema_migrations ORDER BY version",
    ).all() as Array<{ version: number }>).map((row) => row.version);
  } finally {
    database.close();
  }
}
