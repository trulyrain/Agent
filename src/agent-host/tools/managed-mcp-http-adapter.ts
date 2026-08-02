import { z } from "zod";

import type { ManagedToolAdapter, ManagedToolAdapterRegistry, ManagedToolInvocationResult } from "./managed-tool-adapter";
import type { ManagedToolRuntime } from "./managed-tool-runtime-protocol";

const responseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string().max(500) }).optional(),
}).passthrough();
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export class ManagedMcpHttpAdapter implements ManagedToolAdapter {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async probe(input: Parameters<ManagedToolAdapter["probe"]>[0]) {
    try {
      await this.call(input.runtime, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "ari-agent-host", version: "0.1.0" },
      }, input.credentials, input.signal);
      return { ok: true as const, code: "probe_succeeded" as const };
    } catch (error) {
      if (error instanceof AuthenticationRequiredError) return { ok: false as const, code: "authentication_required" as const };
      return { ok: false as const, code: "probe_failed" as const };
    }
  }

  async invoke(input: Parameters<ManagedToolAdapter["invoke"]>[0]): Promise<ManagedToolInvocationResult> {
    const result = await this.call(input.runtime, "tools/call", {
      name: input.operation,
      arguments: input.arguments,
    }, input.credentials, input.signal);
    return {
      mediaType: "application/json",
      output: Buffer.from(JSON.stringify(result), "utf8"),
      usage: { source: "unavailable" },
    };
  }

  private async call(
    runtime: ManagedToolRuntime,
    method: string,
    params: unknown,
    credentials: ReadonlyMap<string, Uint8Array>,
    signal: AbortSignal,
  ) {
    if (runtime.adapterKind !== "mcp-http" || !runtime.endpointOrigin) throw new Error("Managed HTTP adapter mismatch.");
    const response = await this.fetchImpl(runtime.endpointOrigin, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...credentialHeaders(credentials) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (response.status === 401 || response.status === 403) throw new AuthenticationRequiredError();
    if (!response.ok) throw new Error("Managed MCP request failed.");
    if (response.url && new URL(response.url).origin !== runtime.endpointOrigin) throw new Error("Managed MCP origin drifted.");
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) throw new Error("Managed MCP response is oversized.");
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) throw new Error("Managed MCP response is oversized.");
    const parsed = responseSchema.parse(JSON.parse(text) as unknown);
    if (parsed.error) throw new Error("Managed MCP returned a bounded protocol error.");
    return parsed.result;
  }
}

export class DefaultManagedToolAdapterRegistry implements ManagedToolAdapterRegistry {
  private readonly http: ManagedMcpHttpAdapter;
  constructor(fetchImpl?: typeof fetch, private readonly stdio?: ManagedToolAdapter) { this.http = new ManagedMcpHttpAdapter(fetchImpl); }
  resolve(runtime: ManagedToolRuntime) { return runtime.adapterKind === "mcp-http" ? this.http : runtime.adapterKind === "mcp-stdio" ? this.stdio : undefined; }
}

function credentialHeaders(credentials: ReadonlyMap<string, Uint8Array>): Record<string, string> {
  const bearer = credentials.get("credential-slot:bearer");
  const apiKey = credentials.get("credential-slot:api-key");
  return {
    ...(bearer ? { authorization: `Bearer ${Buffer.from(bearer).toString("utf8")}` } : {}),
    ...(apiKey ? { "x-api-key": Buffer.from(apiKey).toString("utf8") } : {}),
  };
}

class AuthenticationRequiredError extends Error {}
