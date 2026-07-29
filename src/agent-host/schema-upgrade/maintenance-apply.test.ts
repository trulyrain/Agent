import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AriJsonStore } from "../../server/store";
import {
  MAINTENANCE_ARTIFACT_BASENAMES,
  NODE_MAINTENANCE_ARTIFACT_FILE_SYSTEM,
  readMaintenanceArtifactFile,
  type MaintenanceArtifactPublishFileSystem,
} from "./maintenance-artifacts";
import {
  applyMaintenanceUpgrade,
} from "./maintenance-apply";
import { inspectMaintenanceState } from "./maintenance-inspect";

const temporaryDirectories: string[] = [];
const TEST_ENVIRONMENT = { NODE_ENV: "test" } satisfies NodeJS.ProcessEnv;
const FIXED_NOW = () => new Date("2026-07-21T00:00:00.000Z");

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("durable maintenance apply", () => {
  it("publishes strict v2 identities and receipt before the final activation marker", async () => {
    const fixture = await sourceFixture();
    const ariBefore = await readFile(fixture.ariStorePath);

    await expect(
      applyMaintenanceUpgrade({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        fileSystem: provenFileSystem(),
        now: FIXED_NOW,
      }),
    ).resolves.toEqual({
      schemaVersion: 1,
      status: "active",
      code: "apply_complete",
    });

    const backup = readMaintenanceArtifactFile(
      path.join(
        fixture.directory,
        MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
      ),
      "backup-identity",
    );
    const receipt = readMaintenanceArtifactFile(
      path.join(
        fixture.directory,
        MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
      ),
      "upgrade-receipt",
    );
    const activation = readMaintenanceArtifactFile(
      path.join(
        fixture.directory,
        MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
      ),
      "activation-marker",
    );
    expect(backup.artifactType).toBe("backup-identity");
    expect(receipt.artifactType).toBe("upgrade-receipt");
    expect(activation.artifactType).toBe("activation-marker");
    expect(backup.operationId).toBe(receipt.operationId);
    expect(activation.operationId).toBe(receipt.operationId);
    expect(backup.pathBindingSha256).toBe(receipt.pathBindingSha256);
    expect(activation.pathBindingSha256).toBe(receipt.pathBindingSha256);
    expect(await readFile(fixture.ariStorePath)).toEqual(ariBefore);
    expect(await inspectFixture(fixture)).toEqual({
      schemaVersion: 1,
      status: "active",
      code: "migration_active",
    });
    expect(await publicArtifactNames(fixture)).toEqual([
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
      MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    ].sort());
    expect(await readdir(fixture.directory)).not.toContain(
      `${path.basename(fixture.hostDatabasePath)}.v4-upgrade-receipt.json`,
    );
  });

  it.each([
    ["after-backup-identity", "recovery_required", "artifact_set_invalid"],
    ["after-upgrade-receipt", "migrated_inactive", "migration_inactive"],
    ["before-activation", "migrated_inactive", "migration_inactive"],
  ] as const)(
    "leaves a deterministic %s crash state",
    async (testFailureStage, status, code) => {
      const fixture = await sourceFixture();

      await expect(
        applyMaintenanceUpgrade({
          ariStorePath: fixture.ariStorePath,
          hostDatabasePath: fixture.hostDatabasePath,
          fileSystem: provenFileSystem(),
          now: FIXED_NOW,
          testFailureStage,
        }),
      ).rejects.toMatchObject({ code: "apply_interrupted" });

      expect(await inspectFixture(fixture)).toEqual({
        schemaVersion: 1,
        status,
        code,
      });
      expect(await readdir(fixture.directory)).not.toContain(
        `${path.basename(fixture.hostDatabasePath)}.v4-upgrade-receipt.json`,
      );
    },
  );

  it("preserves coordinator rollback and publishes no public artifact on migration failure", async () => {
    const fixture = await sourceFixture();
    const ariBefore = await readFile(fixture.ariStorePath);
    const hostBefore = await readFile(fixture.hostDatabasePath);

    await expect(
      applyMaintenanceUpgrade({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        fileSystem: provenFileSystem(),
        now: FIXED_NOW,
        testCoordinatorFailureStage: "after-migration-v4",
      }),
    ).rejects.toMatchObject({ code: "apply_migration_failed" });

    expect(await readFile(fixture.ariStorePath)).toEqual(ariBefore);
    expect(await readFile(fixture.hostDatabasePath)).toEqual(hostBefore);
    expect(await publicArtifactNames(fixture)).toEqual([]);
    expect(await inspectFixture(fixture)).toEqual({
      schemaVersion: 1,
      status: "upgrade_required",
      code: "upgrade_ready",
    });
  });

  it.each([
    [2, "recovery_required", "artifact_set_invalid"],
    [3, "migrated_inactive", "migration_inactive"],
  ] as const)(
    "fails closed when public artifact publish call %s fails",
    async (failureCall, status, code) => {
      const fixture = await sourceFixture();
      let publishCount = 0;
      const fileSystem = provenFileSystem({
        publishNoReplace: (temporaryPath, destinationPath) => {
          publishCount += 1;
          if (publishCount === failureCall) {
            throw new Error("injected publish failure");
          }
          NODE_MAINTENANCE_ARTIFACT_FILE_SYSTEM.publishNoReplace(
            temporaryPath,
            destinationPath,
          );
        },
      });

      await expect(
        applyMaintenanceUpgrade({
          ariStorePath: fixture.ariStorePath,
          hostDatabasePath: fixture.hostDatabasePath,
          fileSystem,
          now: FIXED_NOW,
        }),
      ).rejects.toMatchObject({ code: "apply_publish_failed" });

      expect(await inspectFixture(fixture)).toEqual({
        schemaVersion: 1,
        status,
        code,
      });
    },
  );

  it("rejects missing publication capability before migration with zero writes", async () => {
    const fixture = await sourceFixture();
    const before = await sourceSnapshot(fixture);

    await expect(
      applyMaintenanceUpgrade({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({
      code: "apply_capability_unavailable",
    });

    expect(await sourceSnapshot(fixture)).toEqual(before);
  });

  it("never clobbers a pre-existing public artifact or starts migration", async () => {
    const fixture = await sourceFixture();
    const destinationPath = path.join(
      fixture.directory,
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    );
    const sentinel = "pre-existing-public-artifact-canary";
    await writeFile(destinationPath, sentinel, "utf8");
    const hostBefore = await readFile(fixture.hostDatabasePath);

    await expect(
      applyMaintenanceUpgrade({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        fileSystem: provenFileSystem(),
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({ code: "apply_artifact_conflict" });

    expect(await readFile(destinationPath, "utf8")).toBe(sentinel);
    expect(await readFile(fixture.hostDatabasePath)).toEqual(hostBefore);
  });
});

interface ApplyFixture {
  directory: string;
  ariStorePath: string;
  hostDatabasePath: string;
}

async function sourceFixture(): Promise<ApplyFixture> {
  const directory = await mkdtemp(
    path.join(process.cwd(), ".ari-maintenance-apply-"),
  );
  temporaryDirectories.push(directory);
  const store = new AriJsonStore({
    dataDir: path.join(directory, "ari-data"),
    registryEnvironment: { ARI_DEMO_MODE: "true" },
  });
  await store.initialize();
  const hostDatabasePath = path.join(directory, "agent-host.sqlite");
  try {
    new AgentHostDatabase(hostDatabasePath, {
      testMigrationFailureAfterVersion: 3,
    });
  } catch {
    // The deterministic failure occurs after schema v3 is committed.
  }
  const database = new RawDatabase(hostDatabasePath, { fileMustExist: true });
  database.pragma("journal_mode = DELETE");
  database.close();
  return {
    directory,
    ariStorePath: path.join(directory, "ari-data", "ari.json"),
    hostDatabasePath,
  };
}

function provenFileSystem(
  overrides: Partial<MaintenanceArtifactPublishFileSystem> = {},
): MaintenanceArtifactPublishFileSystem {
  return {
    capability: {
      schemaVersion: 1,
      enabled: true,
      noReplaceStrategy: "hard-link",
      directoryDurability: "runtime-fsync-required",
      reason: "runtime-verification-required",
    },
    randomUuid: randomUUID,
    writeExclusiveDurableTemporaryFile:
      NODE_MAINTENANCE_ARTIFACT_FILE_SYSTEM.writeExclusiveDurableTemporaryFile,
    publishNoReplace:
      NODE_MAINTENANCE_ARTIFACT_FILE_SYSTEM.publishNoReplace,
    removeTemporaryIfExists:
      NODE_MAINTENANCE_ARTIFACT_FILE_SYSTEM.removeTemporaryIfExists,
    syncDirectory: () => undefined,
    ...overrides,
  };
}

async function inspectFixture(fixture: ApplyFixture) {
  return inspectMaintenanceState({
    ariStorePath: fixture.ariStorePath,
    hostDatabasePath: fixture.hostDatabasePath,
    environment: TEST_ENVIRONMENT,
  });
}

async function publicArtifactNames(fixture: ApplyFixture): Promise<string[]> {
  const known = new Set(Object.values(MAINTENANCE_ARTIFACT_BASENAMES));
  return (await readdir(fixture.directory))
    .filter((name) => known.has(name as never))
    .sort();
}

async function sourceSnapshot(fixture: ApplyFixture): Promise<{
  names: string[];
  ari: Buffer;
  host: Buffer;
}> {
  return {
    names: (await readdir(fixture.directory)).sort(),
    ari: await readFile(fixture.ariStorePath),
    host: await readFile(fixture.hostDatabasePath),
  };
}
