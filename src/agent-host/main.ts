import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { AgentHostDatabase } from "./database";
import { AgentHostError } from "./errors";
import { createConfiguredWindowsBrokerRuntime } from "./runtime/windows-broker-runtime-factory";
import { createConfiguredWindowsBrokerTerminalFactory } from "./terminal/windows-broker-terminal-runtime-factory";
import { assertMaintenanceStartupAllowed } from "./schema-upgrade/maintenance-startup-gate";
import { AgentHostServer } from "./server";
import { createConfiguredGitWorkspaceRuntimeFactory } from "./workspace/configured-git-workspace-runtime";
import { createConfiguredForgeGitPush } from "./forge/credential-isolated-git-push";
import { ForgeHostRuntime } from "./forge/forge-host-runtime";
import { WindowsDpapiForgeCredentialResolver } from "./forge/windows-dpapi-forge-credential";
import { WindowsDpapiToolCredentialResolver } from "./tools/windows-dpapi-tool-credential";
import { DefaultManagedToolAdapterRegistry } from "./tools/managed-mcp-http-adapter";
import { createConfiguredManagedMcpStdioAdapter } from "./tools/configured-managed-mcp-stdio";
import { PlaywrightManagedBrowserAdapter } from "./browser/playwright-managed-browser-adapter";
import { WindowsDpapiManagedBrowserCredentialResolver } from "./browser/managed-browser-credential";

interface AgentHostShutdownResources {
  server: Pick<AgentHostServer, "close">;
  database: Pick<AgentHostDatabase, "close">;
}

export interface AgentHostShutdownController {
  shutdown(): Promise<void>;
}

export function createAgentHostShutdownController(
  resources: AgentHostShutdownResources,
): AgentHostShutdownController {
  let attempt: Promise<void> | undefined;
  let closed = false;
  return {
    async shutdown(): Promise<void> {
      if (closed) return;
      if (attempt) return attempt;
      const current = (async () => {
        await resources.server.close();
        resources.database.close();
        closed = true;
      })();
      attempt = current;
      try {
        await current;
      } finally {
        if (attempt === current) attempt = undefined;
      }
    },
  };
}

