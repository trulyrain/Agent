import type { ManagedToolCredentialJournal } from "./managed-tool-credential-journal";
import { canonicalJson } from "../canonical";
import { createHash } from "node:crypto";
import { redactText } from "../../server/security";
import type { AgentCapabilityRegistryJournal } from "../custom-agent/capability-registry-journal";
import type { ManagedToolInvocationJournal } from "./managed-tool-invocation-journal";
import { managedToolInputHash } from "./managed-tool-invocation-journal";
import type { ManagedToolInvocationApproveParams, ManagedToolInvocationCancelParams, ManagedToolInvocationExecuteParams, ManagedToolInvocationPrepareParams } from "./managed-tool-invocation-protocol";
import { managedToolCredentialReference } from "./tool-credential-reference";
import type { ManagedToolAdapterRegistry, ManagedToolCredentialResolver, ManagedToolProbeResult } from "./managed-tool-adapter";
import type { ManagedToolRuntimeJournal } from "./managed-tool-runtime-journal";
import type { ManagedToolArtifactStore } from "./managed-tool-artifact-store";
import { managedToolRuntimeProbeParamsSchema, type ManagedToolRuntimeProbeParams } from "./managed-tool-runtime-protocol";
import { requiresDeploymentHealthSanitization } from "./deployment-health-attestation";

