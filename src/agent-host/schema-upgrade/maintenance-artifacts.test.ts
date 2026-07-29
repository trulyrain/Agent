import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { canonicalJson } from "../canonical";
import {
  MAINTENANCE_ARTIFACT_BASENAMES,
  MAINTENANCE_ARTIFACT_MAX_BYTES,
  NODE_MAINTENANCE_ARTIFACT_FILE_SYSTEM,
  NODE_MAINTENANCE_ARTIFACT_PUBLISH_CAPABILITY,
  MaintenanceArtifactError,
  maintenanceArtifactPathBindingHash,
  maintenanceDeactivatedMarkerBasename,
  parseActivationMarkerV1,
  parseBackupIdentityV2,
  parseDeactivatedMarkerV1,
  parseRestoreIntentV1,
  parseRestoreIntentV2,
  parseRestoredReceiptV1,
  parseRestoredReceiptV2,
  parseUpgradeReceiptV2,
  readMaintenanceArtifactFile,
  serializeMaintenanceArtifact,
  writeMaintenanceArtifactExclusive,
  type MaintenanceArtifactDocument,
  type MaintenanceArtifactPublishFileSystem,
  type MaintenanceArtifactReadKind,
} from "./maintenance-artifacts";

const temporaryDirectories: string[] = [];
const OPERATION_ID = "11111111-1111-4111-8111-111111111111";
const RESTORE_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_RESTORE_ID = "33333333-3333-4333-8333-333333333333";
const TIMESTAMP = "2026-07-21T00:00:00.000Z";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("maintenance artifacts", () => {
  it("round-trips all eight exact schemas through canonical JSON", async () => {
    const directory = await temporaryDirectory();
    const binding = maintenanceArtifactPathBindingHash(directory);

    for (const fixture of artifactFixtures(binding)) {
      const serialized = serializeMaintenanceArtifact(
        fixture.artifact,
        binding,
      );
      expect(serialized).toBe(canonicalJson(fixture.artifact));
      expect(Buffer.byteLength(serialized, "utf8")).toBeGreaterThan(0);

      const parsed = fixture.parse(Buffer.from(serialized, "utf8"), binding);
      expect(parsed).toEqual(fixture.artifact);
      expect(Object.isFrozen(parsed)).toBe(true);
    }
  });

  it("rejects unknown fields and future versions for every schema", async () => {
    const directory = await temporaryDirectory();
    const binding = maintenanceArtifactPathBindingHash(directory);

    for (const fixture of artifactFixtures(binding)) {
      const unknownField = canonicalJson({
        ...fixture.artifact,
        unknownField: "must-fail-closed",
      });
      expectArtifactError(
        () => fixture.parse(Buffer.from(unknownField), binding),
        "invalid_schema",
      );

      const futureVersion = canonicalJson({
        ...fixture.artifact,
        schemaVersion: fixture.artifact.schemaVersion + 1,
      });
      expectArtifactError(
        () => fixture.parse(Buffer.from(futureVersion), binding),
        "unsupported_version",
      );
    }
  });

  it("enforces empty, size, UTF-8, BOM, NUL, JSON, duplicate-key, and canonical boundaries", async () => {
    const directory = await temporaryDirectory();
    const binding = maintenanceArtifactPathBindingHash(directory);
    const fixture = artifactFixtures(binding)[0];
    if (!fixture) throw new Error("The artifact fixture is missing.");
    const canonical = serializeMaintenanceArtifact(fixture.artifact, binding);
    const parse = (bytes: Uint8Array) => fixture.parse(bytes, binding);

    expectArtifactError(() => parse(Buffer.alloc(0)), "artifact_empty");
    expectArtifactError(
      () => parse(Buffer.alloc(MAINTENANCE_ARTIFACT_MAX_BYTES + 1, 0x20)),
      "artifact_too_large",
    );
    expectArtifactError(
      () => parse(Buffer.from([0xc3, 0x28])),
      "invalid_encoding",
    );
    expectArtifactError(
      () =>
        parse(
          Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf]),
            Buffer.from(canonical),
          ]),
        ),
      "invalid_encoding",
    );
    expectArtifactError(
      () => parse(Buffer.concat([Buffer.from(canonical), Buffer.from([0])])),
      "invalid_encoding",
    );
    expectArtifactError(() => parse(Buffer.from("{")), "invalid_json");
    expectArtifactError(
      () =>
        parse(
          Buffer.from(
            '{"artifactType":"upgrade-receipt","artifactType":"upgrade-receipt"}',
          ),
        ),
      "duplicate_key",
    );
    expectArtifactError(
      () => parse(Buffer.from(` ${canonical}`)),
      "noncanonical_json",
    );
  });

  it("rejects a valid canonical artifact under a different path binding", async () => {
    const sourceDirectory = await temporaryDirectory();
    const otherDirectory = await temporaryDirectory();
    const sourceBinding = maintenanceArtifactPathBindingHash(sourceDirectory);
    const otherBinding = maintenanceArtifactPathBindingHash(otherDirectory);
    const fixture = artifactFixtures(sourceBinding)[0];
    if (!fixture) throw new Error("The artifact fixture is missing.");
    const bytes = Buffer.from(
      serializeMaintenanceArtifact(fixture.artifact, sourceBinding),
    );

    expect(sourceBinding).not.toBe(otherBinding);
    expectArtifactError(
      () => fixture.parse(bytes, otherBinding),
      "path_binding_mismatch",
    );
  });

  it("binds file reads to both the fixed basename and canonical parent", async () => {
    const sourceDirectory = await temporaryDirectory();
    const otherDirectory = await temporaryDirectory();
    const sourceBinding = maintenanceArtifactPathBindingHash(sourceDirectory);
    const fixture = fixtureFor("upgrade-receipt", sourceBinding);
    const sourcePath = path.join(sourceDirectory, fixture.basename);
    const copiedPath = path.join(otherDirectory, fixture.basename);
    const bytes = serializeMaintenanceArtifact(
      fixture.artifact,
      sourceBinding,
    );
    await writeFile(sourcePath, bytes, "utf8");
    await writeFile(copiedPath, bytes, "utf8");

    expect(
      readMaintenanceArtifactFile(sourcePath, fixture.kind),
    ).toEqual(fixture.artifact);
    expectArtifactError(
      () => readMaintenanceArtifactFile(copiedPath, fixture.kind),
      "path_binding_mismatch",
    );
    expectArtifactError(
      () =>
        readMaintenanceArtifactFile(
          path.join(sourceDirectory, "wrong-name.json"),
          fixture.kind,
        ),
      "invalid_schema",
    );
  });

  it("keeps the production capability disabled where durable directory publication is unproven", async () => {
    expect(NODE_MAINTENANCE_ARTIFACT_PUBLISH_CAPABILITY.enabled).toBe(
      process.platform !== "win32",
    );
    expect(
      NODE_MAINTENANCE_ARTIFACT_PUBLISH_CAPABILITY.directoryDurability,
    ).toBe(
      process.platform === "win32"
        ? "unavailable"
        : "runtime-fsync-required",
    );

    if (process.platform === "win32") {
      const directory = await temporaryDirectory();
      const binding = maintenanceArtifactPathBindingHash(directory);
      const fixture = fixtureFor("upgrade-receipt", binding);
      expectArtifactError(
        () =>
          writeMaintenanceArtifactExclusive(
            path.join(directory, fixture.basename),
            fixture.artifact,
          ),
        "publish_capability_unavailable",
      );
      expect(await readdir(directory)).toEqual([]);
    }
  });

  it("publishes through an explicitly proven no-replace capability and cleans the temporary link", async () => {
    const directory = await temporaryDirectory();
    const binding = maintenanceArtifactPathBindingHash(directory);
    const fixture = fixtureFor("upgrade-receipt", binding);
    const destinationPath = path.join(directory, fixture.basename);
    let directorySyncCount = 0;
    const fileSystem = capableFileSystem({
      syncDirectory: (directoryPath) => {
        expect(directoryPath).toBe(directory);
        directorySyncCount += 1;
      },
    });

    const result = writeMaintenanceArtifactExclusive(
      destinationPath,
      fixture.artifact,
      { fileSystem },
    );

    expect(result.basename).toBe(fixture.basename);
    expect(result.byteCount).toBeGreaterThan(0);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(directorySyncCount).toBe(1);
    expect(
      readMaintenanceArtifactFile(destinationPath, fixture.kind),
    ).toEqual(fixture.artifact);
    expect((await readdir(directory)).sort()).toEqual([fixture.basename]);
  });

  it("never clobbers an existing destination and removes only its own temporary file", async () => {
    const directory = await temporaryDirectory();
    const binding = maintenanceArtifactPathBindingHash(directory);
    const fixture = fixtureFor("upgrade-receipt", binding);
    const destinationPath = path.join(directory, fixture.basename);
    const sentinel = "pre-existing-destination-canary";
    await writeFile(destinationPath, sentinel, "utf8");

    expectArtifactError(
      () =>
        writeMaintenanceArtifactExclusive(
          destinationPath,
          fixture.artifact,
          { fileSystem: capableFileSystem() },
        ),
      "destination_exists",
    );

    expect(await readFile(destinationPath, "utf8")).toBe(sentinel);
    expect((await readdir(directory)).sort()).toEqual([fixture.basename]);
  });

  it("fails closed on write and publish failures without creating a destination", async () => {
    for (const failure of ["write", "publish"] as const) {
      const directory = await temporaryDirectory();
      const binding = maintenanceArtifactPathBindingHash(directory);
      const fixture = fixtureFor("upgrade-receipt", binding);
      const destinationPath = path.join(directory, fixture.basename);
      const fileSystem = capableFileSystem(
        failure === "write"
          ? {
              writeExclusiveDurableTemporaryFile: () => {
                throw new Error("injected write failure");
              },
            }
          : {
              publishNoReplace: () => {
                throw new Error("injected publish failure");
              },
            },
      );

      expectArtifactError(
        () =>
          writeMaintenanceArtifactExclusive(
            destinationPath,
            fixture.artifact,
            { fileSystem },
          ),
        failure === "write" ? "write_failed" : "publish_failed",
      );
      expect(await readdir(directory)).toEqual([]);
    }
  });

  it("does not delete a published destination when verification or directory sync fails", async () => {
    for (const failure of ["verify", "directory"] as const) {
      const directory = await temporaryDirectory();
      const binding = maintenanceArtifactPathBindingHash(directory);
      const fixture = fixtureFor("upgrade-receipt", binding);
      const destinationPath = path.join(directory, fixture.basename);
      const fileSystem = capableFileSystem(
        failure === "verify"
          ? {
              publishNoReplace: (_temporaryPath, publishedPath) => {
                writeFileSync(publishedPath, "published-attacker-canary", {
                  encoding: "utf8",
                  flag: "wx",
                });
              },
            }
          : {
              syncDirectory: () => {
                throw new Error("injected directory sync failure");
              },
            },
      );

      expectArtifactError(
        () =>
          writeMaintenanceArtifactExclusive(
            destinationPath,
            fixture.artifact,
            { fileSystem },
          ),
        failure === "verify" ? "publish_failed" : "directory_sync_failed",
      );
      expect(await readFile(destinationPath, "utf8")).toBe(
        failure === "verify"
          ? "published-attacker-canary"
          : serializeMaintenanceArtifact(fixture.artifact, binding),
      );
      expect((await readdir(directory)).sort()).toEqual([fixture.basename]);
    }
  });

  it("rejects a disabled injected capability before invoking any filesystem method", async () => {
    const directory = await temporaryDirectory();
    const binding = maintenanceArtifactPathBindingHash(directory);
    const fixture = fixtureFor("upgrade-receipt", binding);
    const failIfCalled = () => {
      throw new Error("filesystem method must not be called");
    };
    const disabled: MaintenanceArtifactPublishFileSystem = {
      capability: {
        schemaVersion: 1,
        enabled: false,
        noReplaceStrategy: "hard-link",
        directoryDurability: "unavailable",
        reason: "windows-directory-fsync-unproven",
      },
      randomUuid: failIfCalled,
      writeExclusiveDurableTemporaryFile: failIfCalled,
      publishNoReplace: failIfCalled,
      removeTemporaryIfExists: failIfCalled,
      syncDirectory: failIfCalled,
    };

    expectArtifactError(
      () =>
        writeMaintenanceArtifactExclusive(
          path.join(directory, fixture.basename),
          fixture.artifact,
          { fileSystem: disabled },
        ),
      "publish_capability_unavailable",
    );
    expect(await readdir(directory)).toEqual([]);
  });

  it("binds a deactivated marker body to its deterministic restore-id basename", async () => {
    const directory = await temporaryDirectory();
    const binding = maintenanceArtifactPathBindingHash(directory);
    const fixture = fixtureFor("deactivated-marker", binding);
    const serialized = serializeMaintenanceArtifact(fixture.artifact, binding);
    const wrongBasename = maintenanceDeactivatedMarkerBasename(
      OTHER_RESTORE_ID,
    );
    await writeFile(path.join(directory, wrongBasename), serialized, "utf8");

    expectArtifactError(
      () =>
        readMaintenanceArtifactFile(
          path.join(directory, wrongBasename),
          "deactivated-marker",
        ),
      "invalid_schema",
    );
    expectArtifactError(
      () =>
        parseDeactivatedMarkerV1(
          Buffer.from(
            canonicalJson({
              ...fixture.artifact,
              deactivatedMarkerBasename: wrongBasename,
            }),
          ),
          binding,
        ),
      "invalid_schema",
    );
  });

  it("does not unlink an attacker-owned pre-existing temporary sentinel", async () => {
    const directory = await temporaryDirectory();
    const binding = maintenanceArtifactPathBindingHash(directory);
    const fixture = fixtureFor("deactivated-marker", binding);
    const destinationPath = path.join(directory, fixture.basename);
    const temporaryPath = path.join(
      directory,
      `.${fixture.basename}.${RESTORE_ID}.tmp`,
    );
    await writeFile(temporaryPath, "attacker-owned-temp-sentinel", "utf8");

    expectArtifactError(
      () =>
        writeMaintenanceArtifactExclusive(
          destinationPath,
          fixture.artifact,
          {
            fileSystem: capableFileSystem({
              randomUuid: () => RESTORE_ID,
            }),
          },
        ),
      "write_failed",
    );

    expect(await readFile(temporaryPath, "utf8")).toBe(
      "attacker-owned-temp-sentinel",
    );
    expect((await readdir(directory)).sort()).toEqual([
      path.basename(temporaryPath),
    ]);
  });

  it("binds restored receipt v2 to its restore marker and deterministic quarantine name", async () => {
    const directory = await temporaryDirectory();
    const binding = maintenanceArtifactPathBindingHash(directory);
    const fixture = artifactFixtures(binding).find(
      ({ artifact }) =>
        artifact.artifactType === "restored-receipt" &&
        artifact.schemaVersion === 2,
    );
    if (!fixture) throw new Error("Missing restored receipt v2 fixture.");

    for (const forged of [
      {
        ...fixture.artifact,
        deactivatedMarkerBasename:
          maintenanceDeactivatedMarkerBasename(OTHER_RESTORE_ID),
      },
      {
        ...fixture.artifact,
        quarantineBasename: "agent-host.sqlite.attacker.quarantine",
      },
    ]) {
      expectArtifactError(
        () =>
          parseRestoredReceiptV2(
            Buffer.from(canonicalJson(forged)),
            binding,
          ),
        "invalid_schema",
      );
    }
  });
});

