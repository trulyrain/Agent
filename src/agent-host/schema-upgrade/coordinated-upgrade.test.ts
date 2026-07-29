import { createHash } from "node:crypto";
import {
  copyFile,
  link,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import {
  AgentHostDatabase,
  assertMigrationPathTopology,
  inspectAgentHostDatabaseImage,
  issueAgentHostMigrationPermit,
  type AgentHostMigrationPermit,
  type AgentHostMigrationPermitInput,
} from "../database";
import { canonicalJson } from "../canonical";
import { AriJsonStore } from "../../server/store";
import {
  acquireOfflineMaintenanceLock,
  releaseOfflineMaintenanceLock,
} from "../../offline-maintenance-lock";
import {
  coordinateV4SchemaUpgrade,
  type CoordinatedUpgradeFailureStage,
} from "./coordinated-upgrade";
import {
  preflightHostDatabaseForV4Migration,
  type HostDatabaseMigrationManifestEntry,
} from "./host-database-preflight";
import { preflightAriStoreForV4Migration } from "./ari-store-preflight";
import { AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST } from "../database";

const temporaryDirectories: string[] = [];
const SOURCE_MIGRATION_MANIFEST =
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
    0,
    3,
  ) as readonly HostDatabaseMigrationManifestEntry[];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("coordinated v4 schema upgrade", () => {
  it.each([1, 2, 3] as const)(
    "upgrades an authentic v%s source and writes only basename/hash receipt fields",
    async (version) => {
      const fixture = await fixtureFor(version);
      const ariBefore = await identity(fixture.ariStorePath);
      const hostBefore = await identity(fixture.hostDatabasePath);

      const result = await coordinateV4SchemaUpgrade(fixture);

      expect(result.receipt).toMatchObject({
        schemaVersion: 1,
        sourceSchemaVersion: version,
        targetSchemaVersion: 4,
        ariStore: {
          basename: path.basename(fixture.ariStorePath),
          ...ariBefore,
        },
        hostDatabase: {
          basename: path.basename(fixture.hostDatabasePath),
          sourceByteCount: hostBefore.byteCount,
          sourceSha256: hostBefore.sha256,
        },
      });
      expect(JSON.stringify(result.receipt)).not.toContain(fixture.directory);
      expect(await identity(fixture.ariStorePath)).toEqual(ariBefore);
      expect(
        await identity(
          `${fixture.hostDatabasePath}.pre-v${version}-to-v4.bak`,
        ),
      ).toEqual(hostBefore);
      expect(
        inspectAgentHostDatabaseImage(fixture.hostDatabasePath).schemaVersion,
      ).toBe(4);
    },
  );

  it("rejects pending Runtime Chat before any backup, receipt, or source write", async () => {
    const fixture = await fixtureFor(3, true);
    const ariBefore = await identity(fixture.ariStorePath);
    const hostBefore = await identity(fixture.hostDatabasePath);

    await expect(coordinateV4SchemaUpgrade(fixture)).rejects.toMatchObject({
      code: "pending_runtime_chat",
    });

    expect(await identity(fixture.ariStorePath)).toEqual(ariBefore);
    expect(await identity(fixture.hostDatabasePath)).toEqual(hostBefore);
    expect(await upgradeArtifacts(fixture.directory)).toEqual([]);
  });

  it("rejects a reparse-point final component before locks or artifacts", async () => {
    const fixture = await fixtureFor(3);
    const hostBefore = await identity(fixture.hostDatabasePath);
    const ariBefore = await identity(fixture.ariStorePath);
    const finalJunctionPath = path.join(
      fixture.directory,
      "host-final-junction.sqlite",
    );
    await symlink(
      fixture.directory,
      finalJunctionPath,
      process.platform === "win32" ? "junction" : "dir",
    );

    await expect(
      coordinateV4SchemaUpgrade({
        ...fixture,
        hostDatabasePath: finalJunctionPath,
      }),
    ).rejects.toMatchObject({ code: "migration_preflight_required" });

    expect(await identity(fixture.hostDatabasePath)).toEqual(hostBefore);
    expect(await identity(fixture.ariStorePath)).toEqual(ariBefore);
    expect(await upgradeArtifacts(fixture.directory)).toEqual([]);
  });

  it("rejects a reparse-point parent component before locks or artifacts", async () => {
    const fixture = await fixtureFor(3);
    const hostBefore = await identity(fixture.hostDatabasePath);
    const ariBefore = await identity(fixture.ariStorePath);
    const aliasDirectory = path.join(fixture.directory, "source-alias");
    await symlink(
      fixture.directory,
      aliasDirectory,
      process.platform === "win32" ? "junction" : "dir",
    );
    const aliasHostPath = path.join(
      aliasDirectory,
      path.basename(fixture.hostDatabasePath),
    );
    const aliasAriPath = path.join(
      aliasDirectory,
      path.relative(fixture.directory, fixture.ariStorePath),
    );
    expect((await lstat(aliasDirectory)).isSymbolicLink()).toBe(true);
    expect(path.resolve(await realpath(aliasDirectory))).not.toBe(
      path.resolve(aliasDirectory),
    );
    expect(() => assertMigrationPathTopology(aliasHostPath)).toThrowError(
      expect.objectContaining({ code: "migration_preflight_required" }),
    );

    await expect(
      coordinateV4SchemaUpgrade({
        ...fixture,
        hostDatabasePath: aliasHostPath,
        ariStorePath: aliasAriPath,
      }),
    ).rejects.toMatchObject({ code: "migration_preflight_required" });

    expect(await identity(fixture.hostDatabasePath)).toEqual(hostBefore);
    expect(await identity(fixture.ariStorePath)).toEqual(ariBefore);
    expect(await upgradeArtifacts(fixture.directory)).toEqual([]);
  });

  it("rejects UNC and device-style migration paths without filesystem access", () => {
    for (const candidate of [
      String.raw`\\server\share\agent-host.sqlite`,
      String.raw`\\?\C:\ari\agent-host.sqlite`,
      String.raw`\\.\C:\ari\agent-host.sqlite`,
    ]) {
      expect(() => assertMigrationPathTopology(candidate)).toThrowError(
        expect.objectContaining({ code: "migration_preflight_required" }),
      );
    }
  });

  it("rejects pre-existing empty WAL and SHM sidecars without changing them", async () => {
    const fixture = await fixtureFor(3);
    const walPath = `${fixture.hostDatabasePath}-wal`;
    const shmPath = `${fixture.hostDatabasePath}-shm`;
    await writeFile(walPath, Buffer.alloc(0));
    await writeFile(shmPath, Buffer.alloc(0));
    const hostBefore = await identity(fixture.hostDatabasePath);
    const walBefore = await identity(walPath);
    const shmBefore = await identity(shmPath);
    const namesBefore = (await readdir(fixture.directory)).sort();

    await expect(coordinateV4SchemaUpgrade(fixture)).rejects.toMatchObject({
      code: "source_changed",
    });

    expect(await identity(fixture.hostDatabasePath)).toEqual(hostBefore);
    expect(await identity(walPath)).toEqual(walBefore);
    expect(await identity(shmPath)).toEqual(shmBefore);
    expect((await readdir(fixture.directory)).sort()).toEqual(namesBefore);
    expect(await upgradeArtifacts(fixture.directory)).toEqual([]);
  });

  it.each(["delete", "truncate", "replace"] as const)(
    "tombstones a permit when the source is %s and rejects reuse",
    async (mutation) => {
      const fixture = await fixtureFor(3);
      const source = await readFile(fixture.hostDatabasePath);
      const preservedOriginalPath = `${fixture.hostDatabasePath}.test-original`;
      const hostLock = acquireOfflineMaintenanceLock(
        fixture.hostDatabasePath,
      );
      const ariLock = acquireOfflineMaintenanceLock(fixture.ariStorePath);
      let originalDisplaced = false;
      try {
        const [ariPreflight, hostPreflight] = await Promise.all([
          preflightAriStoreForV4Migration(fixture.ariStorePath),
          preflightHostDatabaseForV4Migration({
            databasePath: fixture.hostDatabasePath,
            migrationManifest: SOURCE_MIGRATION_MANIFEST,
          }),
        ]);
        await preparePermitBackup(
          fixture.hostDatabasePath,
          hostPreflight.sourceSchemaVersion,
        );
        const permit = await issueAgentHostMigrationPermit({
          databasePath: fixture.hostDatabasePath,
          ariStorePath: fixture.ariStorePath,
          maintenanceLock: hostLock,
          ariStoreMaintenanceLock: ariLock,
          ariStorePreflight: ariPreflight,
          hostDatabasePreflight: hostPreflight,
        });
        if (mutation === "delete") {
          await rename(
            fixture.hostDatabasePath,
            preservedOriginalPath,
          );
          originalDisplaced = true;
        } else if (mutation === "truncate") {
          await writeFile(fixture.hostDatabasePath, Buffer.alloc(0));
        } else {
          await rename(
            fixture.hostDatabasePath,
            preservedOriginalPath,
          );
          originalDisplaced = true;
          await writeFile(fixture.hostDatabasePath, source);
        }

        expect(
          capturedConstructorError(
            fixture.hostDatabasePath,
            permit,
          ),
        ).toMatchObject({ code: "migration_preflight_required" });
        if (originalDisplaced) {
          await rm(fixture.hostDatabasePath, { force: true });
          await rename(
            preservedOriginalPath,
            fixture.hostDatabasePath,
          );
          originalDisplaced = false;
        } else {
          await writeFile(fixture.hostDatabasePath, source);
        }
        expect(
          capturedConstructorError(
            fixture.hostDatabasePath,
            permit,
          ),
        ).toMatchObject({ code: "migration_preflight_required" });
        expect(await readFile(fixture.hostDatabasePath)).toEqual(source);
      } finally {
        if (originalDisplaced) {
          await rm(fixture.hostDatabasePath, { force: true });
          await rename(
            preservedOriginalPath,
            fixture.hostDatabasePath,
          );
        }
        releaseOfflineMaintenanceLock(ariLock);
        releaseOfflineMaintenanceLock(hostLock);
      }
    },
  );

  it.each(["missing", "forged"] as const)(
    "rejects a %s Ari maintenance lock before permit issuance without changing either source",
    async (failure) => {
      const fixture = await fixtureFor(3);
      const hostBefore = await identity(fixture.hostDatabasePath);
      const ariBefore = await identity(fixture.ariStorePath);
      const hostLock = acquireOfflineMaintenanceLock(
        fixture.hostDatabasePath,
      );
      const ariLock = acquireOfflineMaintenanceLock(fixture.ariStorePath);
      try {
        const input = await preparePermitInput(
          fixture,
          hostLock,
          ariLock,
        );
        const invalidInput = { ...input } as Partial<AgentHostMigrationPermitInput>;
        if (failure === "missing") {
          delete invalidInput.ariStoreMaintenanceLock;
        } else {
          invalidInput.ariStoreMaintenanceLock = Object.freeze(
            {},
          ) as AgentHostMigrationPermitInput["ariStoreMaintenanceLock"];
        }

        await expect(
          issueAgentHostMigrationPermit(
            invalidInput as AgentHostMigrationPermitInput,
          ),
        ).rejects.toMatchObject({ code: "migration_preflight_required" });
        expect(await identity(fixture.hostDatabasePath)).toEqual(hostBefore);
        expect(await identity(fixture.ariStorePath)).toEqual(ariBefore);
      } finally {
        releaseOfflineMaintenanceLock(ariLock);
        releaseOfflineMaintenanceLock(hostLock);
      }
    },
  );

  it.each(["released", "reacquired"] as const)(
    "tombstones a permit when its Ari maintenance lock is %s",
    async (failure) => {
      const fixture = await fixtureFor(3);
      const hostBefore = await identity(fixture.hostDatabasePath);
      const ariBefore = await identity(fixture.ariStorePath);
      const hostLock = acquireOfflineMaintenanceLock(
        fixture.hostDatabasePath,
      );
      const ariLock = acquireOfflineMaintenanceLock(fixture.ariStorePath);
      let replacementAriLock:
        | AgentHostMigrationPermitInput["ariStoreMaintenanceLock"]
        | undefined;
      let originalAriLockReleased = false;
      try {
        const permit = await issueAgentHostMigrationPermit(
          await preparePermitInput(fixture, hostLock, ariLock),
        );
        releaseOfflineMaintenanceLock(ariLock);
        originalAriLockReleased = true;
        if (failure === "reacquired") {
          replacementAriLock = acquireOfflineMaintenanceLock(
            fixture.ariStorePath,
          );
        }

        expect(
          capturedConstructorError(fixture.hostDatabasePath, permit),
        ).toMatchObject({ code: "migration_preflight_required" });
        expect(
          capturedConstructorError(fixture.hostDatabasePath, permit),
        ).toMatchObject({ code: "migration_preflight_required" });
        expect(await identity(fixture.hostDatabasePath)).toEqual(hostBefore);
        expect(await identity(fixture.ariStorePath)).toEqual(ariBefore);
      } finally {
        if (!originalAriLockReleased) {
          releaseOfflineMaintenanceLock(ariLock);
        }
        if (replacementAriLock) {
          releaseOfflineMaintenanceLock(replacementAriLock);
        }
        releaseOfflineMaintenanceLock(hostLock);
      }
    },
  );

  it.each(["ari-store", "host-database"] as const)(
    "tombstones a permit after a %s hard-link create/remove TOCTOU",
    async (target) => {
      const fixture = await fixtureFor(3);
      const hostBefore = await identity(fixture.hostDatabasePath);
      const ariBefore = await identity(fixture.ariStorePath);
      const hostLock = acquireOfflineMaintenanceLock(
        fixture.hostDatabasePath,
      );
      const ariLock = acquireOfflineMaintenanceLock(fixture.ariStorePath);
      try {
        const permit = await issueAgentHostMigrationPermit(
          await preparePermitInput(fixture, hostLock, ariLock),
        );
        const sourcePath =
          target === "ari-store"
            ? fixture.ariStorePath
            : fixture.hostDatabasePath;
        const aliasPath = `${sourcePath}.hard-link-alias`;
        await link(sourcePath, aliasPath);
        await rm(aliasPath);

        expect(
          capturedConstructorError(fixture.hostDatabasePath, permit),
        ).toMatchObject({ code: "migration_preflight_required" });
        expect(
          capturedConstructorError(fixture.hostDatabasePath, permit),
        ).toMatchObject({ code: "migration_preflight_required" });
        expect(await identity(fixture.hostDatabasePath)).toEqual(hostBefore);
        expect(await identity(fixture.ariStorePath)).toEqual(ariBefore);
      } finally {
        releaseOfflineMaintenanceLock(ariLock);
        releaseOfflineMaintenanceLock(hostLock);
      }
    },
  );

  it("rejects direct v1-v3 construction without changing the source", async () => {
    const fixture = await fixtureFor(2);
    const before = await identity(fixture.hostDatabasePath);
    const names = (await readdir(fixture.directory)).sort();

    expect(
      capturedConstructorError(fixture.hostDatabasePath),
    ).toMatchObject({ code: "migration_preflight_required" });

    expect(await identity(fixture.hostDatabasePath)).toEqual(before);
    expect((await readdir(fixture.directory)).sort()).toEqual(names);
  });

  it("detects a raw source replacement between preflight and identity recheck", async () => {
    const fixture = await fixtureFor(2);
    const ariBefore = await identity(fixture.ariStorePath);

    await expect(
      coordinateV4SchemaUpgrade({
        ...fixture,
        testHooks: {
          afterInitialPreflight: () => {
            const database = new RawDatabase(fixture.hostDatabasePath);
            database
              .prepare(
                "UPDATE schema_migrations SET applied_at = ? WHERE version = 1",
              )
              .run("2026-07-21T00:00:00.000Z");
            database.close();
          },
        },
      }),
    ).rejects.toMatchObject({ code: "source_changed" });

    expect(await identity(fixture.ariStorePath)).toEqual(ariBefore);
    expect(await upgradeArtifacts(fixture.directory)).toEqual([]);
  });

  it("rejects a concurrent coordinator while the first owns both gates without source writes", async () => {
    const fixture = await fixtureFor(3);
    let announceReached!: () => void;
    let continueFirst!: () => void;
    const reached = new Promise<void>((resolve) => {
      announceReached = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      continueFirst = resolve;
    });
    const first = coordinateV4SchemaUpgrade({
      ...fixture,
      testHooks: {
        afterInitialPreflight: () => {
          announceReached();
          return blocked;
        },
      },
    });
    await reached;
    const ariBeforeSecond = await identity(fixture.ariStorePath);
    const hostBeforeSecond = await identity(fixture.hostDatabasePath);

    await expect(coordinateV4SchemaUpgrade(fixture)).rejects.toMatchObject({
      code: "maintenance_locked",
    });
    expect(await identity(fixture.ariStorePath)).toEqual(ariBeforeSecond);
    expect(await identity(fixture.hostDatabasePath)).toEqual(hostBeforeSecond);
    expect(await upgradeArtifacts(fixture.directory)).toEqual([]);

    continueFirst();
    await expect(first).resolves.toMatchObject({
      receipt: { sourceSchemaVersion: 3, targetSchemaVersion: 4 },
    });
  });

  it.each([
    [1, "after-migration-v2"],
    [2, "after-migration-v3"],
    [3, "after-migration-v4"],
  ] as const)(
    "restores the exact v%s source after %s failure",
    async (version, failureStage) => {
      const fixture = await fixtureFor(version);
      const hostBefore = await identity(fixture.hostDatabasePath);
      const ariBefore = await identity(fixture.ariStorePath);

      await expect(
        coordinateV4SchemaUpgrade({
          ...fixture,
          testFailureStage:
            failureStage as CoordinatedUpgradeFailureStage,
        }),
      ).rejects.toMatchObject({ code: "migration_failed" });

      expect(await identity(fixture.hostDatabasePath)).toEqual(hostBefore);
      expect(await identity(fixture.ariStorePath)).toEqual(ariBefore);
      expect(
        await identity(
          `${fixture.hostDatabasePath}.pre-v${version}-to-v4.bak`,
        ),
      ).toEqual(hostBefore);
      expect(
        await preflightHostDatabaseForV4Migration({
          databasePath: fixture.hostDatabasePath,
          migrationManifest: SOURCE_MIGRATION_MANIFEST,
        }),
      ).toMatchObject({ sourceSchemaVersion: version });
      expect(
        await readdir(fixture.directory),
      ).not.toContain(path.basename(`${fixture.hostDatabasePath}.v4-upgrade-receipt.json`));
    },
  );

  it.each(["after-migration", "before-receipt"] as const)(
    "restores both exact sources after %s failure",
    async (failureStage) => {
      const fixture = await fixtureFor(3);
      const hostBefore = await identity(fixture.hostDatabasePath);
      const ariBefore = await identity(fixture.ariStorePath);

      await expect(
        coordinateV4SchemaUpgrade({
          ...fixture,
          testFailureStage: failureStage,
        }),
      ).rejects.toMatchObject({ code: "injected_failure" });

      await expectExactRollback(fixture, 3, hostBefore, ariBefore);
    },
  );

  it.each(["write", "rename"] as const)(
    "restores both exact sources and removes receipt artifacts after receipt %s failure",
    async (receiptFailureStage) => {
      const fixture = await fixtureFor(3);
      const hostBefore = await identity(fixture.hostDatabasePath);
      const ariBefore = await identity(fixture.ariStorePath);

      await expect(
        coordinateV4SchemaUpgrade({
          ...fixture,
          testHooks: { receiptFailureStage },
        }),
      ).rejects.toMatchObject({ code: "receipt_failed" });

      await expectExactRollback(fixture, 3, hostBefore, ariBefore);
    },
  );

  it("rejects a symlink substituted for an authorized receipt-rollback candidate", async () => {
    const fixture = await fixtureFor(3);
    const ariBefore = await identity(fixture.ariStorePath);
    const externalCanaryPath = path.join(
      fixture.directory,
      "external-symlink-canary.txt",
    );
    const externalCanary = "external-symlink-canary";
    await writeFile(externalCanaryPath, externalCanary, "utf8");
    let hookRan = false;

    await expect(
      coordinateV4SchemaUpgrade({
        ...fixture,
        testHooks: {
          receiptFailureStage: "write",
          beforeRestoreReplacementCommit: async (candidatePath) => {
            hookRan = true;
            await rm(candidatePath, { force: true });
            await symlink(externalCanaryPath, candidatePath, "file");
          },
        },
      }),
    ).rejects.toMatchObject({ code: "restore_failed" });

    expect(hookRan).toBe(true);
    expect(await readFile(externalCanaryPath, "utf8")).toBe(
      externalCanary,
    );
    expect(await identity(fixture.ariStorePath)).toEqual(ariBefore);
    expect(
      inspectAgentHostDatabaseImage(fixture.hostDatabasePath).schemaVersion,
    ).toBe(4);
    expect(
      (await readdir(fixture.directory)).filter(
        (name) => name.endsWith(".restore") || name.endsWith(".failed"),
      ),
    ).toEqual([]);
  });

  it("does not delete an unknown nonempty sidecar during rollback", async () => {
    const fixture = await fixtureFor(3);
    const journalPath = `${fixture.hostDatabasePath}-journal`;
    const canary = Buffer.from("unknown-sidecar-canary", "utf8");

    await expect(
      coordinateV4SchemaUpgrade({
        ...fixture,
        testFailureStage: "after-migration-v4",
        testHooks: {
          beforeRestore: () => writeFile(journalPath, canary),
        },
      }),
    ).rejects.toMatchObject({ code: "restore_failed" });

    expect(await readFile(journalPath)).toEqual(canary);
  });
});