const PROBE_TIMEOUT_MS = 10_000;
const INVOCATION_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export class ManagedToolEngine {
  constructor(private readonly options: {
    runtimes: ManagedToolRuntimeJournal;
    credentials: ManagedToolCredentialJournal;
    credentialResolver?: ManagedToolCredentialResolver;
    adapters?: ManagedToolAdapterRegistry;
    probeTimeoutMs?: number;
    invocations?: ManagedToolInvocationJournal;
    capabilities?: AgentCapabilityRegistryJournal;
    invocationTimeoutMs?: number;
    artifacts?: ManagedToolArtifactStore;
  }) {}
  private readonly active = new Map<string, AbortController>();

  async probe(params: ManagedToolRuntimeProbeParams) {
    const input = managedToolRuntimeProbeParamsSchema.parse(params);
    const registry = this.options.runtimes.get();
    const runtime = registry?.runtimes.find((item) => item.toolId === input.toolId);
    let result: ManagedToolProbeResult = { ok: false, code: "adapter_unavailable" };
    const secrets: Buffer[] = [];
    try {
      if (
        registry?.revision !== input.expectedRegistryRevision ||
        !runtime || runtime.runtimeRevision !== input.expectedRuntimeRevision || !runtime.enabled
      ) {
        return this.options.runtimes.recordProbe(input, { ok: false, stateCode: "policy_blocked" });
      }
      const credentialMap = new Map<string, Uint8Array>();
      if (runtime.credentialSlotIds.length > 0) {
        const metadata = this.options.credentials.get();
        if (!this.options.credentialResolver || runtime.credentialSlotIds.some((slotId) =>
          !metadata?.slots.some((slot) => slot.toolId === runtime.toolId && slot.slotId === slotId && slot.configurationRevision === runtime.configurationRevision && slot.configured),
        )) {
          result = { ok: false, code: "authentication_required" };
          return this.options.runtimes.recordProbe(input, { ok: result.ok, stateCode: result.code });
        }
        for (const slotId of runtime.credentialSlotIds) {
          const clear = await this.options.credentialResolver.get(managedToolCredentialReference(runtime.toolId, slotId));
          if (!clear) {
            result = { ok: false, code: "authentication_required" };
            return this.options.runtimes.recordProbe(input, { ok: result.ok, stateCode: result.code });
          }
          const bytes = Buffer.from(clear, "utf8");
          secrets.push(bytes);
          credentialMap.set(slotId, bytes);
        }
      }
      const adapter = this.options.adapters?.resolve(runtime);
      if (!adapter) return this.options.runtimes.recordProbe(input, { ok: false, stateCode: "adapter_unavailable" });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(PROBE_TIMEOUT_MS, this.options.probeTimeoutMs ?? PROBE_TIMEOUT_MS));
      try {
        result = await adapter.probe({ runtime, credentials: credentialMap, signal: controller.signal });
      } catch {
        result = { ok: false, code: "probe_failed" };
      } finally {
        clearTimeout(timer);
      }
      return this.options.runtimes.recordProbe(input, { ok: result.ok, stateCode: result.code });
    } finally {
      for (const secret of secrets) secret.fill(0);
    }
  }

  activate(params: ManagedToolRuntimeProbeParams) {
    const input = managedToolRuntimeProbeParamsSchema.parse(params);
    const runtime = this.options.runtimes.get()?.runtimes.find((item) => item.toolId === input.toolId);
    if (!runtime || !this.options.adapters?.resolve(runtime)) throw new Error("The managed Tool adapter is unavailable.");
    return this.options.runtimes.activate(input);
  }

  prepare(input: ManagedToolInvocationPrepareParams) {
    if (!this.options.invocations || !this.options.capabilities) throw new Error("Managed Tool invocation is unavailable.");
    const runtime = this.options.runtimes.get()?.runtimes.find((item) => item.toolId === input.toolId);
    if (!runtime?.operationAllowlist?.includes(input.operation)) {
      throw new Error("The requested Tool operation is not allowed by the managed runtime profile.");
    }
    return this.options.invocations.prepare(input, this.options.runtimes.get(), this.options.capabilities.get());
  }

  approve(input: ManagedToolInvocationApproveParams) {
    if (!this.options.invocations) throw new Error("Managed Tool invocation is unavailable.");
    return this.options.invocations.approve(input);
  }

  async execute(input: ManagedToolInvocationExecuteParams) {
    const journal = this.options.invocations;
    if (!journal) throw new Error("Managed Tool invocation is unavailable.");
    assertToolArguments(input.arguments);
    const serialized = canonicalJson(input.arguments);
    const byteCount = Buffer.byteLength(serialized, "utf8");
    const current = journal.get(input.invocationId);
    if (!current || current.version !== input.expectedVersion || current.inputHashSha256 !== managedToolInputHash(input.arguments) || current.inputByteCount !== byteCount) throw new Error("Managed Tool input does not match the prepared hash and byte count.");
    const runtime = this.options.runtimes.get()?.runtimes.find((item) => item.toolId === current.toolId);
    if (!runtime || runtime.configurationRevision !== current.configurationRevision || runtime.runtimeRevision !== current.runtimeRevision || !runtime.dispatchReady || runtime.state !== "ready") throw new Error("Managed Tool runtime drifted before execution.");
    const adapter = this.options.adapters?.resolve(runtime);
    if (!adapter) throw new Error("Managed Tool adapter is unavailable.");
    const { map: credentials, buffers } = await this.resolveCredentials(runtime);
    const started = journal.start(input.invocationId, input.expectedVersion, input.idempotencyKey, input.timestamp).invocation;
    const controller = new AbortController();
    this.active.set(input.invocationId, controller);
    const timer = setTimeout(() => controller.abort(), Math.min(INVOCATION_TIMEOUT_MS, this.options.invocationTimeoutMs ?? INVOCATION_TIMEOUT_MS));
    try {
      const rawResult = await adapter.invoke({ runtime, invocation: started, operation: current.operation, arguments: input.arguments, credentials, signal: controller.signal });
      const healthResult = requiresDeploymentHealthSanitization(runtime.toolId, current.operation);
      if (healthResult && !adapter.sanitizeResult) throw new InvalidToolOutputError();
      let result;
      try {
        result = adapter.sanitizeResult
          ? await adapter.sanitizeResult({
              runtime,
              invocation: started,
              operation: current.operation,
              arguments: input.arguments,
              result: rawResult,
            })
          : rawResult;
      } finally {
        if (healthResult) rawResult.output.fill(0);
      }
      if (result.output.byteLength > MAX_OUTPUT_BYTES) throw new InvalidToolOutputError();
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(result.output);
      const safe = redactText(decoded, buffers.map((item) => item.toString("utf8")));
      if (result.mediaType === "application/json") JSON.parse(safe);
      const bytes = Buffer.from(safe, "utf8");
      const beforeSettlement = journal.get(input.invocationId);
      if (
        !beforeSettlement ||
        beforeSettlement.version !== started.version ||
        beforeSettlement.state !== "running"
      ) {
        if (beforeSettlement && ["cancelled", "interrupted"].includes(beforeSettlement.state)) {
          return { invocation: beforeSettlement, replayed: true };
        }
        throw new Error("Managed Tool invocation changed before settlement.");
      }
      const stored = this.options.artifacts ? await this.options.artifacts.put(bytes) : undefined;
      return journal.complete({ invocationId: input.invocationId, expectedVersion: started.version, idempotencyKey: `${input.idempotencyKey}:complete`, timestamp: new Date().toISOString(), resultHashSha256: createHash("sha256").update(bytes).digest("hex"), resultByteCount: bytes.byteLength, resultMediaType: result.mediaType, resultBlobRef: stored?.blobRef, usageSource: result.usage?.source ?? "unavailable", requestCount: result.usage?.requests, toolCallCount: result.usage?.toolCalls });
    } catch (error) {
      const beforeFailure = journal.get(input.invocationId);
      if (beforeFailure && ["cancelled", "interrupted"].includes(beforeFailure.state)) {
        return { invocation: beforeFailure, replayed: true };
      }
      const failureCode = controller.signal.aborted ? "timeout" : error instanceof InvalidToolOutputError ? "invalid_output" : "execution_failed";
      return journal.fail({ invocationId: input.invocationId, expectedVersion: started.version, idempotencyKey: `${input.idempotencyKey}:fail`, timestamp: new Date().toISOString(), failureCode });
    } finally {
      clearTimeout(timer);
      this.active.delete(input.invocationId);
      for (const buffer of buffers) buffer.fill(0);
    }
  }

  cancel(input: ManagedToolInvocationCancelParams) {
    if (!this.options.invocations) throw new Error("Managed Tool invocation is unavailable.");
    this.active.get(input.invocationId)?.abort();
    return this.options.invocations.cancel(input);
  }

  recover(timestamp: string) { return this.options.invocations?.recover(timestamp) ?? []; }

  async result(invocationId: string, expectedHash: string) {
    const invocation = this.options.invocations?.get(invocationId);
    if (!invocation || invocation.state !== "completed" || invocation.resultHashSha256 !== expectedHash || !invocation.resultBlobRef || invocation.resultByteCount === undefined || !invocation.resultMediaType || !this.options.artifacts) {
      throw new Error("Managed Tool result artifact is unavailable.");
    }
    const bytes = await this.options.artifacts.get(invocation.resultBlobRef, expectedHash, invocation.resultByteCount);
    try {
      return { invocationId, mediaType: invocation.resultMediaType, sha256: expectedHash, byteCount: bytes.byteLength, contentBase64: bytes.toString("base64") };
    } finally { bytes.fill(0); }
  }

  private async resolveCredentials(runtime: import("./managed-tool-runtime-protocol").ManagedToolRuntime) {
    const map = new Map<string, Uint8Array>();
    const buffers: Buffer[] = [];
    const metadata = this.options.credentials.get();
    for (const slotId of runtime.credentialSlotIds) {
      if (!metadata?.slots.some((slot) => slot.toolId === runtime.toolId && slot.slotId === slotId && slot.configurationRevision === runtime.configurationRevision && slot.configured) || !this.options.credentialResolver) throw new Error("Managed Tool authentication is unavailable.");
      const clear = await this.options.credentialResolver.get(managedToolCredentialReference(runtime.toolId, slotId));
      if (!clear) throw new Error("Managed Tool authentication is unavailable.");
      const buffer = Buffer.from(clear, "utf8");
      buffers.push(buffer);
      map.set(slotId, buffer);
    }
    return { map, buffers };
  }
}

class InvalidToolOutputError extends Error {}

function assertToolArguments(value: Readonly<Record<string, unknown>>) {
  const serialized = canonicalJson(value);
  if (Buffer.byteLength(serialized, "utf8") > 65_536) throw new Error("Managed Tool arguments exceed the allowed size.");
  const visit = (item: unknown, depth: number) => {
    if (depth > 8) throw new Error("Managed Tool arguments exceed the allowed nesting depth.");
    if (Array.isArray(item)) { if (item.length > 200) throw new Error("Managed Tool arguments contain too many items."); item.forEach((child) => visit(child, depth + 1)); return; }
    if (!item || typeof item !== "object") return;
    const entries = Object.entries(item as Record<string, unknown>);
    if (entries.length > 200) throw new Error("Managed Tool arguments contain too many fields.");
    for (const [key, child] of entries) {
      if (/(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|password|credential|secret)/iu.test(key)) throw new Error("Managed Tool arguments cannot contain credential-shaped fields.");
      visit(child, depth + 1);
    }
  };
  visit(value, 0);
}