interface ArtifactFixture {
  kind: MaintenanceArtifactReadKind;
  basename: string;
  artifact: MaintenanceArtifactDocument;
  parse(
    bytes: Uint8Array,
    expectedPathBindingSha256: string,
  ): MaintenanceArtifactDocument;
}

function artifactFixtures(binding: string): ArtifactFixture[] {
  return [
    {
      kind: "upgrade-receipt",
      basename: MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
      artifact: {
        artifactType: "upgrade-receipt",
        schemaVersion: 2,
        operationId: OPERATION_ID,
        pathBindingSha256: binding,
        sourceSchemaVersion: 3,
        targetSchemaVersion: 4,
        ariStoreBasename: "ari.json",
        hostDatabaseBasename: "agent-host.sqlite",
        backupBasename: "agent-host.sqlite.pre-v3-to-v4.bak",
        backupIdentityBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
        activationMarkerBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
        sourceAriSha256: HASH_A,
        sourceHostSha256: HASH_B,
        migratedHostSha256: HASH_C,
        completedAt: TIMESTAMP,
      },
      parse: parseUpgradeReceiptV2,
    },
    {
      kind: "backup-identity",
      basename: MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
      artifact: {
        artifactType: "backup-identity",
        schemaVersion: 2,
        operationId: OPERATION_ID,
        pathBindingSha256: binding,
        sourceSchemaVersion: 3,
        targetSchemaVersion: 4,
        sourceBasename: "agent-host.sqlite",
        backupBasename: "agent-host.sqlite.pre-v3-to-v4.bak",
        sourceByteCount: 1024,
        sourceSha256: HASH_A,
        backupByteCount: 1024,
        backupSha256: HASH_A,
        createdAt: TIMESTAMP,
      },
      parse: parseBackupIdentityV2,
    },
    {
      kind: "activation-marker",
      basename: MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
      artifact: {
        artifactType: "activation-marker",
        schemaVersion: 1,
        operationId: OPERATION_ID,
        pathBindingSha256: binding,
        upgradeReceiptBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
        upgradeReceiptSha256: HASH_A,
        activatedAt: TIMESTAMP,
      },
      parse: parseActivationMarkerV1,
    },
    {
      kind: "restore-intent",
      basename: MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
      artifact: {
        artifactType: "restore-intent",
        schemaVersion: 1,
        operationId: OPERATION_ID,
        pathBindingSha256: binding,
        restoreId: RESTORE_ID,
        upgradeReceiptBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
        upgradeReceiptSha256: HASH_A,
        backupIdentityBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
        backupIdentitySha256: HASH_B,
        requestedAt: TIMESTAMP,
      },
      parse: parseRestoreIntentV1,
    },
    {
      kind: "deactivated-marker",
      basename: maintenanceDeactivatedMarkerBasename(RESTORE_ID),
      artifact: {
        artifactType: "deactivated-marker",
        schemaVersion: 1,
        operationId: OPERATION_ID,
        pathBindingSha256: binding,
        restoreId: RESTORE_ID,
        deactivatedMarkerBasename:
          maintenanceDeactivatedMarkerBasename(RESTORE_ID),
        restoreIntentBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
        restoreIntentSha256: HASH_A,
        upgradeReceiptBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
        upgradeReceiptSha256: HASH_B,
        activationMarkerBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
        activationMarkerSha256: HASH_C,
        deactivatedAt: TIMESTAMP,
      },
      parse: parseDeactivatedMarkerV1,
    },
    {
      kind: "restore-intent",
      basename: MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
      artifact: {
        artifactType: "restore-intent",
        schemaVersion: 2,
        operationId: OPERATION_ID,
        pathBindingSha256: binding,
        restoreId: RESTORE_ID,
        upgradeReceiptBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
        upgradeReceiptSha256: HASH_A,
        backupIdentityBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
        backupIdentitySha256: HASH_B,
        activationMarkerBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
        activationMarkerSha256: HASH_C,
        deactivatedMarkerBasename:
          maintenanceDeactivatedMarkerBasename(RESTORE_ID),
        candidateBasename:
          `agent-host.sqlite.restore.${RESTORE_ID}.candidate`,
        quarantineBasename:
          `agent-host.sqlite.restore.${RESTORE_ID}.quarantine`,
        preRestoreHostByteCount: 2048,
        preRestoreHostSha256: HASH_C,
        backupCandidateByteCount: 1024,
        backupCandidateSha256: HASH_A,
        requestedAt: TIMESTAMP,
      },
      parse: parseRestoreIntentV2,
    },
    {
      kind: "restored-receipt",
      basename: MAINTENANCE_ARTIFACT_BASENAMES.restoredReceipt,
      artifact: {
        artifactType: "restored-receipt",
        schemaVersion: 1,
        operationId: OPERATION_ID,
        pathBindingSha256: binding,
        restoreId: RESTORE_ID,
        restoreIntentBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
        restoreIntentSha256: HASH_A,
        restoredHostBasename: "agent-host.sqlite",
        restoredHostSha256: HASH_B,
        restoredAt: TIMESTAMP,
      },
      parse: parseRestoredReceiptV1,
    },
    {
      kind: "restored-receipt",
      basename: MAINTENANCE_ARTIFACT_BASENAMES.restoredReceipt,
      artifact: {
        artifactType: "restored-receipt",
        schemaVersion: 2,
        operationId: OPERATION_ID,
        pathBindingSha256: binding,
        restoreId: RESTORE_ID,
        restoreIntentBasename:
          MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
        restoreIntentSha256: HASH_A,
        deactivatedMarkerBasename:
          maintenanceDeactivatedMarkerBasename(RESTORE_ID),
        deactivatedMarkerSha256: HASH_B,
        restoredHostBasename: "agent-host.sqlite",
        restoredHostByteCount: 1024,
        restoredHostSha256: HASH_C,
        quarantineBasename:
          `agent-host.sqlite.restore.${RESTORE_ID}.quarantine`,
        quarantineByteCount: 2048,
        quarantineSha256: HASH_B,
        restoredAt: TIMESTAMP,
      },
      parse: parseRestoredReceiptV2,
    },
  ];
}

function fixtureFor(
  kind: MaintenanceArtifactReadKind,
  binding: string,
): ArtifactFixture {
  const fixture = artifactFixtures(binding).find(
    (candidate) => candidate.kind === kind,
  );
  if (!fixture) throw new Error(`Missing ${kind} fixture.`);
  return fixture;
}

function capableFileSystem(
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
    // The test double explicitly supplies the otherwise platform-dependent
    // durability proof; production remains disabled on Windows.
    syncDirectory: () => undefined,
    ...overrides,
  };
}

function expectArtifactError(
  operation: () => unknown,
  code: MaintenanceArtifactError["code"],
): void {
  expect(operation).toThrowError(
    expect.objectContaining<Partial<MaintenanceArtifactError>>({ code }),
  );
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    path.join(process.cwd(), ".ari-maintenance-artifacts-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}
