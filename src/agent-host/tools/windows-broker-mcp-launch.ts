import { createHash, randomBytes } from "node:crypto";
import { inspect } from "node:util";
import path from "node:path";

import { payloadHash, sha256 } from "../canonical";
import type { ManagedToolCommand, ManagedToolCommandCatalog } from "./managed-tool-command-catalog";
import type { ManagedToolInvocation } from "./managed-tool-invocation-protocol";
import type { ManagedToolRuntime } from "./managed-tool-runtime-protocol";
import { sealWindowsBrokerMcpLaunchBinding, type WindowsBrokerMcpLaunchBinding } from "./windows-broker-mcp-protocol";

const MAX_WORKSPACE_BYTES = 32 * 1024;

export class OwnedWindowsBrokerMcpLaunch {
  readonly binding: WindowsBrokerMcpLaunchBinding;
  #launchNonce: Buffer | undefined;
  #workspacePath: Buffer | undefined;

  constructor(binding: WindowsBrokerMcpLaunchBinding, launchNonce: Buffer, workspacePath?: Buffer) {
    this.binding = binding;
    this.#launchNonce = launchNonce;
    this.#workspacePath = workspacePath;
  }

  async consumeAndDispose<T>(consume: (input: {
    binding: WindowsBrokerMcpLaunchBinding;
    launchNonce: Buffer;
    workspacePath?: Buffer;
  }) => Promise<T> | T): Promise<T> {
    const launchNonce = this.#launchNonce;
    const workspacePath = this.#workspacePath;
    if (!launchNonce) throw new Error("The Windows Broker MCP launch plan was already consumed.");
    this.#launchNonce = undefined;
    this.#workspacePath = undefined;
    try {
      return await consume({ binding: this.binding, launchNonce, ...(workspacePath ? { workspacePath } : {}) });
    } finally {
      launchNonce.fill(0);
      workspacePath?.fill(0);
    }
  }

  dispose(): void {
    this.#launchNonce?.fill(0);
    this.#workspacePath?.fill(0);
    this.#launchNonce = undefined;
    this.#workspacePath = undefined;
  }

  toJSON(): Record<string, never> { return {}; }
  [inspect.custom](): string { return "OwnedWindowsBrokerMcpLaunch {}"; }
}

export function createOwnedWindowsBrokerMcpLaunch(input: {
  catalog: ManagedToolCommandCatalog;
  command: ManagedToolCommand;
  runtime: ManagedToolRuntime;
  invocation: ManagedToolInvocation;
  credentialSlotIds: readonly string[];
  workspacePath?: string;
  nonceFactory?: (size: number) => Buffer;
}): OwnedWindowsBrokerMcpLaunch {
  assertExactCommand(input.catalog, input.command, input.runtime);
  assertExactInvocation(input.runtime, input.invocation);
  assertExactCredentialSlots(input.runtime.credentialSlotIds, input.credentialSlotIds);

  const workspacePath = prepareWorkspacePath(input.runtime, input.workspacePath);
  const nonce = (input.nonceFactory ?? randomBytes)(32);
  try {
    if (!Buffer.isBuffer(nonce) || nonce.byteLength !== 32 || nonce.every((byte) => byte === 0)) {
      throw new Error("The Windows Broker MCP launch nonce is invalid.");
    }
    const binding = sealWindowsBrokerMcpLaunchBinding({
      schemaVersion: 1,
      protocolVersion: 1,
      purpose: "invoke",
      invocationId: input.invocation.invocationId,
      attemptGeneration: input.invocation.provenance.attemptGeneration,
      commandRef: input.command.commandRef,
      commandCatalogId: input.catalog.snapshot.catalogId,
      commandCatalogRevision: input.catalog.snapshot.revision,
      bundleId: input.command.bundleId,
      bundleManifestHash: input.command.bundleManifestHash,
      toolId: input.runtime.toolId,
      capabilityRegistryRevision: input.runtime.capabilityRegistryRevision,
      configurationRevision: input.runtime.configurationRevision,
      runtimeRevision: input.runtime.runtimeRevision,
      policyHash: input.invocation.provenance.policyHashSha256,
      workspaceAccess: input.runtime.workspaceAccess,
      workspacePathHash: workspacePath ? sha256(workspacePath.toString("utf8")) : null,
      workspacePathByteCount: workspacePath?.byteLength ?? 0,
      inputHash: input.invocation.inputHashSha256,
      inputByteCount: input.invocation.inputByteCount,
      credentialSlotSetHash: payloadHash([...input.credentialSlotIds].sort()),
      credentialCount: input.credentialSlotIds.length,
      launchNonceHash: hashBytes(nonce),
    });
    return new OwnedWindowsBrokerMcpLaunch(binding, nonce, workspacePath);
  } catch (error) {
    nonce.fill(0);
    workspacePath?.fill(0);
    throw error;
  }
}

