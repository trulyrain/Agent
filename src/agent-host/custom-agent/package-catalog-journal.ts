import type { AgentHostDatabase } from "../database";
import { AgentHostConflictError, AgentHostIntegrityError } from "../errors";
import {
  agentPackageCatalogSchema,
  type AgentPackageCatalog,
  type AgentPackageEvaluationParams,
  type AgentPackageMutationResult,
  type AgentPackagePublishParams,
  type AgentPackageSetDefaultParams,
} from "./package-catalog-protocol";

const AGGREGATE_TYPE = "agent-package-catalog";

export class AgentPackageCatalogJournal {
  constructor(private readonly database: AgentHostDatabase) {}

  get(packageId: string): AgentPackageCatalog | undefined {
    const aggregate = this.database.aggregateState(AGGREGATE_TYPE, packageId);
    if (!aggregate) return undefined;
    return parseCatalog(aggregate.payload, aggregate.version);
  }

  list(): AgentPackageCatalog[] {
    return this.database
      .listAggregateStates(AGGREGATE_TYPE, 500)
      .map((aggregate) => parseCatalog(aggregate.payload, aggregate.version))
      .sort((left, right) => left.packageId.localeCompare(right.packageId, "en"));
  }

  publish(input: AgentPackagePublishParams): AgentPackageMutationResult {
    const current = this.get(input.package.packageId);
    const currentVersion = current?.catalogVersion ?? 0;
    const replayTarget = current?.versions.find(
      (item) => item.digestSha256 === input.package.digestSha256,
    );
    if (
      replayTarget &&
      currentVersion === input.expectedCatalogVersion + 1 &&
      samePublishedInput(replayTarget, input.package)
    ) {
      return this.commit(input.idempotencyKey, input.expectedCatalogVersion, current!, "published", {
        packageId: input.package.packageId,
        digestSha256: input.package.digestSha256,
        semanticVersion: input.package.version,
      });
    }
    if (input.expectedCatalogVersion !== currentVersion) {
      throw new AgentHostConflictError("The Agent package catalog version changed before publish.");
    }
    if (
      current?.versions.some(
        (item) => item.digestSha256 === input.package.digestSha256 || item.version === input.package.version,
      )
    ) {
      throw new AgentHostConflictError("The Agent package version or digest is already published.");
    }
    const now = input.package.publishedAt;
    const next: AgentPackageCatalog = {
      schemaVersion: 1,
      packageId: input.package.packageId,
      catalogVersion: currentVersion + 1,
      ...(current?.defaultDigestSha256 ? { defaultDigestSha256: current.defaultDigestSha256 } : {}),
      versions: [
        ...(current?.versions ?? []),
        { ...input.package, evaluation: { status: "pending" }, status: "candidate" },
      ],
      updatedAt: now,
    };
    return this.commit(input.idempotencyKey, currentVersion, next, "published", {
      packageId: next.packageId,
      digestSha256: input.package.digestSha256,
      semanticVersion: input.package.version,
    });
  }

  recordEvaluation(input: AgentPackageEvaluationParams): AgentPackageMutationResult {
    const current = this.required(input.packageId);
    const target = current.versions.find((item) => item.digestSha256 === input.digestSha256);
    if (!target) throw new AgentHostConflictError("The evaluated Agent package version was not found.");
    if (target.evaluation.status !== "pending") {
      if (
        current.catalogVersion === input.expectedCatalogVersion + 1 &&
        JSON.stringify(target.evaluation) === JSON.stringify(input.evaluation)
      ) {
        return this.commit(input.idempotencyKey, input.expectedCatalogVersion, current, "evaluated", {
          packageId: input.packageId,
          digestSha256: input.digestSha256,
          result: input.evaluation.status,
        });
      }
      throw new AgentHostConflictError("The Agent package evaluation is already terminal.");
    }
    this.assertVersion(current, input.expectedCatalogVersion);
    const next = agentPackageCatalogSchema.parse({
      ...current,
      catalogVersion: current.catalogVersion + 1,
      versions: current.versions.map((item) =>
        item.digestSha256 === input.digestSha256 ? { ...item, evaluation: input.evaluation } : item,
      ),
      updatedAt: input.evaluation.evaluatedAt,
    });
    return this.commit(input.idempotencyKey, current.catalogVersion, next, "evaluated", {
      packageId: input.packageId,
      digestSha256: input.digestSha256,
      result: input.evaluation.status,
    });
  }

