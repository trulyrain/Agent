import { createHash } from "node:crypto";
import {
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AriJsonStore } from "../../server/store";
import {
  MaintenanceInspectError,
  inspectMaintenanceState,
} from "./maintenance-inspect";
import {
  MAINTENANCE_ARTIFACT_BASENAMES,
  maintenanceArtifactPathBindingHash,
  maintenanceDeactivatedMarkerBasename,
  readMaintenanceArtifactFile,
  serializeMaintenanceArtifact,
  type ActivationMarkerV1,
  type BackupIdentityV2,
  type DeactivatedMarkerV1,
  type MaintenanceArtifactDocument,
  type RestoreIntentV2,
  type RestoredReceiptV2,
  type UpgradeReceiptV2,
} from "./maintenance-artifacts";

const temporaryDirectories: string[] = [];
const TEST_ENVIRONMENT = { NODE_ENV: "test" } satisfies NodeJS.ProcessEnv;

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("maintenance state inspection", () => {
  it.each([1, 2, 3] as const)(
    "classifies an exact v%s source with no artifacts as upgrade_required without writes",
    async (version) => {
      const fixture = await sourceFixture(version);
      const before = await fixtureSnapshot(fixture);

      await expect(
        inspectMaintenanceState({
          ariStorePath: fixture.ariStorePath,
          hostDatabasePath: fixture.hostDatabasePath,
          environment: TEST_ENVIRONMENT,
        }),
      ).resolves.toEqual({
        schemaVersion: 1,
        status: "upgrade_required",
        code: "upgrade_ready",
      });

      expect(await fixtureSnapshot(fixture)).toEqual(before);
    },
  );

  it("uses only ARI_DATA_DIR and ARI_AGENT_HOST_DB when explicit paths are absent", async () => {
    const fixture = await sourceFixture(3);
    await expect(
      inspectMaintenanceState({
        environment: {
          NODE_ENV: "test",
          ARI_DATA_DIR: fixture.ariDataDirectory,
          ARI_AGENT_HOST_DB: fixture.hostDatabasePath,
          ARI_AGENT_HOST_TOKEN: "must-not-be-read-or-projected",
        },
      }),
    ).resolves.toMatchObject({
      status: "upgrade_required",
      code: "upgrade_ready",
    });
  });

  it.each([
    ["legacy-receipt", "legacy_receipt_present"],
    ["unknown-artifact", "artifact_unknown"],
    ["sidecar", "source_not_quiescent"],
    ["lock", "source_not_quiescent"],
  ] as const)(
    "fails closed as recovery_required for %s",
    async (condition, expectedCode) => {
      const fixture = await sourceFixture(3);
      if (condition === "legacy-receipt") {
        await writeFile(
          `${fixture.hostDatabasePath}.v4-upgrade-receipt.json`,
          "{}",
        );
      } else if (condition === "unknown-artifact") {
        await writeFile(
          path.join(
            fixture.directory,
            "ari-schema-upgrade.future.v99.json",
          ),
          "{}",
        );
      } else if (condition === "sidecar") {
        await writeFile(`${fixture.hostDatabasePath}-wal`, Buffer.alloc(0));
      } else {
        await writeFile(
          `${fixture.hostDatabasePath}.offline-maintenance.lock`,
          "lock-canary",
        );
      }

      await expect(
        inspectMaintenanceState({
          ariStorePath: fixture.ariStorePath,
          hostDatabasePath: fixture.hostDatabasePath,
          environment: TEST_ENVIRONMENT,
        }),
      ).resolves.toEqual({
        schemaVersion: 1,
        status: "recovery_required",
        code: expectedCode,
      });
    },
  );

  it("rejects missing path configuration with a fixed safe code", async () => {
    await expect(
      inspectMaintenanceState({ environment: TEST_ENVIRONMENT }),
    ).rejects.toMatchObject({
      code: "inspect_invalid_input",
    });
  });

  it("maps a corrupt Host source to a fixed code without leaking source contents", async () => {
    const fixture = await sourceFixture(3);
    await writeFile(
      fixture.hostDatabasePath,
      "secret-looking-corrupt-source-canary",
      "utf8",
    );

    let captured: unknown;
    try {
      await inspectMaintenanceState({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        environment: TEST_ENVIRONMENT,
      });
    } catch (error) {
      captured = error;
    }
    expect(captured).toMatchObject({
      code: "inspect_source_invalid",
    });
    expect(String(captured)).not.toContain("secret-looking");
    expect(String(captured)).not.toContain(fixture.directory);
  });

  it.each([
    ["migrated_inactive", "migration_inactive"],
    ["active", "migration_active"],
    ["restore_in_progress", "restore_pending"],
    ["restored", "restore_complete"],
  ] as const)(
    "classifies the strict %s artifact graph",
    async (status, code) => {
      const fixture = await migratedFixture();
      await writeArtifactGraph(fixture, status);

      await expect(
        inspectMaintenanceState({
          ariStorePath: fixture.ariStorePath,
          hostDatabasePath: fixture.hostDatabasePath,
          environment: TEST_ENVIRONMENT,
        }),
      ).resolves.toEqual({ schemaVersion: 1, status, code });
    },
  );

  it("requires a strict artifact set for a v4 database", async () => {
    const fixture = await migratedFixture();
    await expect(
      inspectMaintenanceState({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        environment: TEST_ENVIRONMENT,
      }),
    ).resolves.toEqual({
      schemaVersion: 1,
      status: "recovery_required",
      code: "artifact_set_invalid",
    });
  });

  it("treats an exact V2 intent plus deactivated marker as restore_in_progress", async () => {
    const fixture = await migratedFixture();
    await writeArtifactGraph(fixture, "restore_deactivated");

    await expect(
      inspectMaintenanceState({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        environment: TEST_ENVIRONMENT,
      }),
    ).resolves.toEqual({
      schemaVersion: 1,
      status: "restore_in_progress",
      code: "restore_pending",
    });
  });

  it("classifies a legacy V1 restore intent as recovery_required", async () => {
    const fixture = await migratedFixture();
    await writeArtifactGraph(fixture, "restore_in_progress");
    const intentPath = path.join(
      fixture.directory,
      MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
    );
    const intent = readMaintenanceArtifactFile(intentPath, "restore-intent");
    if (
      intent.artifactType !== "restore-intent" ||
      intent.schemaVersion !== 2
    ) {
      throw new Error("unexpected restore intent type");
    }
    const legacyIntent = {
      artifactType: "restore-intent" as const,
      schemaVersion: 1 as const,
      operationId: intent.operationId,
      pathBindingSha256: intent.pathBindingSha256,
      restoreId: intent.restoreId,
      upgradeReceiptBasename: intent.upgradeReceiptBasename,
      upgradeReceiptSha256: intent.upgradeReceiptSha256,
      backupIdentityBasename: intent.backupIdentityBasename,
      backupIdentitySha256: intent.backupIdentitySha256,
      requestedAt: intent.requestedAt,
    };
    await writeFile(
      intentPath,
      serializeMaintenanceArtifact(
        legacyIntent,
        legacyIntent.pathBindingSha256,
      ),
      "utf8",
    );

    await expect(
      inspectMaintenanceState({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        environment: TEST_ENVIRONMENT,
      }),
    ).resolves.toEqual({
      schemaVersion: 1,
      status: "recovery_required",
      code: "identity_mismatch",
    });
  });

  it.each([
    ["operationId", "33333333-3333-4333-8333-333333333333", "identity_mismatch"],
    ["restoreIntentSha256", "f".repeat(64), "identity_mismatch"],
    ["upgradeReceiptSha256", "e".repeat(64), "identity_mismatch"],
    ["activationMarkerSha256", "d".repeat(64), "identity_mismatch"],
    ["pathBindingSha256", "c".repeat(64), "artifact_invalid"],
  ] as const)(
    "fails closed for a forged deactivated marker %s",
    async (field, value, code) => {
      const fixture = await migratedFixture();
      await writeArtifactGraph(fixture, "restore_deactivated");
      const markerPath = path.join(
        fixture.directory,
        maintenanceDeactivatedMarkerBasename(
          "22222222-2222-4222-8222-222222222222",
        ),
      );
      const marker = readMaintenanceArtifactFile(
        markerPath,
        "deactivated-marker",
      );
      if (marker.artifactType !== "deactivated-marker") {
        throw new Error("unexpected deactivated marker type");
      }
      const forged = { ...marker, [field]: value };
      await writeFile(
        markerPath,
        serializeMaintenanceArtifact(forged, forged.pathBindingSha256),
        "utf8",
      );

      await expect(
        inspectMaintenanceState({
          ariStorePath: fixture.ariStorePath,
          hostDatabasePath: fixture.hostDatabasePath,
          environment: TEST_ENVIRONMENT,
        }),
      ).resolves.toEqual({
        schemaVersion: 1,
        status: "recovery_required",
        code,
      });
    },
  );

  it("rejects a marker whose filename restore id differs from its strict body", async () => {
    const fixture = await migratedFixture();
    await writeArtifactGraph(fixture, "restore_deactivated");
    const originalPath = path.join(
      fixture.directory,
      maintenanceDeactivatedMarkerBasename(
        "22222222-2222-4222-8222-222222222222",
      ),
    );
    const wrongPath = path.join(
      fixture.directory,
      maintenanceDeactivatedMarkerBasename(
        "33333333-3333-4333-8333-333333333333",
      ),
    );
    await rename(originalPath, wrongPath);

    await expect(
      inspectMaintenanceState({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        environment: TEST_ENVIRONMENT,
      }),
    ).resolves.toEqual({
      schemaVersion: 1,
      status: "recovery_required",
      code: "identity_mismatch",
    });
  });

  it.each(["malformed", "duplicate"] as const)(
    "rejects a %s dynamic deactivated marker name",
    async (condition) => {
      const fixture = await migratedFixture();
      await writeArtifactGraph(fixture, "restore_deactivated");
      const extraName =
        condition === "malformed"
          ? "ari-schema-upgrade.deactivated.not-a-uuid.v1.json"
          : maintenanceDeactivatedMarkerBasename(
              "33333333-3333-4333-8333-333333333333",
            );
      await writeFile(path.join(fixture.directory, extraName), "{}", "utf8");

      await expect(
        inspectMaintenanceState({
          ariStorePath: fixture.ariStorePath,
          hostDatabasePath: fixture.hostDatabasePath,
          environment: TEST_ENVIRONMENT,
        }),
      ).resolves.toEqual({
        schemaVersion: 1,
        status: "recovery_required",
        code: "artifact_unknown",
      });
    },
  );

  it("rejects a corrupt or future known artifact with a fixed recovery code", async () => {
    for (const corruption of ["corrupt", "future"] as const) {
      const fixture = await migratedFixture();
      const binding = maintenanceArtifactPathBindingHash(fixture.directory);
      const destinationPath = path.join(
        fixture.directory,
        MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
      );
      await writeFile(
        destinationPath,
        corruption === "corrupt"
          ? "{"
          : canonicalFutureReceipt(binding),
        "utf8",
      );
      await writeFile(
        path.join(
          fixture.directory,
          MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
        ),
        "{}",
        "utf8",
      );

      await expect(
        inspectMaintenanceState({
          ariStorePath: fixture.ariStorePath,
          hostDatabasePath: fixture.hostDatabasePath,
          environment: TEST_ENVIRONMENT,
        }),
      ).resolves.toEqual({
        schemaVersion: 1,
        status: "recovery_required",
        code: "artifact_invalid",
      });
    }
  });

  it("detects artifact-to-source identity drift without exposing hashes", async () => {
    const fixture = await migratedFixture();
    await writeArtifactGraph(fixture, "active", true);

    const result = await inspectMaintenanceState({
      ariStorePath: fixture.ariStorePath,
      hostDatabasePath: fixture.hostDatabasePath,
      environment: TEST_ENVIRONMENT,
    });
    expect(result).toEqual({
      schemaVersion: 1,
      status: "recovery_required",
      code: "identity_mismatch",
    });
    expect(JSON.stringify(result)).not.toContain(fixture.directory);
    expect(JSON.stringify(result)).not.toMatch(/[0-9a-f]{64}/);
  });

  it("maps a missing Host source to a fixed unavailable code", async () => {
    const fixture = await sourceFixture(3);
    await rm(fixture.hostDatabasePath, { force: true });

    await expect(
      inspectMaintenanceState({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        environment: TEST_ENVIRONMENT,
      }),
    ).rejects.toMatchObject({
      code: "inspect_source_unavailable",
    });
  });
});

