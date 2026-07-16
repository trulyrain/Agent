import { randomUUID } from "node:crypto";

import type { AgentHostSafeHealth, RpcMethod, RpcResponse } from "@/agent-host/protocol";
import { AGENT_HOST_PROTOCOL_VERSION } from "@/agent-host/protocol";

const DEFAULT_TIMEOUT_MS = 5_000;

export class AgentHostClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AgentHostClientError";
  }
}

export interface AgentHostClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class AgentHostClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AgentHostClientOptions) {
    this.baseUrl = validateLoopbackUrl(options.baseUrl);
    if (Buffer.byteLength(options.token, "utf8") < 32) {
      throw new AgentHostClientError(
        "invalid_configuration",
        "Agent Host token must contain at least 32 bytes.",
      );
    }
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async health(): Promise<AgentHostSafeHealth> {
    const response = await this.request("/health", { method: "GET" });
    return (await response.json()) as AgentHostSafeHealth;
  }

  async rpc<T>(
    method: RpcMethod,
    params: unknown = {},
    idempotencyKey?: string,
  ): Promise<T> {
    const requestId = randomUUID();
    const response = await this.request("/rpc", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId,
        method,
        params,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      }),
    });
    const payload = (await response.json()) as RpcResponse;
    if (!payload.ok) {
      throw new AgentHostClientError(payload.error.code, payload.error.message, response.status);
    }
    if (payload.requestId !== requestId) {
      throw new AgentHostClientError("protocol_error", "Agent Host response request ID did not match.");
    }
    return payload.result as T;
  }

  private async request(pathname: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        ...init,
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new AgentHostClientError(
        "unavailable",
        "Agent Host is unavailable on the configured loopback endpoint.",
        503,
        { cause: error },
      );
    }
    if (!response.ok && pathname === "/health") {
      throw new AgentHostClientError(
        "unavailable",
        `Agent Host health returned HTTP ${response.status}.`,
        response.status,
      );
    }
    return response;
  }
}

export function createAgentHostClient(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AgentHostClient | undefined {
  const token = env.ARI_AGENT_HOST_TOKEN?.trim();
  const baseUrl = env.ARI_AGENT_HOST_URL?.trim();
  if (!token || !baseUrl) return undefined;
  return new AgentHostClient({
    baseUrl,
    token,
    timeoutMs: positiveInteger(env.ARI_AGENT_HOST_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
  });
}

export async function safeAgentHostStatus(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<
  | { configured: false; status: "disabled" }
  | { configured: true; status: "ready" | "degraded" | "unavailable"; health?: AgentHostSafeHealth; reason?: string }
> {
  let client: AgentHostClient | undefined;
  try {
    client = createAgentHostClient(env);
    if (!client) return { configured: false, status: "disabled" };
    const health = await client.rpc<AgentHostSafeHealth>("host.status");
    return {
      configured: true,
      status: health.status === "ok" ? "ready" : "degraded",
      health,
    };
  } catch (error) {
    return {
      configured: true,
      status: "unavailable",
      reason:
        error instanceof AgentHostClientError
          ? error.message
          : "Agent Host status could not be checked.",
    };
  }
}

function validateLoopbackUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new AgentHostClientError("invalid_configuration", "Agent Host URL is invalid.", undefined, { cause: error });
  }
  const hostname = url.hostname.toLowerCase();
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]", "::1"].includes(hostname) ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    throw new AgentHostClientError(
      "invalid_configuration",
      "Agent Host URL must be an uncredentialed loopback HTTP origin.",
    );
  }
  return url.origin;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
