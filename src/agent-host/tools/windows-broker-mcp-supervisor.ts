import { randomUUID } from "node:crypto";

import type { ManagedMcpStdioSession, ManagedMcpStdioSupervisor } from "./managed-mcp-stdio-adapter";
import type { ManagedToolCommand, ManagedToolCommandCatalog } from "./managed-tool-command-catalog";
import type { ManagedToolRuntime } from "./managed-tool-runtime-protocol";
import { createOwnedWindowsBrokerMcpLaunch, createOwnedWindowsBrokerMcpProbe } from "./windows-broker-mcp-launch";
import type { WindowsBrokerMcpLaunchBinding } from "./windows-broker-mcp-protocol";

export interface WindowsBrokerMcpTransport {
  open(input: {
    command: ManagedToolCommand;
    runtime: ManagedToolRuntime;
    binding: WindowsBrokerMcpLaunchBinding;
    launchNonce: Uint8Array;
    workspacePath?: Uint8Array;
    credentials: ReadonlyMap<string, Uint8Array>;
    signal: AbortSignal;
  }): Promise<ManagedMcpStdioSession>;
}

export class WindowsBrokerMcpSupervisor implements ManagedMcpStdioSupervisor {
  constructor(private readonly options: {
    catalog: ManagedToolCommandCatalog;
    transport: WindowsBrokerMcpTransport;
    resolveWorkspace?: (projectId: string) => Promise<string> | string;
    probeId?: () => string;
  }) {}

  async open(input: Parameters<ManagedMcpStdioSupervisor["open"]>[0]): Promise<ManagedMcpStdioSession> {
    const credentialSlotIds = [...input.credentials.keys()];
    const launch = input.purpose === "probe"
      ? createOwnedWindowsBrokerMcpProbe({
          catalog: this.options.catalog,
          command: input.command,
          runtime: input.runtime,
          credentialSlotIds,
          probeId: (this.options.probeId ?? (() => `mcp-probe:${randomUUID()}`))(),
        })
      : createOwnedWindowsBrokerMcpLaunch({
          catalog: this.options.catalog,
          command: input.command,
          runtime: input.runtime,
          invocation: requireInvocation(input.invocation),
          credentialSlotIds,
          ...(input.runtime.workspaceAccess === "read"
            ? { workspacePath: await this.resolveWorkspace(input.invocation?.provenance.projectId) }
            : {}),
        });
    return launch.consumeAndDispose((owned) => this.options.transport.open({
      command: input.command,
      runtime: input.runtime,
      binding: owned.binding,
      launchNonce: owned.launchNonce,
      ...(owned.workspacePath ? { workspacePath: owned.workspacePath } : {}),
      credentials: input.credentials,
      signal: input.signal,
    }));
  }

  private async resolveWorkspace(projectId?: string): Promise<string> {
    if (!projectId || !this.options.resolveWorkspace) {
      throw new Error("The Windows Broker MCP workspace resolver is unavailable.");
    }
    return this.options.resolveWorkspace(projectId);
  }
}

function requireInvocation(value: Parameters<ManagedMcpStdioSupervisor["open"]>[0]["invocation"]) {
  if (!value) throw new Error("The Windows Broker MCP invocation provenance is missing.");
  return value;
}
