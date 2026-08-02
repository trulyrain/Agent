import { createHash } from "node:crypto";

import { canonicalJson } from "../canonical";
import type { AgentCapabilityRegistry } from "../custom-agent/capability-registry-protocol";
import type { AgentHostDatabase } from "../database";
import { AgentHostConflictError, AgentHostIntegrityError } from "../errors";
import type { ManagedToolRuntimeRegistry } from "./managed-tool-runtime-protocol";
import {
  managedToolInvocationSchema,
  type ManagedToolInvocation,
  type ManagedToolInvocationApproveParams,
  type ManagedToolInvocationCancelParams,
  type ManagedToolInvocationPrepareParams,
} from "./managed-tool-invocation-protocol";

const TYPE = "managed-tool-invocation";

export class ManagedToolInvocationJournal {
  constructor(private readonly database: AgentHostDatabase) {}

  get(invocationId: string): ManagedToolInvocation | undefined {
    const aggregate = this.database.aggregateState(TYPE, invocationId);
    if (!aggregate) return undefined;
    const parsed = managedToolInvocationSchema.safeParse(aggregate.payload);
    if (!parsed.success || parsed.data.version !== aggregate.version || parsed.data.state !== aggregate.state) {
      throw new AgentHostIntegrityError("The managed tool invocation aggregate is invalid.");
    }
    return parsed.data;
  }

  list(runId?: string) {
    return this.database.listAggregateStates(TYPE).map((item) => {
      const parsed = managedToolInvocationSchema.safeParse(item.payload);
      if (!parsed.success || parsed.data.version !== item.version || parsed.data.state !== item.state) throw new AgentHostIntegrityError("A managed tool invocation aggregate is invalid.");
      return parsed.data;
    }).filter((item) => !runId || item.provenance.runId === runId);
  }

  prepare(input: ManagedToolInvocationPrepareParams, runtimes: ManagedToolRuntimeRegistry | undefined, capabilities: AgentCapabilityRegistry | undefined) {
    const existing = this.get(input.invocationId);
    if (existing) return this.replay(input.idempotencyKey, existing, "prepare");
    if (!runtimes || runtimes.revision !== input.expectedRuntimeRegistryRevision) throw new AgentHostConflictError("The managed tool runtime registry changed before invocation preparation.");
    const runtime = runtimes.runtimes.find((item) => item.toolId === input.toolId);
    if (!runtime || runtime.configurationRevision !== input.configurationRevision || runtime.runtimeRevision !== input.runtimeRevision || runtime.state !== "ready" || !runtime.dispatchReady) throw new AgentHostConflictError("The managed tool runtime is not dispatch-ready at the requested revision.");
    const tool = capabilities?.tools.find((item) => item.toolId === input.toolId && item.enabled);
    if (!tool || capabilities?.revision !== runtime.capabilityRegistryRevision || tool.risk === "R3") throw new AgentHostConflictError("The managed tool capability is unavailable or changed.");
    const approvalRequired = runtime.approvalPolicy === "always" || tool.risk === "R2";
    const approvalPayloadHashSha256 = approvalRequired ? approvalHash(input, tool.risk) : undefined;
    const invocation = managedToolInvocationSchema.parse({
      schemaVersion: 1,
      invocationId: input.invocationId,
      version: 1,
      toolId: input.toolId,
      configurationRevision: runtime.configurationRevision,
      runtimeRevision: runtime.runtimeRevision,
      capabilityRegistryRevision: runtime.capabilityRegistryRevision,
      provenance: input.provenance,
      operation: input.operation,
      inputHashSha256: input.inputHashSha256,
      inputByteCount: input.inputByteCount,
      risk: tool.risk,
      approvalRequired,
      approvalPayloadHashSha256,
      state: approvalRequired ? "awaiting-approval" : "ready",
      createdAt: input.timestamp,
      updatedAt: input.timestamp,
    });
    return this.commit(input.idempotencyKey, input.invocationId, 0, invocation, "prepared", { approvalRequired });
  }

  approve(input: ManagedToolInvocationApproveParams) {
    const current = this.require(input.invocationId, input.expectedVersion);
    if (current.state !== "awaiting-approval" || current.approvalPayloadHashSha256 !== input.approvalPayloadHashSha256) throw new AgentHostConflictError("The managed tool approval is stale or does not match its exact payload.");
    const next = managedToolInvocationSchema.parse({ ...current, version: current.version + 1, state: "ready", approvalId: input.approvalId, updatedAt: input.timestamp });
    return this.commit(input.idempotencyKey, input.invocationId, current.version, next, "approved", { approvalId: input.approvalId });
  }