interface UpgradeFixture {
  directory: string;
  ariStorePath: string;
  hostDatabasePath: string;
}

async function fixtureFor(
  version: 1 | 2 | 3,
  pendingRuntimeChat = false,
): Promise<UpgradeFixture> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-coordinated-v4-"),
  );
  temporaryDirectories.push(directory);
  const hostDatabasePath = path.join(directory, "agent-host.sqlite");
  try {
    new AgentHostDatabase(hostDatabasePath, {
      testMigrationFailureAfterVersion: version,
    });
  } catch {
    // The test-only failure is after the requested migration transaction.
  }
  const source = new RawDatabase(hostDatabasePath, {
    fileMustExist: true,
  });
  source.pragma("journal_mode = DELETE");
  const sourceVersion = source
    .prepare("SELECT MAX(version) AS version FROM schema_migrations")
    .get() as { version: number };
  source.close();
  if (sourceVersion.version !== version) {
    throw new Error("The Host source fixture version is invalid.");
  }

  const store = new AriJsonStore({
    dataDir: path.join(directory, "ari-data"),
    registryEnvironment: { ARI_DEMO_MODE: "true" },
  });
  await store.initialize();
  if (pendingRuntimeChat) {
    const project = (await store.listProjects())[0];
    if (!project) throw new Error("The Ari source fixture has no Project.");
    const thread = await store.createThread({
      projectId: project.id,
      mode: "chat",
      title: "Pending migration guard",
    });
    await store.beginRuntimeChat({
      threadId: thread.id,
      responseId: "response-coordinated-preflight-1",
      userContent: "pending content canary",
      binding: {
        schemaVersion: 1,
        runtimeSessionId: "runtime-session-coordinated-1",
        generation: 1,
        runtimeKind: "codex-cli",
        runtimeProfileId: "runtime-profile-coordinated-1",
        runtimeProfileRevision: 1,
        modelProfileId: "model-profile-coordinated-1",
        modelProfileRevision: 1,
        workspaceBindingId: "workspace-binding-coordinated-1",
        permissionPolicyId: "permission-policy-coordinated-1",
        permissionPolicyHash: digest("permission-policy"),
        providerId: "runtime-profile-coordinated-1",
        requestedModel: "gpt-test-model",
        resolvedModel: "gpt-test-model",
        requestedReasoning: "low",
        resolvedReasoning: "low",
        promptHash: digest("prompt"),
        promptByteCount: 6,
      },
    });
  }
  return { directory, ariStorePath: store.filePath, hostDatabasePath };
}