async function main(): Promise<void> {
  const token = process.env.ARI_AGENT_HOST_TOKEN?.trim();
  if (!token) throw new Error("ARI_AGENT_HOST_TOKEN is required.");
  const port = positivePort(process.env.ARI_AGENT_HOST_PORT, 3210);
  const databasePath = path.resolve(
    process.env.ARI_AGENT_HOST_DB?.trim() ||
      path.join(os.homedir(), ".ari", "agent-host", "ari-agent-host.db"),
  );
  const ariDataDirectory = path.resolve(
    process.env.ARI_DATA_DIR?.trim() || path.join(process.cwd(), "data"),
  );
  await assertMaintenanceStartupAllowed({
    ariStorePath: path.join(ariDataDirectory, "ari.json"),
    hostDatabasePath: databasePath,
    environment: process.env,
  });
  const database = new AgentHostDatabase(databasePath);
  const credentialDirectory = path.join(path.dirname(databasePath), "secrets");
  const credentialResolver = new WindowsDpapiToolCredentialResolver(credentialDirectory);
  let runtimeSupervisor;
  let terminalRuntimeFactory;
  let gitWorkspaceRuntimeFactory;
  let forgeGitPush;
  let forgeRuntime;
  let managedBrowserAdapter;
  let managedMcpStdioAdapter;
  try {
    runtimeSupervisor =
      await createConfiguredWindowsBrokerRuntime({ database });
    terminalRuntimeFactory =
      await createConfiguredWindowsBrokerTerminalFactory({
        database,
        sensitiveValues: () => [token],
      });
    gitWorkspaceRuntimeFactory =
      await createConfiguredGitWorkspaceRuntimeFactory({ database });
    forgeGitPush =
      process.env.ARI_FORGE_RUNTIME_LAUNCH === "1"
        ? await createConfiguredForgeGitPush()
        : undefined;
    forgeRuntime =
      process.env.ARI_FORGE_RUNTIME_LAUNCH === "1"
        ? new ForgeHostRuntime(database, {
            ariStorePath: path.join(ariDataDirectory, "ari.json"),
            secretStore: new WindowsDpapiForgeCredentialResolver(
              credentialDirectory,
            ),
            ...(forgeGitPush ? { gitPush: forgeGitPush } : {}),
          })
        : undefined;
    managedBrowserAdapter = process.env.ARI_MANAGED_BROWSER_LAUNCH === "1"
      ? new PlaywrightManagedBrowserAdapter({ sensitiveValues: () => [token] })
      : undefined;
    managedMcpStdioAdapter = await createConfiguredManagedMcpStdioAdapter();
  } catch (error) {
    database.close();
    throw error;
  }
  let launcherShutdown: (() => Promise<void>) | undefined;
  const server = new AgentHostServer({
    database,
    token,
    hostId: randomUUID(),
    port,
    ...(runtimeSupervisor ? { runtimeSupervisor } : {}),
    ...(terminalRuntimeFactory
      ? { terminalRuntimeFactory }
      : {}),
    ...(gitWorkspaceRuntimeFactory
      ? { gitWorkspaceRuntimeFactory }
      : {}),
    ...(forgeRuntime ? { forgeRuntime } : {}),
    managedToolCredentialResolver: credentialResolver,
    managedToolAdapters: new DefaultManagedToolAdapterRegistry(undefined, managedMcpStdioAdapter),
    managedToolArtifactDirectory: path.join(path.dirname(databasePath), "artifacts", "tools"),
    ...(managedBrowserAdapter ? { managedBrowserAdapter } : {}),
    ...(managedBrowserAdapter ? { managedBrowserCredentialResolver: new WindowsDpapiManagedBrowserCredentialResolver(credentialResolver) } : {}),
    managedBrowserArtifactDirectory: path.join(path.dirname(databasePath), "artifacts", "browser"),
    assistantScheduleRequestDirectory: path.join(
      path.dirname(databasePath),
      "assistant-schedules",
    ),
    databaseLineageLeaseDirectory: path.join(
      os.homedir(),
      ".ari",
      "agent-host",
      "lineage-leases",
    ),
    requestLauncherShutdown: async () => {
      const shutdown = launcherShutdown;
      if (!shutdown) {
        throw new AgentHostError(
          "launcher_shutdown_unavailable",
          "The launcher shutdown controller is unavailable.",
          503,
        );
      }
      await shutdown();
    },
  });
  const shutdown = createAgentHostShutdownController({
    server,
    database,
  });

  let shutdownFailureHold: NodeJS.Timeout | undefined;
  const close = async (): Promise<void> => {
    try {
      await shutdown.shutdown();
      if (shutdownFailureHold) {
        clearInterval(shutdownFailureHold);
        shutdownFailureHold = undefined;
      }
    } catch (error) {
      // A failed drain must not be converted into process exit merely because
      // no other ref'ed handle happens to remain. Keep signal handlers alive
      // so an operator can retry the exact same shutdown path.
      shutdownFailureHold ??= setInterval(() => undefined, 60_000);
      throw error;
    }
  };
  launcherShutdown = close;
  const requestShutdown = (
    exitCode: number,
    source: string,
  ): void => {
    if (exitCode !== 0 || process.exitCode === undefined) {
      process.exitCode = exitCode;
    }
    void close().catch((error) => {
      console.error(
        `Agent Host ${source} shutdown is waiting for a safe retry: ${safeError(error)}`,
      );
    });
  };
  process.on("SIGINT", () => requestShutdown(0, "SIGINT"));
  process.on("SIGTERM", () => requestShutdown(0, "SIGTERM"));
  process.on("uncaughtException", (error) => {
    console.error(`Agent Host stopped after an uncaught exception: ${safeError(error)}`);
    requestShutdown(1, "uncaught-exception");
  });
  process.on("unhandledRejection", (error) => {
    console.error(`Agent Host stopped after an unhandled rejection: ${safeError(error)}`);
    requestShutdown(1, "unhandled-rejection");
  });

  try {
    await server.start();
  } catch (error) {
    try {
      await close();
    } catch (shutdownError) {
      throw new AggregateError(
        [error, shutdownError],
        "Agent Host startup failed and its resources could not be safely closed.",
      );
    }
    throw error;
  }
  const health = server.service.health();
  console.log(
    `Ari Agent Host ${health.hostVersion} listening on 127.0.0.1:${port} (protocol ${health.protocolVersion}, schema ${health.schemaVersion}).`,
  );
}

function positivePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("ARI_AGENT_HOST_PORT must be a valid TCP port.");
  }
  return port;
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

export function safeAgentHostStartupFailure(error: unknown): string {
  const code = nestedErrorCode(error);
  if (code === "migration_preflight_required") {
    return "The Agent Host database requires a coordinated schema upgrade before startup. No migration was attempted.";
  }
  if (code === "maintenance_startup_blocked") {
    return "Agent Host storage has an incomplete or invalid maintenance state. Startup was stopped safely.";
  }
  if (code === "offline_maintenance_locked") {
    return "Agent Host storage is in use or has a stale writer marker. Automatic marker recovery is disabled.";
  }
  if (code === "offline_maintenance_lock_changed") {
    return "The Agent Host storage lock changed during startup. Startup was stopped safely.";
  }
  if (code === "integrity_error") {
    return "The Agent Host database failed schema or integrity validation. Startup was stopped safely.";
  }
  if (code === "invalid_configuration") {
    return "The Agent Host configuration is invalid. Startup was stopped safely.";
  }
  if (code && /^[a-z][a-z0-9_]{0,127}$/u.test(code)) {
    return `Agent Host startup failed safely. [${code}]`;
  }
  return "Agent Host startup failed safely.";
}

function nestedErrorCode(error: unknown): string | undefined {
  if (
    error instanceof Error &&
    "code" in error &&
    typeof (error as Error & { code?: unknown }).code === "string"
  ) {
    return (error as Error & { code: string }).code;
  }
  if (error instanceof AggregateError) {
    for (const nested of error.errors) {
      const code = nestedErrorCode(nested);
      if (code) return code;
    }
  }
  return undefined;
}

if (
  typeof require !== "undefined" &&
  require.main === module
) {
  void main().catch((error) => {
    console.error(`Ari Agent Host failed to start: ${safeAgentHostStartupFailure(error)}`);
    process.exitCode = 1;
  });
}
