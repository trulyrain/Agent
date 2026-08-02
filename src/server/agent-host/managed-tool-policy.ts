import { payloadHash } from "@/agent-host/canonical";

export interface ManagedToolPolicySource {
  agentDefinitionId: string;
  agentDefinitionRevision: number;
  packageBinding: { digestSha256: string };
  permissionPolicyId?: string;
  managedToolIds?: readonly string[];
  toolAllowlist?: readonly string[];
}

/**
 * One canonical policy hash is shared by durable Work attempts and bounded
 * synchronous Chat Tool executions. Browser input cannot choose any field.
 */
export function managedToolPolicyHash(
  selection: ManagedToolPolicySource,
): string {
  return payloadHash({
    domain: "ari-managed-tool-policy-v1",
    agentDefinitionId: selection.agentDefinitionId,
    agentDefinitionRevision: selection.agentDefinitionRevision,
    packageDigestSha256: selection.packageBinding.digestSha256,
    permissionPolicyId: selection.permissionPolicyId ?? "",
    managedToolIds: [...new Set(selection.managedToolIds ?? [])].sort(),
    toolAllowlist: [...new Set(selection.toolAllowlist ?? [])].sort(),
  });
}
