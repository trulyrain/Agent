import { payloadHash } from "@/agent-host/canonical";
import { managedToolPolicyHash } from "./managed-tool-policy";
import type { WorkRuntimeSelection } from "./work-runtime-executor";

export interface ScheduledBindingPolicySource {
  agentDefinitionId: string;
  agentDefinitionRevision: number;
  permissionPolicyId?: string;
  managedToolIds?: readonly string[];
  toolAllowlist?: readonly string[];
  packageBinding: {
    packageId: string;
    version: string;
    digestSha256: string;
    publisherId: string;
  };
  runtimeExecution?: WorkRuntimeSelection;
}

/**
 * Commits every effective permission boundary that can be reconstructed from
 * the frozen Registry selection. This intentionally differs from both the
 * managed-Tool policy hash and the child-Runtime policy hash: those domain
 * hashes are nested here instead of being treated as interchangeable.
 */
export function scheduledBindingPermissionPolicyHash(
  selection: ScheduledBindingPolicySource,
): string {
  const runtime = selection.runtimeExecution;
  return payloadHash({
    domain: "ari-assistant-schedule-binding-policy-v1",
    agentDefinitionId: selection.agentDefinitionId,
    agentDefinitionRevision: selection.agentDefinitionRevision,
    packageId: selection.packageBinding.packageId,
    packageVersion: selection.packageBinding.version,
    packageDigestSha256: selection.packageBinding.digestSha256,
    packagePublisherId: selection.packageBinding.publisherId,
    permissionPolicyId: selection.permissionPolicyId ?? "",
    managedToolPolicyHash: managedToolPolicyHash(selection),
    runtimePolicy: runtime
      ? {
          runtimeKind: runtime.runtimeKind,
          runtimeProfileId: runtime.runtimeProfileId,
          runtimeProfileRevision: runtime.runtimeProfileRevision,
          modelProfileId: runtime.modelProfileId,
          modelProfileRevision: runtime.modelProfileRevision,
          workspaceBindingId: runtime.workspaceBindingId,
          workspaceBindingRevision: runtime.workspaceBindingRevision,
          permissionPolicyId: runtime.permissionPolicyId,
          permissionPolicyHash: runtime.permissionPolicyHash,
          toolGrant: [...runtime.toolGrant].sort(),
          worktree: runtime.worktree
            ? {
                sourceWorkspaceBindingId:
                  runtime.worktree.sourceWorkspaceBindingId,
                sourceWorkspaceBindingRevision:
                  runtime.worktree.sourceWorkspaceBindingRevision,
                sourceRepositoryRelativePath:
                  runtime.worktree.sourceRepositoryRelativePath,
              }
            : null,
        }
      : null,
  });
}
