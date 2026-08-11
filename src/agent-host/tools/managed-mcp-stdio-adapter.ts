import { z } from "zod";

import { canonicalJson, payloadHash } from "../canonical";
import type { ManagedToolAdapter, ManagedToolInvocationResult } from "./managed-tool-adapter";
import type { ManagedToolCommand, ManagedToolCommandCatalog } from "./managed-tool-command-catalog";
import type { ManagedToolInvocation } from "./managed-tool-invocation-protocol";
import { encodeManagedMcpStdioMessage, ManagedMcpStdioDecoder } from "./managed-mcp-stdio-framing";
import type { ManagedToolRuntime } from "./managed-tool-runtime-protocol";
import { sanitizeDeploymentHealthResult } from "./deployment-health-attestation";

const responseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().int(), message: z.string().max(500) }).optional(),
}).strict().superRefine((value, context) => {
  if ((value.result === undefined) === (value.error === undefined)) {
    context.addIssue({ code: "custom", message: "An MCP response requires exactly one result or error." });
  }
});
const notificationSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.string().min(1).max(200),
  params: z.unknown().optional(),
}).strict();
const MAX_NOTIFICATIONS_BEFORE_RESPONSE = 100;

export interface ManagedMcpStdioSession {
  write(bytes: Uint8Array): Promise<void>;
  read(): Promise<Uint8Array | undefined>;
  close(): Promise<void>;
}

export interface ManagedMcpStdioSupervisor {
  open(input: {
    command: ManagedToolCommand;
    runtime: ManagedToolRuntime;
    purpose: "probe" | "invoke";
    invocation?: ManagedToolInvocation;
    credentials: ReadonlyMap<string, Uint8Array>;
    signal: AbortSignal;
  }): Promise<ManagedMcpStdioSession>;
}

export class ManagedMcpStdioAdapter implements ManagedToolAdapter {
  constructor(private readonly catalog: ManagedToolCommandCatalog, private readonly supervisor: ManagedMcpStdioSupervisor) {}

  async probe(input: Parameters<ManagedToolAdapter["probe"]>[0]) {
    try {
      await this.run(input.runtime, input.credentials, input.signal, undefined, undefined);
      return { ok: true as const, code: "probe_succeeded" as const };
    } catch {
      return { ok: false as const, code: "probe_failed" as const };
    }
  }

  async invoke(input: Parameters<ManagedToolAdapter["invoke"]>[0]): Promise<ManagedToolInvocationResult> {
    const result = await this.run(input.runtime, input.credentials, input.signal, input.invocation, { name: input.operation, arguments: input.arguments });
    return { mediaType: "application/json", output: Buffer.from(JSON.stringify(result ?? null), "utf8"), usage: { source: "unavailable" } };
  }

  sanitizeResult(input: Parameters<NonNullable<ManagedToolAdapter["sanitizeResult"]>>[0]) {
    return sanitizeDeploymentHealthResult({ catalog: this.catalog, ...input });
  }

  private async run(runtime: ManagedToolRuntime, credentials: ReadonlyMap<string, Uint8Array>, signal: AbortSignal, invocation?: ManagedToolInvocation, toolCall?: { name: string; arguments: Readonly<Record<string, unknown>> }) {
    if (runtime.adapterKind !== "mcp-stdio" || !runtime.commandRef) throw new Error("Managed MCP stdio adapter mismatch.");
    const command = this.catalog.resolve(runtime.commandRef);
    if (!command) throw new Error("Managed MCP stdio command is not registered on this server.");
    if (toolCall && !invocation) throw new Error("Managed MCP stdio invocation provenance is missing.");
    if (toolCall && invocation) assertInvocationBinding(runtime, invocation, toolCall);
    const session = await this.supervisor.open({ command, runtime, purpose: toolCall ? "invoke" : "probe", invocation, credentials, signal });
    const decoder = new ManagedMcpStdioDecoder();
    try {
      const initialized = await request(session, decoder, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: command.protocolVersion, capabilities: {}, clientInfo: { name: "ari-agent-host", version: "0.1.0" } } }, 1);
      const negotiated = z.object({ protocolVersion: z.literal(command.protocolVersion) }).passthrough().safeParse(initialized);
      if (!negotiated.success) throw new Error("Managed MCP stdio server negotiated an unexpected protocol version.");
      await write(session, { jsonrpc: "2.0", method: "notifications/initialized" });
      return toolCall ? await request(session, decoder, { jsonrpc: "2.0", id: 2, method: "tools/call", params: toolCall }, 2) : initialized;
    } finally {
      decoder.dispose();
      await session.close();
    }
  }
}

function assertInvocationBinding(runtime: ManagedToolRuntime, invocation: ManagedToolInvocation, toolCall: { name: string; arguments: Readonly<Record<string, unknown>> }) {
  const serialized = canonicalJson(toolCall.arguments);
  if (
    invocation.state !== "running" ||
    invocation.toolId !== runtime.toolId ||
    invocation.configurationRevision !== runtime.configurationRevision ||
    invocation.runtimeRevision !== runtime.runtimeRevision ||
    invocation.capabilityRegistryRevision !== runtime.capabilityRegistryRevision ||
    invocation.operation !== toolCall.name ||
    invocation.inputHashSha256 !== payloadHash(toolCall.arguments) ||
    invocation.inputByteCount !== Buffer.byteLength(serialized, "utf8")
  ) {
    throw new Error("Managed MCP stdio invocation provenance drifted before process open.");
  }
}

async function request(session: ManagedMcpStdioSession, decoder: ManagedMcpStdioDecoder, message: unknown, id: number) {
  await write(session, message);
  let notifications = 0;
  while (true) {
    const chunk = await session.read();
    if (!chunk) {
      decoder.finish();
      throw new Error("Managed MCP stdio stream closed before the response.");
    }
    const values = decoder.push(chunk);
    for (const value of values) {
      const response = responseSchema.safeParse(value);
      if (response.success) {
        if (response.data.id !== id || response.data.error) throw new Error("Managed MCP stdio response sequence is invalid.");
        return response.data.result;
      }
      if (!notificationSchema.safeParse(value).success || ++notifications > MAX_NOTIFICATIONS_BEFORE_RESPONSE) {
        throw new Error("Managed MCP stdio response sequence is invalid.");
      }
    }
  }
}

async function write(session: ManagedMcpStdioSession, message: unknown) {
  const frame = encodeManagedMcpStdioMessage(message);
  try { await session.write(frame); } finally { frame.fill(0); }
}
