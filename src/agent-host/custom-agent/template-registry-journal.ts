import type { AgentHostDatabase } from "../database";
import { AgentHostConflictError, AgentHostIntegrityError } from "../errors";
import {
  customAgentTemplateRegistrySchema,
  type CustomAgentTemplateRegistry,
  type ProjectTemplateUpsertParams,
  type TeamTemplateUpsertParams,
} from "./template-registry-protocol";

const TYPE = "custom-agent-template-registry";
const ID = "registry";

export class CustomAgentTemplateRegistryJournal {
  constructor(private readonly database: AgentHostDatabase) {}

  get(): CustomAgentTemplateRegistry | undefined {
    const aggregate = this.database.aggregateState(TYPE, ID);
    if (!aggregate) return undefined;
    const parsed = customAgentTemplateRegistrySchema.safeParse(aggregate.payload);
    if (!parsed.success || parsed.data.revision !== aggregate.version) {
      throw new AgentHostIntegrityError("The custom Agent template registry is invalid.");
    }
    return parsed.data;
  }

  upsertTeam(input: TeamTemplateUpsertParams) {
    return this.upsert(input.idempotencyKey, input.expectedRevision, "team", input.template.templateId, input.template);
  }

  upsertProject(input: ProjectTemplateUpsertParams) {
    const current = this.get();
    if (!current?.teams.some((item) => item.templateId === input.template.teamTemplateId)) {
      throw new AgentHostConflictError("The Project template references an unknown Agent team template.");
    }
    return this.upsert(input.idempotencyKey, input.expectedRevision, "project", input.template.templateId, input.template);
  }

  private upsert(
    idempotencyKey: string,
    expectedRevision: number,
    kind: "team" | "project",
    templateId: string,
    template: TeamTemplateUpsertParams["template"] | ProjectTemplateUpsertParams["template"],
  ) {
    const current = this.get();
    const revision = current?.revision ?? 0;
    const records = kind === "team" ? current?.teams : current?.projects;
    const replay = records?.find((item) => item.templateId === templateId);
    if (replay && revision === expectedRevision + 1 && JSON.stringify(replay) === JSON.stringify(template)) {
      return this.commit(idempotencyKey, expectedRevision, current!, `${kind}-upserted`, { templateId });
    }
    if (revision !== expectedRevision) {
      throw new AgentHostConflictError("The custom Agent template registry revision changed before mutation.");
    }
    const now = template.updatedAt;
    const next = customAgentTemplateRegistrySchema.parse({
      schemaVersion: 1,
      revision: revision + 1,
      teams: kind === "team"
        ? [...(current?.teams.filter((item) => item.templateId !== templateId) ?? []), template]
        : current?.teams ?? [],
      projects: kind === "project"
        ? [...(current?.projects.filter((item) => item.templateId !== templateId) ?? []), template]
        : current?.projects ?? [],
      updatedAt: now,
    });
    return this.commit(idempotencyKey, revision, next, `${kind}-upserted`, { templateId });
  }

  private commit(idempotencyKey: string, expectedVersion: number, registry: CustomAgentTemplateRegistry, action: string, eventPayload: Record<string, string>) {
    const result = this.database.transitionState({
      aggregateType: TYPE,
      aggregateId: ID,
      expectedVersion,
      nextState: "active",
      statePayload: registry,
      eventType: `agent.template.${action}`,
      eventPayload,
      idempotencyKey,
      commandPayload: { action, registry },
    });
    return { registry: this.get()!, replayed: result.replayed };
  }
}
