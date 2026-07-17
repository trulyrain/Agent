import { z } from "zod";

import {
  AgentHostDatabase,
  type RuntimeSessionRecord,
} from "./database";
import { AgentHostError } from "./errors";
import {
  AGENT_HOST_PROTOCOL_VERSION,
  AGENT_HOST_VERSION,
  runtimeSessionCancelParamsSchema,
  runtimeSessionCancelResultSchema,
  runtimeSessionGetParamsSchema,
  runtimeSessionGetResultSchema,
  runtimeSessionOutputParamsSchema,
  runtimeSessionOutputResultSchema,
  runtimeSessionRecordSchema,
  runtimeSessionStartParamsSchema,
  runtimeSessionStartResultSchema,
  type AgentHostSafeHealth,
  type RpcRequest,
  type RuntimeSessionRecordDto,
} from "./protocol";
import { RuntimeSessionRuntime } from "./runtime/session-runtime";
import type { RuntimeProcessSupervisor } from "./runtime/supervisor";

const idSchema = z.string().trim().min(1).max(160);
const leaseAcquireSchema = z.object({ leaseName: idSchema, ttlMs: z.number().int().min(1_000).max(86_400_000) }).strict();
const leaseEpochSchema = z.object({ leaseName: idSchema, epoch: z.number().int().positive() }).strict();
const leaseRenewSchema = leaseEpochSchema.extend({ ttlMs: z.number().int().min(1_000).max(86_400_000) }).strict();
const transitionSchema = z
  .object({
    aggregateType: idSchema,
    aggregateId: idSchema,
    expectedVersion: z.number().int().nonnegative().optional(),
    nextState: idSchema,
    statePayload: z.unknown().optional(),
    eventType: idSchema,
    eventPayload: z.unknown().optional(),
  })
  .strict();
const outboxListSchema = z.object({ afterSequence: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(500).default(100) }).strict();
const outboxAckSchema = z.object({ sequence: z.number().int().positive() }).strict();
const migrationSourceSchema = z.object({ sourceText: z.string().min(2).max(50 * 1024 * 1024) }).strict();
const migrationRollbackSchema = z.object({ runId: idSchema }).strict();

export interface AgentHostServiceOptions {
  hostId: string;
  processId?: number;
  schedulerLeaseName?: string;
  schedulerLeaseTtlMs?: number;
  runtimeDirectory?: string;
  runtimeSupervisor?: RuntimeProcessSupervisor;
  now?: () => number;
}

export class AgentHostService {
  readonly hostId: string;
  readonly startedAt: string;
  readonly runtime: RuntimeSessionRuntime;
  private readonly processId: number;
  private readonly leaseName: string;
  private readonly leaseTtlMs: number;
  private readonly now: () => number;
  private heartbeat?: NodeJS.Timeout;
  private leaseEpoch?: number;
  private tickPromise?: Promise<void>;
  private stopping = false;

  constructor(
    readonly database: AgentHostDatabase,
    options: AgentHostServiceOptions,
  ) {
    this.hostId = options.hostId;
    this.processId = options.processId ?? process.pid;
    this.leaseName = options.schedulerLeaseName ?? "scheduler";
    this.leaseTtlMs = options.schedulerLeaseTtlMs ?? 15_000;
    this.now = options.now ?? Date.now;
    this.startedAt = new Date(this.now()).toISOString();
    this.runtime = new RuntimeSessionRuntime({
      database,
      hostId: this.hostId,
      schedulerLeaseName: this.leaseName,
      runtimeDirectory: options.runtimeDirectory,
      supervisor: options.runtimeSupervisor,
      now: this.now,
      leaseEpoch: () => this.leaseEpoch,
    });
  }

  start(): void {
    this.stopping = false;
    this.database.registerHost(this.hostId, this.processId, this.startedAt);
    const lease = this.database.acquireLease(
      this.leaseName,
      this.hostId,
      this.leaseTtlMs,
      this.now(),
    );
    this.leaseEpoch = lease.acquired ? lease.epoch : undefined;
    if (this.leaseEpoch !== undefined) {
      this.runtime.reconcile(this.leaseEpoch);
    }
    this.heartbeat = setInterval(
      () => this.scheduleTick(),
      Math.max(1_000, Math.floor(this.leaseTtlMs / 3)),
    );
    this.heartbeat.unref();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    await this.tickPromise;
    await this.runtime.shutdown();
    if (this.leaseEpoch !== undefined) {
      this.database.releaseLease(this.leaseName, this.hostId, this.leaseEpoch);
    }
    this.leaseEpoch = undefined;
  }

  health(): AgentHostSafeHealth {
    const lease = this.database.currentLease(this.leaseName, this.now());
    const held = lease.acquired && lease.ownerId === this.hostId;
    return {
      status: held ? "ok" : "degraded",
      hostVersion: AGENT_HOST_VERSION,
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      schemaVersion: this.database.schemaVersion,
      hostId: this.hostId,
      pid: this.processId,
      startedAt: this.startedAt,
      database: "ready",
      lease: {
        held,
        ...(held && lease.epoch ? { epoch: lease.epoch } : {}),
        ...(held && lease.expiresAt ? { expiresAt: lease.expiresAt } : {}),
      },
    };
  }

