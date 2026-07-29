import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AgentHostError } from "./errors";
import {
  createAgentHostShutdownController,
  safeAgentHostStartupFailure,
} from "./main";

describe("Agent Host shutdown controller", () => {
  it("checks the maintenance startup gate before opening the Host database", async () => {
    const source = await readFile(
      path.join(process.cwd(), "src", "agent-host", "main.ts"),
      "utf8",
    );
    const gate = source.indexOf("await assertMaintenanceStartupAllowed({");
    const databaseOpen = source.indexOf(
      "const database = new AgentHostDatabase(databasePath);",
    );

    expect(gate).toBeGreaterThanOrEqual(0);
    expect(databaseOpen).toBeGreaterThan(gate);
  });

  it("does not close the database when the server drain fails and allows retry", async () => {
    const closeServer = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("synthetic drain failure"))
      .mockResolvedValue(undefined);
    const closeDatabase = vi.fn<() => void>();
    const controller = createAgentHostShutdownController({
      server: { close: closeServer },
      database: { close: closeDatabase },
    });

    await expect(controller.shutdown()).rejects.toThrow(
      "synthetic drain failure",
    );
    expect(closeServer).toHaveBeenCalledTimes(1);
    expect(closeDatabase).not.toHaveBeenCalled();

    await expect(controller.shutdown()).resolves.toBeUndefined();
    expect(closeServer).toHaveBeenCalledTimes(2);
    expect(closeDatabase).toHaveBeenCalledTimes(1);

    await expect(controller.shutdown()).resolves.toBeUndefined();
    expect(closeServer).toHaveBeenCalledTimes(2);
    expect(closeDatabase).toHaveBeenCalledTimes(1);
  });

  it("shares one in-flight drain across concurrent shutdown requests", async () => {
    let releaseDrain!: () => void;
    const closeServer = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseDrain = resolve;
        }),
    );
    const closeDatabase = vi.fn<() => void>();
    const controller = createAgentHostShutdownController({
      server: { close: closeServer },
      database: { close: closeDatabase },
    });

    const first = controller.shutdown();
    const second = controller.shutdown();
    expect(closeServer).toHaveBeenCalledTimes(1);
    expect(closeDatabase).not.toHaveBeenCalled();

    releaseDrain();
    await expect(Promise.all([first, second])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(closeServer).toHaveBeenCalledTimes(1);
    expect(closeDatabase).toHaveBeenCalledTimes(1);
  });

  it("maps known startup error codes to static guidance without leaking details", () => {
    const privateCanary = "private-path-and-token-canary";
    const migration = safeAgentHostStartupFailure(
      new AgentHostError(
        "migration_preflight_required",
        privateCanary,
        409,
      ),
    );
    const locked = safeAgentHostStartupFailure(
      Object.assign(new Error(privateCanary), {
        code: "offline_maintenance_locked",
      }),
    );
    const maintenance = safeAgentHostStartupFailure(
      Object.assign(new Error(privateCanary), {
        code: "maintenance_startup_blocked",
      }),
    );
    const aggregate = safeAgentHostStartupFailure(
      new AggregateError([
        new Error(privateCanary),
        new AgentHostError("integrity_error", privateCanary, 500),
      ]),
    );
    const unknown = safeAgentHostStartupFailure(
      new Error(privateCanary),
    );
    const runtime = safeAgentHostStartupFailure(
      Object.assign(new Error(privateCanary), {
        code: "runtime_controller_recovery_failed",
      }),
    );

    expect(migration).toMatch(/coordinated schema upgrade/i);
    expect(locked).toMatch(/stale writer marker/i);
    expect(aggregate).toMatch(/integrity validation/i);
    expect(unknown).toBe("Agent Host startup failed safely.");
    expect(runtime).toBe(
      "Agent Host startup failed safely. [runtime_controller_recovery_failed]",
    );
    expect(maintenance).toMatch(/maintenance state/i);
    for (const message of [
      migration,
      locked,
      maintenance,
      aggregate,
      unknown,
      runtime,
    ]) {
      expect(message).not.toContain(privateCanary);
    }
  });
});
