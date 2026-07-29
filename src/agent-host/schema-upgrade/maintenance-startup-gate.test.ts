import { describe, expect, it, vi } from "vitest";

import {
  MaintenanceStartupGateError,
  assertMaintenanceStartupAllowed,
} from "./maintenance-startup-gate";

const INPUT = {
  ariStorePath: "C:\\isolated\\ari.json",
  hostDatabasePath: "C:\\isolated\\ari-agent-host.db",
  environment: { NODE_ENV: "test" },
} as const;

describe("maintenance startup gate", () => {
  it("preserves first-run and unmanaged-v4 compatibility when no maintenance evidence exists", async () => {
    const inspect = vi.fn();

    await expect(
      assertMaintenanceStartupAllowed(INPUT, {
        readDirectoryNames: async () => ["ari-agent-host.db", "unrelated.txt"],
        inspect,
      }),
    ).resolves.toEqual({
      schemaVersion: 1,
      status: "allowed",
      code: "maintenance_not_present",
    });
    expect(inspect).not.toHaveBeenCalled();
  });

  it.each([
    "ari-schema-upgrade.activation.v1.json",
    "ARI-SCHEMA-UPGRADE.ACTIVATION.V1.JSON",
    ".ari-schema-upgrade.activation.v1.json.018f63b3-9757-7a21-8f12-111111111111.tmp",
    "ari-schema-upgrade.future.v99.json",
    "ari-agent-host.db.v4-upgrade-receipt.json",
    "ari-agent-host.db.pre-v3-to-v4.bak",
    "ari-agent-host.db.restore.018f63b3-9757-7a21-8f12-111111111111.candidate",
    "ari-agent-host.db.restore.untrusted-name",
    ".ari-agent-host.db.restore.untrusted-name.tmp",
  ])("requires strict inspection when %s exists", async (evidence) => {
    const inspect = vi.fn(async () => ({
      schemaVersion: 1 as const,
      status: "active" as const,
      code: "migration_active" as const,
    }));

    await expect(
      assertMaintenanceStartupAllowed(INPUT, {
        readDirectoryNames: async () => [evidence],
        inspect,
      }),
    ).resolves.toEqual({
      schemaVersion: 1,
      status: "allowed",
      code: "migration_active",
    });
    expect(inspect).toHaveBeenCalledOnce();
  });

  it.each([
    ["upgrade_required", "upgrade_ready"],
    ["migrated_inactive", "migration_inactive"],
    ["restore_in_progress", "restore_pending"],
    ["restored", "restore_complete"],
    ["recovery_required", "artifact_invalid"],
    ["active", "restore_pending"],
  ] as const)(
    "blocks maintenance state %s/%s without projecting private details",
    async (status, code) => {
      let captured: unknown;
      try {
        await assertMaintenanceStartupAllowed(INPUT, {
          readDirectoryNames: async () => [
            "ari-schema-upgrade.activation.v1.json",
          ],
          inspect: async () => ({ schemaVersion: 1, status, code }),
        });
      } catch (error) {
        captured = error;
      }
      expect(captured).toBeInstanceOf(MaintenanceStartupGateError);
      expect(captured).toMatchObject({ code: "maintenance_startup_blocked" });
      expect(String(captured)).not.toContain(INPUT.ariStorePath);
      expect(String(captured)).not.toContain(INPUT.hostDatabasePath);
    },
  );

  it("fails closed when directory enumeration or inspection fails", async () => {
    await expect(
      assertMaintenanceStartupAllowed(INPUT, {
        readDirectoryNames: async () => {
          throw new Error("private-directory-canary");
        },
      }),
    ).rejects.toMatchObject({ code: "maintenance_startup_blocked" });

    await expect(
      assertMaintenanceStartupAllowed(INPUT, {
        readDirectoryNames: async () => [
          "ari-schema-upgrade.activation.v1.json",
        ],
        inspect: async () => {
          throw new Error("private-inspection-canary");
        },
      }),
    ).rejects.toMatchObject({ code: "maintenance_startup_blocked" });
  });

  it("rejects invalid paths before touching the filesystem", async () => {
    const readDirectoryNames = vi.fn();
    await expect(
      assertMaintenanceStartupAllowed(
        { ...INPUT, hostDatabasePath: "bad\0path" },
        { readDirectoryNames },
      ),
    ).rejects.toMatchObject({ code: "maintenance_startup_blocked" });
    expect(readDirectoryNames).not.toHaveBeenCalled();
  });
});
