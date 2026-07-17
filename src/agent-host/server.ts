import { timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";

import { ZodError } from "zod";

import { AgentHostDatabase } from "./database";
import { AgentHostError } from "./errors";
import {
  AGENT_HOST_PROTOCOL_VERSION,
  rpcRequestSchema,
  type RpcFailure,
  type RpcSuccess,
} from "./protocol";
import { AgentHostService } from "./service";
import type { RuntimeProcessSupervisor } from "./runtime/supervisor";

const MAX_RPC_BODY_BYTES = 52 * 1024 * 1024;

export interface AgentHostServerOptions {
  database: AgentHostDatabase;
  token: string;
  hostId: string;
  port?: number;
  leaseTtlMs?: number;
  runtimeDirectory?: string;
  runtimeSupervisor?: RuntimeProcessSupervisor;
}

export class AgentHostServer {
  readonly service: AgentHostService;
  private readonly server: http.Server;
  private readonly token: string;
  private requestedPort: number;
  private listeningPort?: number;

  constructor(options: AgentHostServerOptions) {
    if (Buffer.byteLength(options.token, "utf8") < 32) {
      throw new AgentHostError(
        "invalid_configuration",
        "Agent Host RPC token must contain at least 32 bytes.",
        500,
      );
    }
    this.token = options.token;
    this.requestedPort = options.port ?? 3210;
    this.service = new AgentHostService(options.database, {
      hostId: options.hostId,
      schedulerLeaseTtlMs: options.leaseTtlMs,
      runtimeDirectory: options.runtimeDirectory,
      runtimeSupervisor: options.runtimeSupervisor,
    });
    this.server = http.createServer((request, response) => {
      void this.route(request, response);
    });
  }

  get url(): string {
    if (this.listeningPort === undefined) throw new Error("Agent Host is not listening.");
    return `http://127.0.0.1:${this.listeningPort}`;
  }

  async start(): Promise<void> {
    this.service.start();
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          this.server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          this.server.off("error", onError);
          resolve();
        };
        this.server.once("error", onError);
        this.server.once("listening", onListening);
        this.server.listen(this.requestedPort, "127.0.0.1");
      });
      const address = this.server.address();
      if (!address || typeof address === "string") throw new Error("Agent Host did not receive a TCP address.");
      this.listeningPort = address.port;
    } catch (error) {
      await this.service.stop();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.service.stop();
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
      this.server.closeIdleConnections();
    });
    this.listeningPort = undefined;
  }

  private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    applySecurityHeaders(response);
    if (request.method === "GET" && request.url === "/health") {
      return json(response, 200, this.service.health());
    }
    if (request.method !== "POST" || request.url !== "/rpc") {
      return json(response, 404, { error: "Not found." });
    }
    if (!authorized(request.headers.authorization, this.token)) {
      return json(response, 401, { error: "Unauthorized." });
    }

    let requestId = "invalid-request";
    try {
      const body = await readJsonBody(request);
      const rpcRequest = rpcRequestSchema.parse(body);
      requestId = rpcRequest.requestId;
      const result = await this.service.handle(rpcRequest);
      const payload: RpcSuccess = {
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId,
        ok: true,
        result,
      };
      return json(response, 200, payload);
    } catch (error) {
      const normalized = normalizeError(error);
      const payload: RpcFailure = {
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId,
        ok: false,
        error: { code: normalized.code, message: normalized.message },
      };
      return json(response, normalized.status, payload);
    }
  }
}

function authorized(value: string | undefined, expectedToken: string): boolean {
  if (!value?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(value.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_RPC_BODY_BYTES) {
      throw new AgentHostError("payload_too_large", "RPC payload exceeds the size limit.", 413);
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw new AgentHostError("invalid_json", "RPC payload is not valid JSON.", 400, { cause: error });
  }
}

function normalizeError(error: unknown): { code: string; message: string; status: number } {
  if (error instanceof AgentHostError) {
    return { code: error.code, message: error.message, status: error.status };
  }
  if (error instanceof ZodError) {
    return {
      code: "invalid_request",
      message: error.issues[0]?.message ?? "RPC request validation failed.",
      status: 400,
    };
  }
  return { code: "internal_error", message: "Agent Host could not complete the request.", status: 500 };
}

function applySecurityHeaders(response: ServerResponse): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Security-Policy", "default-src 'none'");
  response.setHeader("X-Content-Type-Options", "nosniff");
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