interface SourceFixture {
  directory: string;
  ariDataDirectory: string;
  ariStorePath: string;
  hostDatabasePath: string;
}

interface MigratedFixture extends SourceFixture {
  backupPath: string;
}

async function sourceFixture(
  version: 1 | 2 | 3,
): Promise<SourceFixture> {
  const directory = await mkdtemp(
    path.join(process.cwd(), ".ari-maintenance-inspect-"),
  );
  temporaryDirectories.push(directory);
  const ariDataDirectory = path.join(directory, "ari-data");
  const store = new AriJsonStore({
    dataDir: ariDataDirectory,
    registryEnvironment: { ARI_DEMO_MODE: "true" },
  });
  await store.initialize();
  const hostDatabasePath = path.join(directory, "agent-host.sqlite");
  createDatabaseAtVersion(hostDatabasePath, version);
  return {
    directory,
    ariDataDirectory,
    ariStorePath: path.join(ariDataDirectory, "ari.json"),
    hostDatabasePath,
  };
}

async function migratedFixture(): Promise<MigratedFixture> {
  const fixture = await sourceFixture(3);
  const backupPath = path.join(
    fixture.directory,
    "agent-host.sqlite.pre-v3-to-v4.bak",
  );
  await rename(fixture.hostDatabasePath, backupPath);
  createDatabaseAtVersion(fixture.hostDatabasePath, 4);
  return { ...fixture, backupPath };
}

