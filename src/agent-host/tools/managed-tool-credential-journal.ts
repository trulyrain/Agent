import type { AgentHostDatabase } from "../database";
import { AgentHostConflictError, AgentHostIntegrityError } from "../errors";
import type { ManagedToolRuntimeRegistry } from "./managed-tool-runtime-protocol";
import {
  managedToolCredentialRegistrySchema,
  type ManagedToolCredentialRecordParams,
  type ManagedToolCredentialRegistry,
} from "./managed-tool-credential-protocol";

const TYPE = "managed-tool-credential-registry";
const ID = "registry";

export class ManagedToolCredentialJournal {
  constructor(private readonly database: AgentHostDatabase) {}

  get(): ManagedToolCredentialRegistry | undefined {
    const aggregate = this.database.aggregateState(TYPE, ID);
    if (!aggregate) return undefined;
    const parsed = managedToolCredentialRegistrySchema.safeParse(aggregate.payload);
    if (!parsed.success || parsed.data.revision !== aggregate.version) {
      throw new AgentHostIntegrityError("The managed tool credential registry aggregate is invalid.");
    }
    return parsed.data;
  }

  record(input: ManagedToolCredentialRecordParams, runtimes: ManagedToolRuntimeRegistry | undefined) {
    const current = this.get();
    const registryRevision = current?.revision ?? 0;
    const runtime = runtimes?.runtimes.find((item) => item.toolId === input.toolId);
    if (!runtime || runtime.configurationRevision !== input.configurationRevision || !runtime.credentialSlotIds.includes(input.slotId)) {
      throw new AgentHostConflictError("The credential slot is not declared by the exact managed tool runtime.");
    }
    const existing = current?.slots.find((item) => item.toolId === input.toolId && item.slotId === input.slotId);
    if (
      existing && registryRevision === input.expectedRegistryRevision + 1 &&
      existing.configurationRevision === input.configurationRevision &&
      existing.configured === input.configured && existing.updatedAt === input.timestamp
    ) {
      return this.commit(input, input.expectedRegistryRevision, current!);
    }
    if (registryRevision !== input.expectedRegistryRevision) {
      throw new AgentHostConflictError("The managed tool credential registry revision changed before mutation.");
    }
    const next = managedToolCredentialRegistrySchema.parse({
      schemaVersion: 1,
      revision: registryRevision + 1,
      slots: [
        ...(current?.slots.filter((item) => item.toolId !== input.toolId || item.slotId !== input.slotId) ?? []),
        {
          toolId: input.toolId,
          slotId: input.slotId,
          configurationRevision: input.configurationRevision,
          revision: (existing?.revision ?? 0) + 1,
          configured: input.configured,
          updatedAt: input.timestamp,
        },
      ],
      updatedAt: input.timestamp,
    });
    return this.commit(input, registryRevision, next);
  }

  private commit(input: ManagedToolCredentialRecordParams, expectedVersion: number, registry: ManagedToolCredentialRegistry) {
    const result = this.database.transitionState({
      aggregateType: TYPE,
      aggregateId: ID,
      expectedVersion,
      nextState: "active",
      statePayload: registry,
      eventType: input.configured ? "tool.credential.configured" : "tool.credential.removed",
      eventPayload: { toolId: input.toolId, slotId: input.slotId, configured: input.configured },
      idempotencyKey: input.idempotencyKey,
      commandPayload: { action: "record", toolId: input.toolId, slotId: input.slotId, configured: input.configured, configurationRevision: input.configurationRevision },
    });
    return { registry: this.get()!, replayed: result.replayed };
  }
}
