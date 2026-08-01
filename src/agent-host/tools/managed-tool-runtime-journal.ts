import type { AgentHostDatabase } from "../database";
import { AgentHostConflictError, AgentHostIntegrityError } from "../errors";
import type { AgentCapabilityRegistry } from "../custom-agent/capability-registry-protocol";
import {
  managedToolRuntimeRegistrySchema,
  type ManagedToolRuntime,
  type ManagedToolRuntimeRegistry,
  type ManagedToolRuntimeUpsertParams,
} from "./managed-tool-runtime-protocol";

const AGGREGATE_TYPE = "managed-tool-runtime-registry";
const AGGREGATE_ID = "registry";

export class ManagedToolRuntimeJournal {
  constructor(private readonly database: AgentHostDatabase) {}

  get(): ManagedToolRuntimeRegistry | undefined {
    const aggregate = this.database.aggregateState(AGGREGATE_TYPE, AGGREGATE_ID);
    if (!aggregate) return undefined;
    const parsed = managedToolRuntimeRegistrySchema.safeParse(aggregate.payload);
    if (!parsed.success || parsed.data.revision !== aggregate.version) {
      throw new AgentHostIntegrityError("The managed tool runtime registry aggregate is invalid.");
    }
    return parsed.data;
  }

  upsert(input: ManagedToolRuntimeUpsertParams, capabilities: AgentCapabilityRegistry | undefined) {
    const current = this.get();
    const revision = current?.revision ?? 0;
    const existing = current?.runtimes.find((item) => item.toolId === input.profile.toolId);
    if (existing && revision === input.expectedRevision + 1 && this.isReplay(existing, input)) {
      return this.commit(input.idempotencyKey, input.expectedRevision, current!, input.profile.toolId);
    }
    if (revision !== input.expectedRevision) {
      throw new AgentHostConflictError("The managed tool runtime registry revision changed before mutation.");
    }
    this.assertCapabilityBinding(input, capabilities);
    const candidate = this.createRuntime(input, existing);
    const next = managedToolRuntimeRegistrySchema.parse({
      schemaVersion: 1,
      revision: revision + 1,
      runtimes: [...(current?.runtimes.filter((item) => item.toolId !== input.profile.toolId) ?? []), candidate],
      updatedAt: input.updatedAt,
    });
    return this.commit(input.idempotencyKey, revision, next, input.profile.toolId);
  }

  private isReplay(existing: ManagedToolRuntime, input: ManagedToolRuntimeUpsertParams) {
    return existing.updatedAt === input.updatedAt &&
      Object.entries(input.profile).every(([key, value]) =>
        JSON.stringify(existing[key as keyof ManagedToolRuntime]) === JSON.stringify(value),
      );
  }

  private createRuntime(input: ManagedToolRuntimeUpsertParams, existing?: ManagedToolRuntime): ManagedToolRuntime {
    const enabled = input.profile.enabled;
    return {
      ...input.profile,
      runtimeRevision: (existing?.runtimeRevision ?? 0) + 1,
      state: enabled ? "unprobed" : "disabled",
      stateCode: enabled ? "probe_required" : "disabled_by_user",
      dispatchReady: false,
      createdAt: existing?.createdAt ?? input.updatedAt,
      updatedAt: input.updatedAt,
    };
  }

  private assertCapabilityBinding(
    input: ManagedToolRuntimeUpsertParams,
    capabilities: AgentCapabilityRegistry | undefined,
  ) {
    if (!capabilities || capabilities.revision !== input.profile.capabilityRegistryRevision) {
      throw new AgentHostConflictError("The capability registry revision does not match the managed tool profile.");
    }
    const tool = capabilities.tools.find((item) => item.toolId === input.profile.toolId && item.enabled);
    if (!tool) throw new AgentHostConflictError("The managed tool is not enabled in the capability registry.");
    if (tool.risk === "R3") throw new AgentHostConflictError("R3 tools cannot be configured for managed execution.");
    if (tool.risk === "R2" && input.profile.approvalPolicy !== "always") {
      throw new AgentHostConflictError("R2 tools require approval for every invocation.");
    }
    if (tool.kind === "built-in" && input.profile.adapterKind !== "built-in") {
      throw new AgentHostConflictError("The managed adapter kind does not match the registered tool.");
    }
    if (tool.kind === "mcp" && input.profile.adapterKind === "built-in") {
      throw new AgentHostConflictError("The managed adapter kind does not match the registered tool.");
    }
    if (input.profile.adapterKind === "mcp-stdio" && tool.commandRef !== input.profile.commandRef) {
      throw new AgentHostConflictError("The managed command reference does not match the registered tool.");
    }
    if (input.profile.adapterKind === "mcp-http" && !tool.networkOrigins.includes(input.profile.endpointOrigin!)) {
      throw new AgentHostConflictError("The managed endpoint origin is not registered for this tool.");
    }
  }

  private commit(
    idempotencyKey: string,
    expectedVersion: number,
    registry: ManagedToolRuntimeRegistry,
    toolId: string,
  ) {
    const result = this.database.transitionState({
      aggregateType: AGGREGATE_TYPE,
      aggregateId: AGGREGATE_ID,
      expectedVersion,
      nextState: "active",
      statePayload: registry,
      eventType: "tool.runtime.configured",
      eventPayload: { toolId, dispatchReady: "false" },
      idempotencyKey,
      commandPayload: { action: "configure", profile: registry.runtimes.find((item) => item.toolId === toolId) },
    });
    return { registry: this.get()!, replayed: result.replayed };
  }
}
