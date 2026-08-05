import { payloadHash } from "../canonical";
import type { AssistantScheduleComposition } from "./assistant-schedule-protocol";

type SchedulePolicySnapshot = Pick<
  AssistantScheduleComposition,
  "schemaVersion" | "routingPolicy" | "budgetLimitMicrousd" | "assignments"
>;

/**
 * Canonical commitment for the non-secret policy and exact Registry bindings
 * captured by an Assistant Schedule. `snapshotId` and `capturedAt` identify
 * the record but do not change the execution authority, so they are excluded.
 */
export function assistantSchedulePolicySnapshotHash(
  composition: SchedulePolicySnapshot,
): string {
  return payloadHash({
    domain: composition.schemaVersion === 1
      ? "ari-assistant-schedule-policy-v1"
      : "ari-assistant-schedule-policy-v2",
    schemaVersion: composition.schemaVersion,
    routingPolicy: composition.routingPolicy,
    budgetLimitMicrousd: composition.budgetLimitMicrousd ?? null,
    assignments: [...composition.assignments]
      .sort((left, right) => left.role.localeCompare(right.role))
      .map((binding) => ({
        role: binding.role,
        agentDefinitionId: binding.agentDefinitionId,
        agentDefinitionRevision: binding.agentDefinitionRevision,
        packageId: binding.packageId,
        packageCatalogVersion: binding.packageCatalogVersion,
        packageDigestSha256: binding.packageDigestSha256,
        ownerProfileId: binding.providerConnectionId,
        ownerProfileRevision: binding.providerConnectionRevision,
        modelProfileId: binding.modelProfileId,
        modelProfileRevision: binding.modelProfileRevision,
        runtimeProfileId: binding.runtimeProfileId ?? null,
        runtimeProfileRevision: binding.runtimeProfileRevision ?? null,
        reasoningEffort: binding.reasoningEffort,
        permissionPolicyId: binding.permissionPolicyId,
        permissionPolicyHash: binding.permissionPolicyHash,
      })),
  });
}

export function assistantSchedulePolicySnapshotMatches(
  composition: AssistantScheduleComposition,
): boolean {
  return assistantSchedulePolicySnapshotHash(composition) ===
    composition.policySnapshotHash;
}