function createDatabaseAtVersion(
  databasePath: string,
  version: 1 | 2 | 3 | 4,
): void {
  if (version === 4) {
    try {
      new AgentHostDatabase(databasePath, {
        testMigrationFailureAfterVersion: 4,
      });
    } catch {
      // The deterministic failure occurs after the v4 transaction.
    }
  } else {
    try {
      new AgentHostDatabase(databasePath, {
        testMigrationFailureAfterVersion: version,
      });
    } catch {
      // The deterministic failure occurs after the requested transaction.
    }
  }
  const database = new RawDatabase(databasePath, { fileMustExist: true });
  database.pragma("journal_mode = DELETE");
  const row = database
    .prepare("SELECT MAX(version) AS version FROM schema_migrations")
    .get() as { version: number };
  database.close();
  if (row.version !== version) {
    throw new Error("The Host inspection fixture version is invalid.");
  }
}

type StrictStatus =
  | "migrated_inactive"
  | "active"
  | "restore_in_progress"
  | "restore_deactivated"
  | "restored";

async function writeArtifactGraph(
  fixture: MigratedFixture,
  status: StrictStatus,
  drift = false,
): Promise<void> {
  const binding = maintenanceArtifactPathBindingHash(fixture.directory);
  const source = await identity(fixture.backupPath);
  const migrated = await identity(fixture.hostDatabasePath);
  const ari = await identity(fixture.ariStorePath);
  const operationId = "11111111-1111-4111-8111-111111111111";
  const restoreId = "22222222-2222-4222-8222-222222222222";
  const timestamp = "2026-07-21T00:00:00.000Z";
  const backup: BackupIdentityV2 = {
    artifactType: "backup-identity",
    schemaVersion: 2,
    operationId,
    pathBindingSha256: binding,
    sourceSchemaVersion: 3,
    targetSchemaVersion: 4,
    sourceBasename: path.basename(fixture.hostDatabasePath),
    backupBasename: path.basename(fixture.backupPath),
    sourceByteCount: source.byteCount,
    sourceSha256: source.sha256,
    backupByteCount: source.byteCount,
    backupSha256: source.sha256,
    createdAt: timestamp,
  };
  const backupArtifactHash = await writeArtifact(fixture.directory, backup);
  const receipt: UpgradeReceiptV2 = {
    artifactType: "upgrade-receipt",
    schemaVersion: 2,
    operationId,
    pathBindingSha256: binding,
    sourceSchemaVersion: 3,
    targetSchemaVersion: 4,
    ariStoreBasename: path.basename(fixture.ariStorePath),
    hostDatabaseBasename: path.basename(fixture.hostDatabasePath),
    backupBasename: path.basename(fixture.backupPath),
    backupIdentityBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
    activationMarkerBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    sourceAriSha256: ari.sha256,
    sourceHostSha256: source.sha256,
    migratedHostSha256: drift ? "f".repeat(64) : migrated.sha256,
    completedAt: timestamp,
  };
  const receiptArtifactHash = await writeArtifact(fixture.directory, receipt);
  if (status === "migrated_inactive") return;
  const activation: ActivationMarkerV1 = {
    artifactType: "activation-marker",
    schemaVersion: 1,
    operationId,
    pathBindingSha256: binding,
    upgradeReceiptBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    upgradeReceiptSha256: receiptArtifactHash,
    activatedAt: timestamp,
  };
  const activationArtifactHash = await writeArtifact(
    fixture.directory,
    activation,
  );
  if (status === "active") return;
  const intent: RestoreIntentV2 = {
    artifactType: "restore-intent",
    schemaVersion: 2,
    operationId,
    pathBindingSha256: binding,
    restoreId,
    upgradeReceiptBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    upgradeReceiptSha256: receiptArtifactHash,
    backupIdentityBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
    backupIdentitySha256: backupArtifactHash,
    activationMarkerBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    activationMarkerSha256: activationArtifactHash,
    deactivatedMarkerBasename:
      maintenanceDeactivatedMarkerBasename(restoreId),
    candidateBasename:
      `${path.basename(fixture.hostDatabasePath)}.restore.${restoreId}.candidate`,
    quarantineBasename:
      `${path.basename(fixture.hostDatabasePath)}.restore.${restoreId}.quarantine`,
    preRestoreHostByteCount: migrated.byteCount,
    preRestoreHostSha256: migrated.sha256,
    backupCandidateByteCount: source.byteCount,
    backupCandidateSha256: source.sha256,
    requestedAt: timestamp,
  };
  const intentArtifactHash = await writeArtifact(fixture.directory, intent);
  if (status === "restore_in_progress") return;
  const deactivated: DeactivatedMarkerV1 = {
    artifactType: "deactivated-marker",
    schemaVersion: 1,
    operationId,
    pathBindingSha256: binding,
    restoreId,
    deactivatedMarkerBasename:
      maintenanceDeactivatedMarkerBasename(restoreId),
    restoreIntentBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
    restoreIntentSha256: intentArtifactHash,
    upgradeReceiptBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    upgradeReceiptSha256: receiptArtifactHash,
    activationMarkerBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    activationMarkerSha256: activationArtifactHash,
    deactivatedAt: timestamp,
  };
  const deactivatedArtifactHash = await writeArtifact(
    fixture.directory,
    deactivated,
  );
  if (status === "restore_deactivated") return;
  await rm(fixture.hostDatabasePath, { force: true });
  await copyFile(fixture.backupPath, fixture.hostDatabasePath);
  const restoredIdentity = await identity(fixture.hostDatabasePath);
  const restored: RestoredReceiptV2 = {
    artifactType: "restored-receipt",
    schemaVersion: 2,
    operationId,
    pathBindingSha256: binding,
    restoreId,
    restoreIntentBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
    restoreIntentSha256: intentArtifactHash,
    deactivatedMarkerBasename:
      maintenanceDeactivatedMarkerBasename(restoreId),
    deactivatedMarkerSha256: deactivatedArtifactHash,
    restoredHostBasename: path.basename(fixture.hostDatabasePath),
    restoredHostByteCount: restoredIdentity.byteCount,
    restoredHostSha256: restoredIdentity.sha256,
    quarantineBasename:
      `${path.basename(fixture.hostDatabasePath)}.restore.${restoreId}.quarantine`,
    quarantineByteCount: migrated.byteCount,
    quarantineSha256: migrated.sha256,
    restoredAt: timestamp,
  };
  await writeArtifact(fixture.directory, restored);
}

