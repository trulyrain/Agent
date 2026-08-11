import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { recoverStoppedHostDatabaseWal } from
  "./host-database-wal-recovery";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function crashImage(schemaVersion = 10): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "ari-wal-recovery-"));
  directories.push(directory);
  const livePath = path.join(directory, "live.db");
  new AgentHostDatabase(livePath, {
    testTargetSchemaVersion: schemaVersion as 10 | 11,
  }).close();
  const live = new Database(livePath);
  live.pragma("journal_mode = WAL");
  live.pragma("wal_autocheckpoint = 0");
  live.pragma("application_id = 424242");
  const targetPath = path.join(directory, "target.db");
  copyFileSync(livePath, targetPath);
  copyFileSync(`${livePath}-wal`, `${targetPath}-wal`);
  copyFileSync(`${livePath}-shm`, `${targetPath}-shm`);
  live.close();
  return targetPath;
}

describe("stopped Host WAL recovery", () => {
  it("backs up and checkpoints an exact schema-v10 crash image", async () => {
    const databasePath = crashImage();
    const receipt = await recoverStoppedHostDatabaseWal({ databasePath });
    expect(receipt).toMatchObject({
      recovered: true,
      databaseSchemaVersion: 10,
      recoveredSidecarCount: 2,
      writesPerformed: true,
      secretsRead: false,
    });
    expect(existsSync(path.join(path.dirname(databasePath), receipt.backupBasename)))
      .toBe(true);
    expect(existsSync(`${databasePath}-wal`)).toBe(false);
    expect(existsSync(`${databasePath}-shm`)).toBe(false);
    const recovered = new Database(databasePath, { readonly: true });
    expect(recovered.pragma("application_id", { simple: true })).toBe(424242);
    recovered.close();
  });

  it("does not mutate a database without crash sidecars", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "ari-wal-recovery-"));
    directories.push(directory);
    const databasePath = path.join(directory, "clean.db");
    new AgentHostDatabase(databasePath, { testTargetSchemaVersion: 10 }).close();
    await expect(recoverStoppedHostDatabaseWal({ databasePath }))
      .rejects.toMatchObject({ code: "sidecar_absent" });
  });

  it("refuses a crash image with a different schema version", async () => {
    const databasePath = crashImage(11);
    await expect(recoverStoppedHostDatabaseWal({ databasePath }))
      .rejects.toMatchObject({ code: "source_invalid" });
  });
});