export function createOwnedWindowsBrokerMcpProbe(input: {
  catalog: ManagedToolCommandCatalog;
  command: ManagedToolCommand;
  runtime: ManagedToolRuntime;
  credentialSlotIds: readonly string[];
  probeId: string;
  nonceFactory?: (size: number) => Buffer;
}): OwnedWindowsBrokerMcpLaunch {
  assertExactCommand(input.catalog, input.command, input.runtime);
  assertExactCredentialSlots(input.runtime.credentialSlotIds, input.credentialSlotIds);
  const nonce = (input.nonceFactory ?? randomBytes)(32);
  try {
    if (!Buffer.isBuffer(nonce) || nonce.byteLength !== 32 || nonce.every((byte) => byte === 0)) {
      throw new Error("The Windows Broker MCP launch nonce is invalid.");
    }
    const probePayload = {
      protocolVersion: input.command.protocolVersion,
      capabilities: {},
      clientInfo: { name: "ari-agent-host", version: "0.1.0" },
    };
    const binding = sealWindowsBrokerMcpLaunchBinding({
      schemaVersion: 1,
      protocolVersion: 1,
      purpose: "probe",
      invocationId: input.probeId,
      attemptGeneration: 1,
      commandRef: input.command.commandRef,
      commandCatalogId: input.catalog.snapshot.catalogId,
      commandCatalogRevision: input.catalog.snapshot.revision,
      bundleId: input.command.bundleId,
      bundleManifestHash: input.command.bundleManifestHash,
      toolId: input.runtime.toolId,
      capabilityRegistryRevision: input.runtime.capabilityRegistryRevision,
      configurationRevision: input.runtime.configurationRevision,
      runtimeRevision: input.runtime.runtimeRevision,
      policyHash: payloadHash({ domain: "ari-managed-mcp-probe-policy-v1", toolId: input.runtime.toolId }),
      workspaceAccess: "none",
      workspacePathHash: null,
      workspacePathByteCount: 0,
      inputHash: payloadHash(probePayload),
      inputByteCount: Buffer.byteLength(JSON.stringify(probePayload), "utf8"),
      credentialSlotSetHash: payloadHash([...input.credentialSlotIds].sort()),
      credentialCount: input.credentialSlotIds.length,
      launchNonceHash: hashBytes(nonce),
    });
    return new OwnedWindowsBrokerMcpLaunch(binding, nonce);
  } catch (error) {
    nonce.fill(0);
    throw error;
  }
}

function assertExactCommand(catalog: ManagedToolCommandCatalog, command: ManagedToolCommand, runtime: ManagedToolRuntime): void {
  const registered = runtime.commandRef ? catalog.resolve(runtime.commandRef) : undefined;
  if (!registered || payloadHash(registered) !== payloadHash(command)) {
    throw new Error("The Windows Broker MCP command catalog drifted before launch.");
  }
}

function assertExactInvocation(runtime: ManagedToolRuntime, invocation: ManagedToolInvocation): void {
  if (
    invocation.state !== "running" || invocation.toolId !== runtime.toolId ||
    invocation.configurationRevision !== runtime.configurationRevision ||
    invocation.runtimeRevision !== runtime.runtimeRevision ||
    invocation.capabilityRegistryRevision !== runtime.capabilityRegistryRevision
  ) {
    throw new Error("The Windows Broker MCP invocation drifted before launch.");
  }
}

function assertExactCredentialSlots(expected: readonly string[], actual: readonly string[]): void {
  const left = [...expected].sort();
  const right = [...actual].sort();
  if (left.length !== right.length || left.some((value, index) => value !== right[index])) {
    throw new Error("The Windows Broker MCP credential slots drifted before launch.");
  }
}

function prepareWorkspacePath(runtime: ManagedToolRuntime, value?: string): Buffer | undefined {
  if (runtime.workspaceAccess === "none") {
    if (value !== undefined) throw new Error("A workspace-free MCP runtime cannot receive a workspace path.");
    return undefined;
  }
  if (!value || !path.isAbsolute(value) || value.includes("\0")) {
    throw new Error("The Windows Broker MCP workspace claim is invalid.");
  }
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_WORKSPACE_BYTES) {
    bytes.fill(0);
    throw new Error("The Windows Broker MCP workspace claim is invalid.");
  }
  return bytes;
}

function hashBytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