async function identity(filePath: string): Promise<{
  byteCount: number;
  sha256: string;
}> {
  const value = await readFile(filePath);
  return {
    byteCount: value.byteLength,
    sha256: digest(value),
  };
}

async function preparePermitBackup(
  databasePath: string,
  version: 1 | 2 | 3,
): Promise<void> {
  const sourceIdentity = await identity(databasePath);
  const backupPath = `${databasePath}.pre-v${version}-to-v4.bak`;
  await copyFile(databasePath, backupPath);
  const backupIdentity = await identity(backupPath);
  await writeFile(
    `${backupPath}.identity.json`,
    canonicalJson({
      schemaVersion: 1,
      sourceVersion: version,
      targetVersion: 4,
      sourceByteCount: sourceIdentity.byteCount,
      sourceSha256: sourceIdentity.sha256,
      backupByteCount: backupIdentity.byteCount,
      backupSha256: backupIdentity.sha256,
    }),
    "utf8",
  );
}

async function preparePermitInput(
  fixture: UpgradeFixture,
  maintenanceLock: AgentHostMigrationPermitInput["maintenanceLock"],
  ariStoreMaintenanceLock: AgentHostMigrationPermitInput["ariStoreMaintenanceLock"],
): Promise<AgentHostMigrationPermitInput> {
  const [ariStorePreflight, hostDatabasePreflight] = await Promise.all([
    preflightAriStoreForV4Migration(fixture.ariStorePath),
    preflightHostDatabaseForV4Migration({
      databasePath: fixture.hostDatabasePath,
      migrationManifest: SOURCE_MIGRATION_MANIFEST,
    }),
  ]);
  await preparePermitBackup(
    fixture.hostDatabasePath,
    hostDatabasePreflight.sourceSchemaVersion,
  );
  return {
    databasePath: fixture.hostDatabasePath,
    ariStorePath: fixture.ariStorePath,
    maintenanceLock,
    ariStoreMaintenanceLock,
    ariStorePreflight,
    hostDatabasePreflight,
  };
}

