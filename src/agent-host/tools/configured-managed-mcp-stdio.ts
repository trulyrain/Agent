import { realpath } from "node:fs/promises";
import path from "node:path";

import { AgentHostError } from "../errors";
import { probeInstalledWindowsRuntimeBroker } from "../runtime/windows-runtime-broker-probe";
import { ManagedMcpStdioAdapter } from "./managed-mcp-stdio-adapter";
import { verifyManagedToolCommandBundles } from "./managed-tool-bundle-verifier";
import { loadManagedToolCommandCatalog } from "./managed-tool-command-loader";
import type { ManagedToolCommandCatalog } from "./managed-tool-command-catalog";
import { WindowsBrokerMcpPipeTransport } from "./windows-broker-mcp-channel";
import { WindowsBrokerMcpSupervisor, type WindowsBrokerMcpTransport } from "./windows-broker-mcp-supervisor";

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const DEPLOYMENT_HEALTH_TOOL_ID = "mcp:deployment-health";
const DEPLOYMENT_HEALTH_OPERATION = "deployment.health.run";

export async function createConfiguredManagedMcpStdioAdapter(input: {
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  loadCatalog?: typeof loadManagedToolCommandCatalog;
  probeBroker?: typeof probeInstalledWindowsRuntimeBroker;
  transport?: WindowsBrokerMcpTransport;
  resolveRealPath?: typeof realpath;
  verifyBundles?: typeof verifyManagedToolCommandBundles;
} = {}): Promise<ManagedMcpStdioAdapter | undefined> {
  const environment = input.environment ?? process.env;
  if (environment.ARI_MANAGED_MCP_STDIO_LAUNCH !== "1") return undefined;
  if ((input.platform ?? process.platform) !== "win32") throw configurationError();
  const programFiles = environment.ProgramFiles?.trim();
  const catalogPath = environment.ARI_MANAGED_MCP_COMMAND_CATALOG_PATH?.trim();
  const catalogHash = environment.ARI_MANAGED_MCP_COMMAND_CATALOG_SHA256?.trim();
  const workspaceSetting = environment.ARI_WORKSPACE_ROOT?.trim();
  const deploymentHealthWorkspaceSetting =
    environment.ARI_DEPLOYMENT_HEALTH_WORKSPACE_ROOT?.trim();
  if (!programFiles || !catalogPath || !catalogHash || !workspaceSetting || !path.win32.isAbsolute(programFiles) || !path.win32.isAbsolute(catalogPath) || !HASH.test(catalogHash)) {
    throw configurationError();
  }
  try {
    const catalogRoot = path.win32.join(programFiles, "Ari Runtime Broker", "tool-catalogs");
    const catalog = (input.loadCatalog ?? loadManagedToolCommandCatalog)({ catalogPath, expectedSha256: catalogHash, allowedRoot: catalogRoot });
    (input.verifyBundles ?? verifyManagedToolCommandBundles)({
      catalog,
      installRoot: path.win32.join(programFiles, "Ari Runtime Broker", "tool-bundles"),
    });
    await (input.probeBroker ?? probeInstalledWindowsRuntimeBroker)();
    const resolvePath = input.resolveRealPath ?? realpath;
    const workspaceRoot = await resolvePath(path.resolve(workspaceSetting));
    const deploymentHealthWorkspaceRoot = deploymentHealthWorkspaceSetting
      ? await resolvePath(path.resolve(deploymentHealthWorkspaceSetting))
      : undefined;
    const supervisor = new WindowsBrokerMcpSupervisor({
      catalog,
      transport: input.transport ?? new WindowsBrokerMcpPipeTransport(),
      resolveWorkspace: async (request) => {
        if (
          request.toolId === DEPLOYMENT_HEALTH_TOOL_ID &&
          request.operation === DEPLOYMENT_HEALTH_OPERATION
        ) {
          if (!deploymentHealthWorkspaceRoot) throw configurationError();
          return deploymentHealthWorkspaceRoot;
        }
        return resolveManagedWorkspace(
          workspaceRoot,
          request.projectId,
          resolvePath,
        );
      },
    });
    return new ManagedMcpStdioAdapter(catalog, supervisor);
  } catch (error) {
    if (error instanceof AgentHostError) throw error;
    throw new AgentHostError(
      "managed_mcp_stdio_attestation_invalid",
      "The managed MCP stdio catalog or Windows Runtime Broker failed verification.",
      503,
      { cause: error },
    );
  }
}

async function resolveManagedWorkspace(root: string, projectId: string, resolvePath: typeof realpath): Promise<string> {
  if (!PROJECT_ID.test(projectId)) throw configurationError();
  const candidate = await resolvePath(path.join(root, "projects", projectId));
  const relative = path.relative(root, candidate);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw configurationError();
  return candidate;
}

function configurationError(): AgentHostError {
  return new AgentHostError("invalid_configuration", "The managed MCP stdio configuration is invalid.", 500);
}

export type ManagedMcpCatalogLoader = (input: {
  catalogPath: string;
  expectedSha256: string;
  allowedRoot?: string;
}) => ManagedToolCommandCatalog;