  start(invocationId: string, expectedVersion: number, idempotencyKey: string, timestamp: string) {
    const current = this.require(invocationId, expectedVersion);
    if (current.state !== "ready") throw new AgentHostConflictError("The managed tool invocation is not ready.");
    const next = managedToolInvocationSchema.parse({ ...current, version: current.version + 1, state: "running", updatedAt: timestamp });
    return this.commit(idempotencyKey, invocationId, current.version, next, "started", {});
  }

  complete(input: { invocationId: string; expectedVersion: number; idempotencyKey: string; timestamp: string; resultHashSha256: string; resultByteCount: number; resultMediaType: "application/json" | "text/plain"; resultBlobRef?: string; usageSource: "provider_reported" | "estimated" | "unavailable"; requestCount?: number; toolCallCount?: number }) {
    const current = this.require(input.invocationId, input.expectedVersion);
    if (current.state !== "running") throw new AgentHostConflictError("The managed tool invocation is not running.");
    const next = managedToolInvocationSchema.parse({ ...current, version: current.version + 1, state: "completed", resultHashSha256: input.resultHashSha256, resultByteCount: input.resultByteCount, resultMediaType: input.resultMediaType, resultBlobRef: input.resultBlobRef, usageSource: input.usageSource, requestCount: input.requestCount, toolCallCount: input.toolCallCount, updatedAt: input.timestamp });
    return this.commit(input.idempotencyKey, input.invocationId, current.version, next, "completed", { resultHashSha256: input.resultHashSha256 });
  }

  fail(input: { invocationId: string; expectedVersion: number; idempotencyKey: string; timestamp: string; state?: "failed" | "cancelled" | "interrupted"; failureCode: ManagedToolInvocation["failureCode"] }) {
    const current = this.require(input.invocationId, input.expectedVersion);
    if (["completed", "failed", "cancelled", "interrupted"].includes(current.state)) return this.replay(input.idempotencyKey, current, "terminal");
    const state = input.state ?? "failed";
    const next = managedToolInvocationSchema.parse({ ...current, version: current.version + 1, state, failureCode: input.failureCode, updatedAt: input.timestamp });
    return this.commit(input.idempotencyKey, input.invocationId, current.version, next, state, { failureCode: input.failureCode });
  }

  cancel(input: ManagedToolInvocationCancelParams) {
    return this.fail({ ...input, state: "cancelled", failureCode: "cancelled" });
  }

  recover(timestamp: string) {
    const recovered: ManagedToolInvocation[] = [];
    for (const current of this.list().filter((item) => item.state === "running")) {
      recovered.push(this.fail({ invocationId: current.invocationId, expectedVersion: current.version, idempotencyKey: `tool-invocation-recover:${current.invocationId}:${current.version}`, timestamp, state: "interrupted", failureCode: "host_restarted" }).invocation);
    }
    return recovered;
  }

  private require(id: string, version: number) {
    const current = this.get(id);
    if (!current || current.version !== version) throw new AgentHostConflictError("The managed tool invocation version changed.");
    return current;
  }

  private replay(idempotencyKey: string, invocation: ManagedToolInvocation, action: string) {
    const snapshot = jsonSnapshot(invocation);
    const result = this.database.transitionState({ aggregateType: TYPE, aggregateId: invocation.invocationId, expectedVersion: invocation.version - 1, nextState: invocation.state, statePayload: snapshot, eventType: `tool.invocation.${action}`, eventPayload: {}, idempotencyKey, commandPayload: { action, invocation: snapshot } });
    return { invocation: this.get(invocation.invocationId)!, replayed: result.replayed };
  }

  private commit(idempotencyKey: string, invocationId: string, expectedVersion: number, invocation: ManagedToolInvocation, action: string, eventPayload: Record<string, unknown>) {
    const snapshot = jsonSnapshot(invocation);
    const result = this.database.transitionState({ aggregateType: TYPE, aggregateId: invocationId, expectedVersion, nextState: invocation.state, statePayload: snapshot, eventType: `tool.invocation.${action}`, eventPayload, idempotencyKey, commandPayload: { action, invocation: snapshot } });
    return { invocation: this.get(invocationId)!, replayed: result.replayed };
  }
}

function approvalHash(input: ManagedToolInvocationPrepareParams, risk: "R0" | "R1" | "R2") {
  return createHash("sha256").update(canonicalJson({ domain: "ari-managed-tool-approval-v1", invocationId: input.invocationId, toolId: input.toolId, operation: input.operation, inputHashSha256: input.inputHashSha256, provenance: input.provenance, risk })).digest("hex");
}

export function managedToolInputHash(argumentsValue: Readonly<Record<string, unknown>>) {
  return createHash("sha256").update(canonicalJson(argumentsValue)).digest("hex");
}

function jsonSnapshot<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
