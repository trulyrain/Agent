import { payloadHash, sha256 } from "@/agent-host/canonical";
import type { Project, Thread } from "@/core/types";
import type { WorkspaceBinding } from "@/core/registry";

export interface AssistantScheduleEligibilitySnapshot {
  eligibilityHash: string;
  eligible: boolean;
  storeUpdatedAt: string;
}

/**
 * Builds the private, content-free commitment used by the Agent Host to
 * serialize Project lifecycle changes with Schedule mutations.
 */
export function projectAssistantScheduleEligibility(
  project: Project,
  workspaceBindings: readonly WorkspaceBinding[],
): AssistantScheduleEligibilitySnapshot {
  const activeWorkspaces = workspaceBindings
    .filter((binding) =>
      binding.projectId === project.id &&
      binding.enabled &&
      !binding.userDisabled)
    .map((binding) => ({
      id: binding.id,
      revision: binding.revision,
      kind: binding.kind,
      status: binding.status,
      access: binding.access,
      rootPathSha256: sha256(binding.rootPath),
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  const agentTemplateBindingSha256 = project.agentTemplateBinding
    ? payloadHash({
        ...project.agentTemplateBinding,
        rolePackages: [...project.agentTemplateBinding.rolePackages]
          .sort((left, right) =>
            `${left.role}\u0000${left.packageId}\u0000${left.digestSha256}`.localeCompare(
              `${right.role}\u0000${right.packageId}\u0000${right.digestSha256}`,
            )),
      })
    : null;

  return {
    eligibilityHash: payloadHash({
      schemaVersion: 1,
      scopeKind: "project",
      scopeId: project.id,
      status: project.status,
      sensitivity: project.sensitivity,
      nameSha256: sha256(project.name),
      descriptionSha256: sha256(project.description),
      instructionsSha256: sha256(project.instructions),
      agentTemplateBindingSha256,
      activeWorkspaces,
    }),
    eligible:
      project.status === "active" && project.sensitivity === "internal",
    storeUpdatedAt: project.updatedAt,
  };
}

/**
 * Thread titles, pinning and activity timestamps are deliberately excluded:
 * they do not alter scheduled execution eligibility or routing.
 */
export function threadAssistantScheduleEligibility(
  thread: Thread,
): AssistantScheduleEligibilitySnapshot & { projectId: string } {
  return {
    eligibilityHash: payloadHash({
      schemaVersion: 1,
      scopeKind: "thread",
      scopeId: thread.id,
      projectId: thread.projectId,
      mode: thread.mode,
      status: thread.status,
      temporary: thread.temporary,
      expiresAt: thread.expiresAt ?? null,
    }),
    eligible:
      thread.status === "active" &&
      thread.mode === "work" &&
      !thread.temporary &&
      thread.expiresAt === undefined,
    projectId: thread.projectId,
    storeUpdatedAt: thread.updatedAt,
  };
}

export function deletedAssistantScheduleScopeHash(
  scopeKind: "project" | "thread",
  scopeId: string,
) {
  return payloadHash({
    schemaVersion: 1,
    scopeKind,
    scopeId,
    state: "deleted",
  });
}