  async handle(request: RpcRequest): Promise<unknown> {
    switch (request.method) {
      case "host.status":
        return this.health();
      case "lease.acquire": {
        const input = leaseAcquireSchema.parse(request.params);
        const result = this.database.acquireLease(
          input.leaseName,
          this.hostId,
          input.ttlMs,
          this.now(),
        );
        if (
          input.leaseName === this.leaseName &&
          result.acquired &&
          result.epoch !== this.leaseEpoch
        ) {
          await this.runtime.suspend();
          this.leaseEpoch = result.epoch;
          if (this.leaseEpoch !== undefined) {
            this.runtime.reconcile(this.leaseEpoch);
          }
        }
        return publicLease(result, this.hostId);
      }
      case "lease.renew": {
        const input = leaseRenewSchema.parse(request.params);
        const result = this.database.renewLease(
          input.leaseName,
          this.hostId,
          input.epoch,
          input.ttlMs,
          this.now(),
        );
        if (
          input.leaseName === this.leaseName &&
          !result.acquired &&
          this.leaseEpoch === input.epoch
        ) {
          this.leaseEpoch = undefined;
          await this.runtime.suspend();
        }
        return publicLease(result, this.hostId);
      }
      case "lease.release": {
        const input = leaseEpochSchema.parse(request.params);
        const released = this.database.releaseLease(input.leaseName, this.hostId, input.epoch);
        if (released && input.leaseName === this.leaseName) {
          this.leaseEpoch = undefined;
          await this.runtime.suspend();
        }
        return { released };
      }
      case "state.transition": {
        const input = transitionSchema.parse(request.params);
        const idempotencyKey = requiredIdempotencyKey(request);
        return this.database.transitionState({
          ...input,
          idempotencyKey,
          commandPayload: input,
        });
      }
      case "outbox.list": {
        const input = outboxListSchema.parse(request.params);
        return this.database.listOutbox(input.afterSequence, input.limit);
      }
      case "outbox.ack": {
        const input = outboxAckSchema.parse(request.params);
        return { acknowledged: this.database.acknowledgeOutbox(input.sequence) };
      }
      case "migration.dryRun": {
        const input = migrationSourceSchema.parse(request.params);
        return this.database.migrateJson(input.sourceText, "dry-run");
      }
      case "migration.commit": {
        const idempotencyKey = requiredIdempotencyKey(request);
        const input = migrationSourceSchema.parse(request.params);
        return this.database.migrateJson(input.sourceText, "commit", idempotencyKey);
      }
      case "migration.rollback": {
        const input = migrationRollbackSchema.parse(request.params);
        return { rolledBack: this.database.rollbackMigration(input.runId) };
      }
      case "runtime.session.start": {
        const input = runtimeSessionStartParamsSchema.parse(request.params);
        const result = await this.runtime.start(
          input,
          requiredIdempotencyKey(request),
        );
        return runtimeSessionStartResultSchema.parse({
          session: publicRuntimeSession(result.session),
          replayed: result.replayed,
        });
      }
      case "runtime.session.get": {
        const input = runtimeSessionGetParamsSchema.parse(request.params);
        return runtimeSessionGetResultSchema.parse({
          session: publicRuntimeSession(this.runtime.get(input.sessionId)),
        });
      }
      case "runtime.session.output": {
        const input = runtimeSessionOutputParamsSchema.parse(request.params);
        return runtimeSessionOutputResultSchema.parse(
          await this.runtime.output(input),
        );
      }
      case "runtime.session.cancel": {
        const input = runtimeSessionCancelParamsSchema.parse(request.params);
        const result = await this.runtime.cancel(
          input.sessionId,
          input.generation,
        );
        return runtimeSessionCancelResultSchema.parse({
          session: publicRuntimeSession(result.session),
          cancellationRequested: result.cancellationRequested,
        });
      }
    }
  }

  private scheduleTick(): void {
    if (this.stopping || this.tickPromise) return;
    this.tickPromise = this.tick().then(
      () => {
        this.tickPromise = undefined;
      },
      () => {
        this.tickPromise = undefined;
      },
    );
  }

  private async tick(): Promise<void> {
    if (this.stopping) return;
    const now = this.now();
    this.database.heartbeatHost(this.hostId, new Date(now).toISOString());
    this.database.recoverExpiredJobs(now);
    if (this.leaseEpoch === undefined) {
      const acquired = this.database.acquireLease(
        this.leaseName,
        this.hostId,
        this.leaseTtlMs,
        now,
      );
      if (acquired.acquired && acquired.epoch !== undefined) {
        await this.runtime.suspend();
        if (this.stopping) {
          this.database.releaseLease(
            this.leaseName,
            this.hostId,
            acquired.epoch,
          );
          return;
        }
        this.leaseEpoch = acquired.epoch;
        if (this.leaseEpoch !== undefined) {
          this.runtime.reconcile(this.leaseEpoch);
        }
      }
      return;
    }
    const renewed = this.database.renewLease(
      this.leaseName,
      this.hostId,
      this.leaseEpoch,
      this.leaseTtlMs,
      now,
    );
    if (!renewed.acquired) {
      this.leaseEpoch = undefined;
      await this.runtime.suspend();
    }
  }
}

function publicRuntimeSession(
  session: RuntimeSessionRecord,
): RuntimeSessionRecordDto {
  const candidate: Record<string, unknown> = { ...session };
  delete candidate.ownerId;
  delete candidate.schedulerEpoch;
  return runtimeSessionRecordSchema.parse(candidate);
}

function requiredIdempotencyKey(request: RpcRequest): string {
  if (!request.idempotencyKey) {
    throw new AgentHostError(
      "idempotency_key_required",
      "This mutation requires an idempotency key.",
      400,
    );
  }
  return request.idempotencyKey;
}

function publicLease(
  lease: ReturnType<AgentHostDatabase["acquireLease"]>,
  hostId: string,
) {
  return {
    acquired: lease.acquired && lease.ownerId === hostId,
    leaseName: lease.leaseName,
    ...(lease.acquired && lease.ownerId === hostId && lease.epoch
      ? { epoch: lease.epoch, expiresAt: lease.expiresAt }
      : {}),
  };
}