async function writeArtifact(
  directory: string,
  artifact: MaintenanceArtifactDocument,
): Promise<string> {
  const basename = artifactBasename(artifact);
  const serialized = serializeMaintenanceArtifact(
    artifact,
    artifact.pathBindingSha256,
  );
  await writeFile(path.join(directory, basename), serialized, "utf8");
  return createHash("sha256").update(serialized).digest("hex");
}

function artifactBasename(artifact: MaintenanceArtifactDocument): string {
  switch (artifact.artifactType) {
    case "upgrade-receipt":
      return MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt;
    case "backup-identity":
      return MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity;
    case "activation-marker":
      return MAINTENANCE_ARTIFACT_BASENAMES.activationMarker;
    case "restore-intent":
      return MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent;
    case "deactivated-marker":
      return artifact.deactivatedMarkerBasename;
    case "restored-receipt":
      return MAINTENANCE_ARTIFACT_BASENAMES.restoredReceipt;
  }
}

function canonicalFutureReceipt(binding: string): string {
  return JSON.stringify({
    activationMarkerBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    ariStoreBasename: "ari.json",
    artifactType: "upgrade-receipt",
    backupBasename: "agent-host.sqlite.pre-v3-to-v4.bak",
    backupIdentityBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
    completedAt: "2026-07-21T00:00:00.000Z",
    hostDatabaseBasename: "agent-host.sqlite",
    migratedHostSha256: "a".repeat(64),
    operationId: "11111111-1111-4111-8111-111111111111",
    pathBindingSha256: binding,
    schemaVersion: 3,
    sourceAriSha256: "a".repeat(64),
    sourceHostSha256: "a".repeat(64),
    sourceSchemaVersion: 3,
    targetSchemaVersion: 4,
  });
}

async function identity(filePath: string): Promise<{
  byteCount: number;
  sha256: string;
}> {
  const bytes = await readFile(filePath);
  return {
    byteCount: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

async function fixtureSnapshot(fixture: SourceFixture): Promise<{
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
