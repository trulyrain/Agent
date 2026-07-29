import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { writeFileSync } from "node:fs";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AriJsonStore } from "../../server/store";
import {
  MAINTENANCE_ARTIFACT_BASENAMES,
  NODE_MAINTENANCE_ARTIFACT_FILE_SYSTEM,
  readMaintenanceArtifactFile,
  serializeMaintenanceArtifact,
  type MaintenanceArtifactPublishFileSystem,
} from "./maintenance-artifacts";
import { applyMaintenanceUpgrade } from "./maintenance-apply";
import { inspectMaintenanceState } from "./maintenance-inspect";
import {
  planMaintenanceRestore,
  recordMaintenanceDeactivation,
  type MaintenanceRestoreFailureStage,
} from "./maintenance-restore";

const temporaryDirectories: string[] = [];
const RESTORE_ID = "33333333-3333-4333-8333-333333333333";
const TEST_ENVIRONMENT = { NODE_ENV: "test" } satisfies NodeJS.ProcessEnv;
const FIXED_NOW = () => new Date("2026-07-21T00:00:00.000Z");

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("maintenance restore planning", () => {
  it("records only a strict restore intent and deterministic future path names", async () => {
    const fixture = await activeFixture();
    const ariBefore = await readFile(fixture.ariStorePath);
    const hostBefore = await readFile(fixture.hostDatabasePath);

    const plan = await planMaintenanceRestore({
      ariStorePath: fixture.ariStorePath,
      hostDatabasePath: fixture.hostDatabasePath,
      fileSystem: provenFileSystem(),
      randomUuid: () => RESTORE_ID,
      now: FIXED_NOW,
    });

    const receipt = readMaintenanceArtifactFile(
      path.join(
        fixture.directory,
        MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
      ),
      "upgrade-receipt",
    );
    const intent = readMaintenanceArtifactFile(
      path.join(
        fixture.directory,
        MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
      ),
      "restore-intent",
    );
    expect(receipt.artifactType).toBe("upgrade-receipt");
    expect(intent.artifactType).toBe("restore-intent");
    if (
      receipt.artifactType !== "upgrade-receipt" ||
      intent.artifactType !== "restore-intent" ||
      intent.schemaVersion !== 2
    ) {
      throw new Error("unexpected maintenance artifact type");
    }
    expect(plan).toMatchObject({
      schemaVersion: 1,
      status: "restore_in_progress",
      code: "restore_plan_recorded",
      upgradeId: receipt.operationId,
      restoreId: RESTORE_ID,
      pathBindingSha256: receipt.pathBindingSha256,
      candidateBasename:
        `agent-host.sqlite.restore.${RESTORE_ID}.candidate`,
      quarantineBasename:
        `agent-host.sqlite.restore.${RESTORE_ID}.quarantine`,
      deactivatedMarkerBasename:
        `ari-schema-upgrade.deactivated.${RESTORE_ID}.v1.json`,
    });
    expect(intent.operationId).toBe(plan.upgradeId);
    expect(intent.restoreId).toBe(plan.restoreId);
    expect(intent.pathBindingSha256).toBe(plan.pathBindingSha256);
    expect(intent.upgradeReceiptSha256).toBe(plan.upgradeReceiptSha256);
    expect(intent.backupIdentitySha256).toBe(plan.backupIdentitySha256);
    expect(intent.activationMarkerSha256).toBe(
      plan.activationMarkerSha256,
    );
    expect(intent.deactivatedMarkerBasename).toBe(
      plan.deactivatedMarkerBasename,
    );
    expect(intent.candidateBasename).toBe(plan.candidateBasename);
    expect(intent.quarantineBasename).toBe(plan.quarantineBasename);
    expect(intent.preRestoreHostByteCount).toBe(
      plan.preRestoreHostByteCount,
    );
    expect(intent.preRestoreHostSha256).toBe(plan.preRestoreHostSha256);
    expect(intent.backupCandidateByteCount).toBe(
      plan.backupCandidateByteCount,
    );
    expect(intent.backupCandidateSha256).toBe(
      plan.backupCandidateSha256,
    );
    expect(await readFile(fixture.ariStorePath)).toEqual(ariBefore);
    expect(await readFile(fixture.hostDatabasePath)).toEqual(hostBefore);
    for (const basename of [
      plan.candidateBasename,
      plan.quarantineBasename,
      plan.deactivatedMarkerBasename,
    ]) {
      expect(await readdir(fixture.directory)).not.toContain(basename);
    }
    expect(await inspectFixture(fixture)).toEqual({
      schemaVersion: 1,
      status: "restore_in_progress",
      code: "restore_pending",
    });
  });

  it("returns the exact existing plan idempotently without requiring a writer capability", async () => {
    const fixture = await activeFixture();
    const first = await planMaintenanceRestore({
      ariStorePath: fixture.ariStorePath,
      hostDatabasePath: fixture.hostDatabasePath,
      fileSystem: provenFileSystem(),
      randomUuid: () => RESTORE_ID,
      now: FIXED_NOW,
    });
    const before = await fixtureSnapshot(fixture);

    const repeated = await planMaintenanceRestore({
      ariStorePath: fixture.ariStorePath,
      hostDatabasePath: fixture.hostDatabasePath,
      randomUuid: () => {
        throw new Error("idempotent read must not allocate a restore id");
      },
      now: FIXED_NOW,
    });

    expect(repeated).toEqual(first);
    expect(await fixtureSnapshot(fixture)).toEqual(before);
  });

  it("fails before intent with the active graph and sources unchanged", async () => {
    const fixture = await activeFixture();
    const before = await fixtureSnapshot(fixture);

    await expect(
      planMaintenanceRestore({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        fileSystem: provenFileSystem(),
        randomUuid: () => RESTORE_ID,
        now: FIXED_NOW,
        testFailureStage: "before-intent",
      }),
    ).rejects.toMatchObject({ code: "restore_interrupted" });

    expect(await fixtureSnapshot(fixture)).toEqual(before);
    expect(await inspectFixture(fixture)).toMatchObject({ status: "active" });
  });

  it.each([
    "after-intent",
    "before-deactivation-marker",
  ] as readonly MaintenanceRestoreFailureStage[])(
    "leaves an idempotently resumable intent after %s interruption",
    async (testFailureStage) => {
      const fixture = await activeFixture();

      await expect(
        planMaintenanceRestore({
          ariStorePath: fixture.ariStorePath,
          hostDatabasePath: fixture.hostDatabasePath,
          fileSystem: provenFileSystem(),
          randomUuid: () => RESTORE_ID,
          now: FIXED_NOW,
          testFailureStage,
        }),
      ).rejects.toMatchObject({ code: "restore_interrupted" });

      expect(await inspectFixture(fixture)).toEqual({
        schemaVersion: 1,
        status: "restore_in_progress",
        code: "restore_pending",
      });
      await expect(
        planMaintenanceRestore({
          ariStorePath: fixture.ariStorePath,
          hostDatabasePath: fixture.hostDatabasePath,
          now: FIXED_NOW,
        }),
      ).resolves.toMatchObject({ restoreId: RESTORE_ID });
    },
  );

  it("rejects an unknown artifact as recovery_required without writing intent", async () => {
    const fixture = await activeFixture();
    const unknownPath = path.join(
      fixture.directory,
      "ari-schema-upgrade.unknown.v99.json",
    );
    await writeFile(unknownPath, "{}", "utf8");
    const before = await fixtureSnapshot(fixture);

    await expect(
      planMaintenanceRestore({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        fileSystem: provenFileSystem(),
        randomUuid: () => RESTORE_ID,
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({ code: "restore_recovery_required" });

    expect(await fixtureSnapshot(fixture)).toEqual(before);
    expect(await inspectFixture(fixture)).toEqual({
      schemaVersion: 1,
      status: "recovery_required",
      code: "artifact_unknown",
    });
  });

  it("keeps production plan publication disabled when no proven capability is injected", async () => {
    const fixture = await activeFixture();
    const before = await fixtureSnapshot(fixture);

    await expect(
      planMaintenanceRestore({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        randomUuid: () => RESTORE_ID,
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({ code: "restore_capability_unavailable" });

    expect(await fixtureSnapshot(fixture)).toEqual(before);
  });

  it("rejects a deterministic candidate collision before publishing intent", async () => {
    const fixture = await activeFixture();
    const collisionPath = path.join(
      fixture.directory,
      `agent-host.sqlite.restore.${RESTORE_ID}.candidate`,
    );
    await writeFile(collisionPath, "candidate-collision-canary", "utf8");

    await expect(
      planMaintenanceRestore({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        fileSystem: provenFileSystem(),
        randomUuid: () => RESTORE_ID,
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({ code: "restore_recovery_required" });
    expect(await readFile(collisionPath, "utf8")).toBe(
      "candidate-collision-canary",
    );
    expect(await readdir(fixture.directory)).not.toContain(
      MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
    );
  });

  it("publishes only an exact deactivated marker while all source bytes stay unchanged", async () => {
    const { fixture, plan } = await plannedFixture();
    const before = await fixtureSnapshot(fixture);
    const activationPath = path.join(
      fixture.directory,
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    );
    const activationBefore = await readFile(activationPath);

    const record = await recordMaintenanceDeactivation({
      ariStorePath: fixture.ariStorePath,
      hostDatabasePath: fixture.hostDatabasePath,
      fileSystem: provenFileSystem(),
      now: FIXED_NOW,
    });

    expect(record).toMatchObject({
      status: "restore_in_progress",
      code: "restore_deactivation_recorded",
      restoreId: RESTORE_ID,
      deactivatedMarkerBasename: plan.deactivatedMarkerBasename,
    });
    const marker = readMaintenanceArtifactFile(
      path.join(fixture.directory, plan.deactivatedMarkerBasename),
      "deactivated-marker",
    );
    expect(marker.artifactType).toBe("deactivated-marker");
    if (marker.artifactType !== "deactivated-marker") {
      throw new Error("unexpected deactivated marker type");
    }
    expect(marker.restoreId).toBe(RESTORE_ID);
    expect(marker.operationId).toBe(plan.upgradeId);
    expect(marker.activationMarkerSha256).toBe(
      plan.activationMarkerSha256,
    );
    expect(await readFile(activationPath)).toEqual(activationBefore);
    expect(await readFile(fixture.ariStorePath)).toEqual(before.ari);
    expect(await readFile(fixture.hostDatabasePath)).toEqual(before.host);
    expect(await readdir(fixture.directory)).not.toContain(
      plan.candidateBasename,
    );
    expect(await readdir(fixture.directory)).not.toContain(
      plan.quarantineBasename,
    );
    expect(await inspectFixture(fixture)).toEqual({
      schemaVersion: 1,
      status: "restore_in_progress",
      code: "restore_pending",
    });
  });

  it("replays an existing deactivation idempotently without writer capability", async () => {
    const { fixture } = await plannedFixture();
    const first = await recordMaintenanceDeactivation({
      ariStorePath: fixture.ariStorePath,
      hostDatabasePath: fixture.hostDatabasePath,
      fileSystem: provenFileSystem(),
      now: FIXED_NOW,
    });
    const before = await fixtureSnapshot(fixture);

    const repeated = await recordMaintenanceDeactivation({
      ariStorePath: fixture.ariStorePath,
      hostDatabasePath: fixture.hostDatabasePath,
      now: FIXED_NOW,
    });

    expect(repeated).toEqual(first);
    expect(await fixtureSnapshot(fixture)).toEqual(before);
  });

  it.each(["before-marker", "after-marker"] as const)(
    "resumes safely after an injected %s interruption",
    async (testFailureStage) => {
      const { fixture, plan } = await plannedFixture();

      await expect(
        recordMaintenanceDeactivation({
          ariStorePath: fixture.ariStorePath,
          hostDatabasePath: fixture.hostDatabasePath,
          fileSystem: provenFileSystem(),
          now: FIXED_NOW,
          testFailureStage,
        }),
      ).rejects.toMatchObject({ code: "restore_interrupted" });

      const markerPresent = (await readdir(fixture.directory)).includes(
        plan.deactivatedMarkerBasename,
      );
      expect(markerPresent).toBe(testFailureStage === "after-marker");
      if (markerPresent) {
        await expect(
          recordMaintenanceDeactivation({
            ariStorePath: fixture.ariStorePath,
            hostDatabasePath: fixture.hostDatabasePath,
            now: FIXED_NOW,
          }),
        ).resolves.toMatchObject({ restoreId: RESTORE_ID });
      }
      expect(await inspectFixture(fixture)).toMatchObject({
        status: "restore_in_progress",
      });
    },
  );

  it("keeps deactivation disabled without a proven publish capability", async () => {
    const { fixture } = await plannedFixture();
    const before = await fixtureSnapshot(fixture);

    await expect(
      recordMaintenanceDeactivation({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({ code: "restore_capability_unavailable" });
    expect(await fixtureSnapshot(fixture)).toEqual(before);
  });

  it("fails closed on a publish race without deleting the winning marker path", async () => {
    const { fixture, plan } = await plannedFixture();
    const markerPath = path.join(
      fixture.directory,
      plan.deactivatedMarkerBasename,
    );
    const racingFileSystem = provenFileSystem({
      publishNoReplace: (_temporaryPath, destinationPath) => {
        writeFileSync(destinationPath, "racing-marker-sentinel", {
          encoding: "utf8",
          flag: "wx",
        });
        const error = new Error("injected destination race") as NodeJS.ErrnoException;
        error.code = "EEXIST";
        throw error;
      },
    });

    await expect(
      recordMaintenanceDeactivation({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        fileSystem: racingFileSystem,
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({ code: "restore_recovery_required" });
    expect(await readFile(markerPath, "utf8")).toBe(
      "racing-marker-sentinel",
    );
  });

  it("rejects a hard-linked marker collision without changing either link", async () => {
    const { fixture, plan } = await plannedFixture();
    const sentinelPath = path.join(fixture.directory, "marker-sentinel");
    const markerPath = path.join(
      fixture.directory,
      plan.deactivatedMarkerBasename,
    );
    await writeFile(sentinelPath, "hard-link-marker-sentinel", "utf8");
    await link(sentinelPath, markerPath);

    await expect(
      recordMaintenanceDeactivation({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        fileSystem: provenFileSystem(),
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({ code: "restore_recovery_required" });
    expect(await readFile(sentinelPath, "utf8")).toBe(
      "hard-link-marker-sentinel",
    );
    expect(await readFile(markerPath, "utf8")).toBe(
      "hard-link-marker-sentinel",
    );
  });

  it("rejects a marker-path symlink or junction without traversing it", async () => {
    const { fixture, plan } = await plannedFixture();
    const targetDirectory = path.join(fixture.directory, "reparse-target");
    const markerPath = path.join(
      fixture.directory,
      plan.deactivatedMarkerBasename,
    );
    await mkdir(targetDirectory);
    await writeFile(
      path.join(targetDirectory, "sentinel"),
      "reparse-target-sentinel",
      "utf8",
    );
    await symlink(targetDirectory, markerPath, "junction");

    await expect(
      recordMaintenanceDeactivation({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        fileSystem: provenFileSystem(),
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({ code: "restore_recovery_required" });
    expect(
      await readFile(path.join(targetDirectory, "sentinel"), "utf8"),
    ).toBe("reparse-target-sentinel");
  });

  it("classifies a legacy V1 restore intent as recovery_required", async () => {
    const { fixture } = await plannedFixture();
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
    await rm(intentPath);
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

    expect(await inspectFixture(fixture)).toEqual({
      schemaVersion: 1,
      status: "recovery_required",
      code: "identity_mismatch",
    });
    await expect(
      recordMaintenanceDeactivation({
        ariStorePath: fixture.ariStorePath,
        hostDatabasePath: fixture.hostDatabasePath,
        fileSystem: provenFileSystem(),
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({ code: "restore_recovery_required" });
  });
});

interface RestoreFixture {
  directory: string;
  ariStorePath: string;
  hostDatabasePath: string;
}

async function plannedFixture(): Promise<{
  fixture: RestoreFixture;
  plan: Awaited<ReturnType<typeof planMaintenanceRestore>>;
}> {
  const fixture = await activeFixture();
  const plan = await planMaintenanceRestore({
    ariStorePath: fixture.ariStorePath,
    hostDatabasePath: fixture.hostDatabasePath,
    fileSystem: provenFileSystem(),
    randomUuid: () => RESTORE_ID,
    now: FIXED_NOW,
  });
  return { fixture, plan };
}

async function activeFixture(): Promise<RestoreFixture> {
  const directory = await mkdtemp(
    path.join(process.cwd(), ".ari-maintenance-restore-"),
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
  const fixture = {
    directory,
    ariStorePath: path.join(directory, "ari-data", "ari.json"),
    hostDatabasePath,
  };
  await applyMaintenanceUpgrade({
    ariStorePath: fixture.ariStorePath,
    hostDatabasePath: fixture.hostDatabasePath,
    fileSystem: provenFileSystem(),
    now: FIXED_NOW,
  });
  return fixture;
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

async function inspectFixture(fixture: RestoreFixture) {
  return inspectMaintenanceState({
    ariStorePath: fixture.ariStorePath,
    hostDatabasePath: fixture.hostDatabasePath,
    environment: TEST_ENVIRONMENT,
  });
}

async function fixtureSnapshot(fixture: RestoreFixture): Promise<{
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