  setDefault(input: AgentPackageSetDefaultParams): AgentPackageMutationResult {
    const current = this.required(input.packageId);
    if (
      current.catalogVersion === input.expectedCatalogVersion + 1 &&
      current.defaultDigestSha256 === input.digestSha256
    ) {
      return this.commit(input.idempotencyKey, input.expectedCatalogVersion, current, input.action === "rollback" ? "rolled-back" : "promoted", {
        packageId: input.packageId,
        digestSha256: input.digestSha256,
        approvalId: input.approvalId,
      });
    }
    this.assertVersion(current, input.expectedCatalogVersion);
    const target = current.versions.find((item) => item.digestSha256 === input.digestSha256);
    if (!target || target.evaluation.status !== "passed") {
      throw new AgentHostConflictError("Only an evaluation-passed Agent package can become default.");
    }
    if (input.action === "rollback" && !current.defaultDigestSha256) {
      throw new AgentHostConflictError("Rollback requires an existing default Agent package.");
    }
    const next = agentPackageCatalogSchema.parse({
      ...current,
      catalogVersion: current.catalogVersion + 1,
      defaultDigestSha256: input.digestSha256,
      versions: current.versions.map((item) => ({
        ...item,
        status: item.digestSha256 === input.digestSha256 ? "published" : item.status === "published" ? "retired" : item.status,
      })),
      updatedAt: new Date().toISOString(),
    });
    return this.commit(input.idempotencyKey, current.catalogVersion, next, input.action === "rollback" ? "rolled-back" : "promoted", {
      packageId: input.packageId,
      digestSha256: input.digestSha256,
      approvalId: input.approvalId,
    });
  }

  private required(packageId: string): AgentPackageCatalog {
    const catalog = this.get(packageId);
    if (!catalog) throw new AgentHostConflictError("The Agent package catalog was not found.");
    return catalog;
  }

  private assertVersion(catalog: AgentPackageCatalog, expected: number): void {
    if (catalog.catalogVersion !== expected) {
      throw new AgentHostConflictError("The Agent package catalog version changed before mutation.");
    }
  }

  private commit(
    idempotencyKey: string,
    expectedVersion: number,
    next: AgentPackageCatalog,
    action: string,
    eventPayload: Record<string, string>,
  ): AgentPackageMutationResult {
    const transition = this.database.transitionState({
      aggregateType: AGGREGATE_TYPE,
      aggregateId: next.packageId,
      expectedVersion,
      nextState: "active",
      statePayload: next,
      eventType: `agent.package.${action}`,
      eventPayload,
      idempotencyKey,
      commandPayload: { action, next },
    });
    const catalog = this.required(next.packageId);
    return { catalog, replayed: transition.replayed };
  }
}

function parseCatalog(value: unknown, aggregateVersion: number): AgentPackageCatalog {
  const parsed = agentPackageCatalogSchema.safeParse(value);
  if (!parsed.success || parsed.data.catalogVersion !== aggregateVersion) {
    throw new AgentHostIntegrityError("The Agent package catalog aggregate is invalid.");
  }
  return parsed.data;
}

function samePublishedInput(
  existing: AgentPackageCatalog["versions"][number],
  input: AgentPackagePublishParams["package"],
): boolean {
  const { evaluation: _evaluation, status: _status, ...published } = existing;
  return JSON.stringify(published) === JSON.stringify(input);
}
