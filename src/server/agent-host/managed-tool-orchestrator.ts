import { createHash } from "node:crypto";

import { canonicalJson } from "@/agent-host/canonical";
import type {
  ManagedToolInvocation,
  ManagedToolInvocationPrepareParams,
} from "@/agent-host/protocol";

import type { AgentHostClient } from "./client";

export type ManagedToolDispatchRequest = {
  invocationId: string;
  idempotencyKey: string;
  toolId: string;
  operation: string;
  arguments: Readonly<Record<string, unknown>>;
  provenance: ManagedToolInvocationPrepareParams["provenance"];
  timestamp: string;
};

/**
 * Server-owned bridge from a durable Agent attempt to the Host-owned Tool
 * invocation journal. It never accepts runtime revisions from the browser and
 * never places raw arguments in durable orchestration metadata.
 */
export class ManagedToolOrchestrator {
  constructor(
    private readonly host: Pick<
      AgentHostClient,
      | "getManagedToolRuntimes"
      | "prepareManagedToolInvocation"
      | "approveManagedToolInvocation"
      | "executeManagedToolInvocation"
      | "getManagedToolInvocationResult"
    >,
  ) {}

  async dispatch(input: ManagedToolDispatchRequest) {
    const registry = (await this.host.getManagedToolRuntimes()).registry;
    const runtime = registry?.runtimes.find(
      (candidate) => candidate.toolId === input.toolId,
    );
    if (!registry || !runtime || !runtime.dispatchReady || runtime.state !== "ready") {
      throw new Error("The requested managed Tool is not dispatch-ready.");
    }
    const serialized = canonicalJson(input.arguments);
    const prepared = await this.host.prepareManagedToolInvocation({
      idempotencyKey: `${input.idempotencyKey}:prepare`,
      invocationId: input.invocationId,
      expectedRuntimeRegistryRevision: registry.revision,
      toolId: runtime.toolId,
      configurationRevision: runtime.configurationRevision,
      runtimeRevision: runtime.runtimeRevision,
      provenance: input.provenance,
      operation: input.operation,
      inputHashSha256: createHash("sha256").update(serialized).digest("hex"),
      inputByteCount: Buffer.byteLength(serialized, "utf8"),
      timestamp: input.timestamp,
    });
    if (prepared.invocation.state === "awaiting-approval") {
      return prepared.invocation;
    }
    return (
      await this.host.executeManagedToolInvocation({
        idempotencyKey: `${input.idempotencyKey}:execute`,
        invocationId: input.invocationId,
        expectedVersion: prepared.invocation.version,
        arguments: input.arguments,
        timestamp: input.timestamp,
      })
    ).invocation;
  }

  async approveAndExecute(input: {
    invocation: ManagedToolInvocation;
    approvalId: string;
    approvalPayloadHashSha256: string;
    arguments: Readonly<Record<string, unknown>>;
    idempotencyKey: string;
    timestamp: string;
  }) {
    if (
      input.invocation.state !== "awaiting-approval" ||
      input.invocation.approvalPayloadHashSha256 !==
        input.approvalPayloadHashSha256
    ) {
      throw new Error("The managed Tool approval does not match the exact pending invocation.");
    }
    const approved = await this.host.approveManagedToolInvocation({
      idempotencyKey: `${input.idempotencyKey}:approve`,
      invocationId: input.invocation.invocationId,
      expectedVersion: input.invocation.version,
      approvalId: input.approvalId,
      approvalPayloadHashSha256: input.approvalPayloadHashSha256,
      timestamp: input.timestamp,
    });
    return (
      await this.host.executeManagedToolInvocation({
        idempotencyKey: `${input.idempotencyKey}:execute`,
        invocationId: input.invocation.invocationId,
        expectedVersion: approved.invocation.version,
        arguments: input.arguments,
        timestamp: input.timestamp,
      })
    ).invocation;
  }

  async dispatchWithResult(input: ManagedToolDispatchRequest) {
    const invocation = await this.dispatch(input);
    return { invocation, result: await this.result(invocation) };
  }

  async result(invocation: ManagedToolInvocation) {
    if (invocation.state !== "completed" || !invocation.resultHashSha256) {
      throw new Error("The managed Tool invocation has no completed result artifact.");
    }
    const result = await this.host.getManagedToolInvocationResult(invocation.invocationId, invocation.resultHashSha256);
    const bytes = Buffer.from(result.contentBase64, "base64");
    try {
      if (bytes.byteLength !== result.byteCount || createHash("sha256").update(bytes).digest("hex") !== result.sha256) {
        throw new Error("The managed Tool result artifact failed server-side verification.");
      }
      return { mediaType: result.mediaType, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), sha256: result.sha256, byteCount: result.byteCount };
    } finally { bytes.fill(0); }
  }
}
