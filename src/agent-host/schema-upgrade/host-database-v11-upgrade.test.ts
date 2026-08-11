import { randomUUID } from "node:crypto";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import {
  ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_CHECKSUM,
  ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_REQUIRED_OBJECTS,
} from "../schedules/assistant-notification-index-schema-v11";
import {
  coordinateHostDatabaseV11Rollback,
  coordinateHostDatabaseV11Upgrade,
} from "./host-database-v11-upgrade";
import {
  runHostDatabaseV11RollbackCli,
  runHostDatabaseV11UpgradeCli,
} from "./host-database-v11-upgrade-cli";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("AC-10G-4 Host database v10 to v11 offline index upgrade", () => {
  it("upgrades exact v10, publishes all notification indexes and opens v11", async () => {
    const databasePath = v10Fixture();
    const receipt = await coordinateHostDatabaseV11Upgrade({ databasePath });
    expect(receipt).toMatchObject({
      schemaVersion: 1,
      sourceSchemaVersion: 10,
      targetSchemaVersion: 11,
      migrationChecksum: ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_CHECKSUM,
    });

    const sqlite = new Database(databasePath, { readonly: true });
    const names = sqlite.prepare(
      `SELECT name FROM sqlite_schema
       WHERE type = 'index' AND name LIKE '%assistant_notification%_v11'
       ORDER BY name`,
    ).all().map((row) => (row as { name: string }).name);
    sqlite.close();
    expect(names).toEqual(
      [...ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_REQUIRED_OBJECTS].sort(),
    );

    const migrated = new AgentHostDatabase(databasePath);
    expect(migrated.schemaVersion).toBe(11);
    migrated.close();
  });

  it("rolls schema-only v11 back to v10 without deleting post-upgrade data", async () => {
    const databasePath = v10Fixture();
    await coordinateHostDatabaseV11Upgrade({ databasePath });
    const migrated = new AgentHostDatabase(databasePath);
    migrated.transitionAssistantNotificationState({
      aggregateType: "assistant-notification",
      aggregateId: "assistant-notification:post-upgrade",
      expectedVersion: 0,
      nextState: "unread",
      statePayload: notification("assistant-notification:post-upgrade"),
      eventType: "assistant.notification.completed",
      eventPayload: { kind: "completed" },
      idempotencyKey: "notification:v11:post-upgrade",
      commandPayload: { action: "seed" },
    });
    migrated.close();

    const receipt = await coordinateHostDatabaseV11Rollback({ databasePath });
    expect(receipt).toMatchObject({
      sourceSchemaVersion: 11,
      targetSchemaVersion: 10,
    });
    const rolledBack = new AgentHostDatabase(databasePath, {
      testTargetSchemaVersion: 10,
    });
    expect(rolledBack.aggregateState(
      "assistant-notification",
      "assistant-notification:post-upgrade",
    )).toBeDefined();
    rolledBack.close();
  });

  it("rolls back an injected DDL failure and remains an exact v10 image", async () => {
    const databasePath = v10Fixture();
    await expect(coordinateHostDatabaseV11Upgrade({
      databasePath,
      failAfterSchema: true,
    })).rejects.toMatchObject({
      code: "migration_failed",
    });
    const database = new AgentHostDatabase(databasePath, {
      testTargetSchemaVersion: 10,
    });
    expect(database.schemaVersion).toBe(10);
    database.close();
  });

  it("reconciles a repeated upgrade and rollback from durable receipts", async () => {
    const databasePath = v10Fixture();
    const upgraded = await coordinateHostDatabaseV11Upgrade({ databasePath });
    expect(await coordinateHostDatabaseV11Upgrade({ databasePath }))
      .toEqual(upgraded);
    const rolledBack = await coordinateHostDatabaseV11Rollback({ databasePath });
    expect(await coordinateHostDatabaseV11Rollback({ databasePath }))
      .toEqual(rolledBack);
  });

  it("rejects active sidecars and hard-linked database paths before DDL", async () => {
    const sidecarDatabasePath = v10Fixture();
    writeFileSync(`${sidecarDatabasePath}-wal`, "canary", "utf8");
    await expect(coordinateHostDatabaseV11Upgrade({
      databasePath: sidecarDatabasePath,
    })).rejects.toMatchObject({ code: "active_sidecar" });

    const hardLinkedDatabasePath = v10Fixture();
    linkSync(hardLinkedDatabasePath, `${hardLinkedDatabasePath}.alias`);
    await expect(coordinateHostDatabaseV11Upgrade({
      databasePath: hardLinkedDatabasePath,
    })).rejects.toMatchObject({ code: "upgrade_invalid" });
  });

  it("provides bounded CLI upgrade and rollback receipts", async () => {
    const databasePath = v10Fixture();
    const upgraded = await runHostDatabaseV11UpgradeCli([], {
      ARI_AGENT_HOST_DB: databasePath,
      NODE_ENV: "test",
    });
    expect(upgraded.exitCode).toBe(0);
    expect(JSON.parse(upgraded.stdout)).toMatchObject({
      schemaVersion: 1,
      ok: true,
      receipt: { sourceSchemaVersion: 10, targetSchemaVersion: 11 },
    });
    const rolledBack = await runHostDatabaseV11RollbackCli([], {
      ARI_AGENT_HOST_DB: databasePath,
      NODE_ENV: "test",
    });
    expect(rolledBack.exitCode).toBe(0);
    expect(JSON.parse(rolledBack.stdout)).toMatchObject({
      schemaVersion: 1,
      ok: true,
      receipt: { sourceSchemaVersion: 11, targetSchemaVersion: 10 },
    });
    expect(await runHostDatabaseV11UpgradeCli(["unexpected"], {
      ARI_AGENT_HOST_DB: databasePath,
      NODE_ENV: "test",
    })).toMatchObject({ exitCode: 2 });
  });
});

function v10Fixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "ari-v11-upgrade-"));
  directories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const database = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 10,
  });
  database.close();
  return databasePath;
}

function notification(notificationId: string) {
  const now = "2026-08-09T00:00:00.000Z";
  return {
    schemaVersion: 1,
    notificationId,
    version: 1,
    source: {
      sourceKind: "scheduled-work",
      executionRef: `sha256:${"1".repeat(64)}`,
      dispatchRef: `sha256:${"2".repeat(64)}`,
      scheduleRef: `sha256:${"3".repeat(64)}`,
      scheduleVersion: 1,
      projectId: randomUUID(),
      threadId: randomUUID(),
      runId: `scheduled-run:${"4".repeat(48)}`,
    },
    kind: "completed",
    outcomeCode: "completed",
    state: "unread",
    deliveries: {
      browser: { state: "disabled" },
      desktop: { state: "disabled" },
    },
    createdAt: now,
    updatedAt: now,
  };
}