async function expectExactRollback(
  fixture: UpgradeFixture,
  version: 1 | 2 | 3,
  hostBefore: { byteCount: number; sha256: string },
  ariBefore: { byteCount: number; sha256: string },
): Promise<void> {
  expect(await identity(fixture.hostDatabasePath)).toEqual(hostBefore);
  expect(await identity(fixture.ariStorePath)).toEqual(ariBefore);
  expect(
    await identity(
      `${fixture.hostDatabasePath}.pre-v${version}-to-v4.bak`,
    ),
  ).toEqual(hostBefore);
  await expect(
    preflightHostDatabaseForV4Migration({
      databasePath: fixture.hostDatabasePath,
      migrationManifest: SOURCE_MIGRATION_MANIFEST,
    }),
  ).resolves.toMatchObject({ sourceSchemaVersion: version });
  const receiptBasename = path.basename(
    `${fixture.hostDatabasePath}.v4-upgrade-receipt.json`,
  );
  expect(
    (await readdir(fixture.directory)).filter((name) =>
      name.startsWith(receiptBasename),
    ),
  ).toEqual([]);
}

function capturedConstructorError(
  databasePath: string,
  migrationPermit?: AgentHostMigrationPermit,
): Error {
  try {
    new AgentHostDatabase(
      databasePath,
      migrationPermit ? { migrationPermit } : {},
    );
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("Expected AgentHostDatabase construction to reject.");
}

async function upgradeArtifacts(directory: string): Promise<string[]> {
  return (await readdir(directory))
    .filter(
      (name) =>
        name.includes("pre-v") ||
        name.includes("upgrade-receipt") ||
        name.endsWith(".bak") ||
        name.endsWith(".identity.json"),
    )
    .sort();
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
