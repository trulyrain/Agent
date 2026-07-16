import { z } from "zod";

export const AGENT_HOST_PROTOCOL_VERSION = 1 as const;
export const AGENT_HOST_SCHEMA_VERSION = 1 as const;
export const AGENT_HOST_VERSION = "0.1.0-ac02a";

export const rpcMethodSchema = z.enum([
  "host.status",
  "lease.acquire",
  "lease.renew",
  "lease.release",
  "state.transition",
  "outbox.list",
  "outbox.ack",
  "migration.dryRun",
  "migration.commit",
  "migration.rollback",
]);

export type RpcMethod = z.infer<typeof rpcMethodSchema>;

export const rpcRequestSchema = z
  .object({
    protocolVersion: z.literal(AGENT_HOST_PROTOCOL_VERSION),
    requestId: z.string().trim().min(1).max(160),
    method: rpcMethodSchema,
    idempotencyKey: z.string().trim().min(8).max(300).optional(),
    params: z.unknown().default({}),
  })
  .strict();

export type RpcRequest = z.infer<typeof rpcRequestSchema>;

export interface RpcSuccess {
  protocolVersion: typeof AGENT_HOST_PROTOCOL_VERSION;
  requestId: string;
  ok: true;
  result: unknown;
}

export interface RpcFailure {
  protocolVersion: typeof AGENT_HOST_PROTOCOL_VERSION;
  requestId: string;
  ok: false;
  error: { code: string; message: string };
}

export type RpcResponse = RpcSuccess | RpcFailure;

export interface AgentHostSafeHealth {
  status: "ok" | "degraded";
  hostVersion: string;
  protocolVersion: number;
  schemaVersion: number;
  hostId: string;
  pid: number;
  startedAt: string;
  database: "ready" | "degraded";
  lease: { held: boolean; epoch?: number; expiresAt?: string };
}
