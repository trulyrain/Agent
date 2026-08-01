import type { AgentHostDatabase } from "../database";
import { AgentHostConflictError, AgentHostIntegrityError } from "../errors";
import {
  agentCapabilityRegistrySchema,
  type AgentCapabilityRegistry,
  type CapabilityPublisherUpsertParams,
  type CapabilityToolUpsertParams,
} from "./capability-registry-protocol";

const AGGREGATE_TYPE = "agent-capability-registry";
const AGGREGATE_ID = "registry";

export class AgentCapabilityRegistryJournal {
  constructor(private readonly database: AgentHostDatabase) {}

  get(): AgentCapabilityRegistry | undefined {
    const aggregate = this.database.aggregateState(AGGREGATE_TYPE, AGGREGATE_ID);
    if (!aggregate) return undefined;
    const parsed = agentCapabilityRegistrySchema.safeParse(aggregate.payload);
    if (!parsed.success || parsed.data.revision !== aggregate.version) {
      throw new AgentHostIntegrityError("The Agent capability registry aggregate is invalid.");
    }
    return parsed.data;
  }

  upsertPublisher(input: CapabilityPublisherUpsertParams) {
    const current = this.get();
    const revision = current?.revision ?? 0;
    const replay = current?.publishers.find((item) => item.keyId === input.publisher.keyId);
    if (replay && revision === input.expectedRevision + 1 && JSON.stringify(replay) === JSON.stringify(input.publisher)) {
      return this.commit(input.idempotencyKey, input.expectedRevision, current!, "publisher-upserted", { keyId: input.publisher.keyId });
    }
    this.assertRevision(revision, input.expectedRevision);
    const next = agentCapabilityRegistrySchema.parse({
      schemaVersion: 1,
      revision: revision + 1,
      publishers: [...(current?.publishers.filter((item) => item.keyId !== input.publisher.keyId) ?? []), input.publisher],
      tools: current?.tools ?? [],
      updatedAt: input.publisher.updatedAt,
    });
    return this.commit(input.idempotencyKey, revision, next, "publisher-upserted", { keyId: input.publisher.keyId });
  }

  upsertTool(input: CapabilityToolUpsertParams) {
    const current = this.get();
    const revision = current?.revision ?? 0;
    const replay = current?.tools.find((item) => item.toolId === input.tool.toolId);
    if (replay && revision === input.expectedRevision + 1 && JSON.stringify(replay) === JSON.stringify(input.tool)) {
      return this.commit(input.idempotencyKey, input.expectedRevision, current!, "tool-upserted", { toolId: input.tool.toolId });
    }
    this.assertRevision(revision, input.expectedRevision);
    const next = agentCapabilityRegistrySchema.parse({
      schemaVersion: 1,
      revision: revision + 1,
      publishers: current?.publishers ?? [],
      tools: [...(current?.tools.filter((item) => item.toolId !== input.tool.toolId) ?? []), input.tool],
      updatedAt: input.tool.updatedAt,
    });
    return this.commit(input.idempotencyKey, revision, next, "tool-upserted", { toolId: input.tool.toolId });
  }

  private assertRevision(actual: number, expected: number) {
    if (actual !== expected) throw new AgentHostConflictError("The Agent capability registry revision changed before mutation.");
  }

  private commit(
    idempotencyKey: string,
    expectedVersion: number,
    registry: AgentCapabilityRegistry,
    action: string,
    eventPayload: Record<string, string>,
  ) {
    const result = this.database.transitionState({
      aggregateType: AGGREGATE_TYPE,
      aggregateId: AGGREGATE_ID,
      expectedVersion,
      nextState: "active",
      statePayload: registry,
      eventType: `agent.capability.${action}`,
      eventPayload,
      idempotencyKey,
      commandPayload: { action, registry },
    });
    return { registry: this.get()!, replayed: result.replayed };
  }
}
