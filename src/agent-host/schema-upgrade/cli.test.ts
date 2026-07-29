import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runMaintenanceCli } from "./cli";
import { MaintenanceInspectError } from "./maintenance-inspect";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("maintenance CLI", () => {
  it("emits one minimal safe JSON line for inspect", async () => {
    const secret = "cli-secret-canary";
    const absolutePath = path.resolve("private", "agent-host.sqlite");
    let capturedEnvironment: NodeJS.ProcessEnv | undefined;

    const result = await runMaintenanceCli(["inspect"], {
      environment: {
        NODE_ENV: "test",
        ARI_AGENT_HOST_TOKEN: secret,
        ARI_AGENT_HOST_DB: absolutePath,
      },
      inspect: async (input) => {
        capturedEnvironment = input.environment;
        return {
          schemaVersion: 1,
          status: "active",
          code: "migration_active",
        };
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual({
      schemaVersion: 1,
      ok: true,
      status: "active",
      code: "migration_active",
    });
    expect(capturedEnvironment?.ARI_AGENT_HOST_TOKEN).toBe(secret);
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout).not.toContain(absolutePath);
    expect(result.stdout).not.toMatch(/[0-9a-f]{64}/);
    expect(result.stdout).not.toContain("receipt");
    expect(result.stdout).not.toContain("error");
  });

  it("projects only a fixed inspect code and discards internal error details", async () => {
    const absolutePath = path.resolve("private", "ari.json");
    const secret = "internal-error-secret-canary";
    const result = await runMaintenanceCli(["inspect"], {
      inspect: async () => {
        throw new Error(`${absolutePath}: ${secret}`);
      },
    });

    expect(result).toEqual({
      exitCode: 2,
      stdout:
        '{"code":"inspect_failed","ok":false,"schemaVersion":1}\n',
    });
    expect(result.stdout).not.toContain(absolutePath);
    expect(result.stdout).not.toContain(secret);
  });

  it("preserves only an allowlisted MaintenanceInspectError code", async () => {
    const result = await runMaintenanceCli(["inspect"], {
      inspect: async () => {
        throw new MaintenanceInspectError("inspect_source_unavailable");
      },
    });

    expect(JSON.parse(result.stdout)).toEqual({
      schemaVersion: 1,
      ok: false,
      code: "inspect_source_unavailable",
    });
  });

  it.each(["apply", "restore"] as const)(
    "keeps %s disabled with zero filesystem writes",
    async (command) => {
      const directory = await temporaryDirectory();
      const sentinelPath = path.join(directory, "sentinel.txt");
      await writeFile(sentinelPath, "zero-write-canary", "utf8");
      const beforeNames = await readdir(directory);
      const beforeSentinel = await readFile(sentinelPath, "utf8");

      const result = await runMaintenanceCli([command], {
        environment: {
          NODE_ENV: "test",
          ARI_DATA_DIR: directory,
          ARI_AGENT_HOST_DB: path.join(directory, "agent-host.sqlite"),
        },
        inspect: async () => {
          throw new Error("disabled commands must not inspect");
        },
      });

      expect(result).toEqual({
        exitCode: 3,
        stdout:
          '{"code":"maintenance_command_disabled","ok":false,"schemaVersion":1}\n',
      });
      expect(await readdir(directory)).toEqual(beforeNames);
      expect(await readFile(sentinelPath, "utf8")).toBe(beforeSentinel);
    },
  );

  it.each([
    { argv: [] as string[] },
    { argv: ["unknown"] },
    { argv: ["inspect", "unexpected-argument"] },
  ])("rejects an invalid command shape without inspection", async ({ argv }) => {
    let inspected = false;
    const result = await runMaintenanceCli(argv, {
      inspect: async () => {
        inspected = true;
        throw new Error("must not run");
      },
    });

    expect(inspected).toBe(false);
    expect(result).toEqual({
      exitCode: 2,
      stdout:
        '{"code":"maintenance_command_invalid","ok":false,"schemaVersion":1}\n',
    });
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    path.join(process.cwd(), ".ari-maintenance-cli-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}
