import type {
  AgentPackageCatalog,
  CustomAgentTemplateRegistry,
} from "@/agent-host/protocol";
import type { ProjectAgentTemplateBinding } from "@/core/types";
import { StoreConflictError, StoreNotFoundError } from "@/server/store";

export function resolveProjectTemplateApplication(
  registry: CustomAgentTemplateRegistry | undefined,
  catalogs: AgentPackageCatalog[],
  projectTemplateId: string,
) {
  const projectTemplate = registry?.projects.find(
    (item) => item.templateId === projectTemplateId,
  );
  if (!projectTemplate) throw new StoreNotFoundError("Project template", projectTemplateId);
  const teamTemplate = registry?.teams.find(
    (item) => item.templateId === projectTemplate.teamTemplateId,
  );
  if (!teamTemplate) {
    throw new StoreConflictError("The Project template Agent team is unavailable.");
  }
  const rolePackages = teamTemplate.assignments.map((assignment) => {
    const catalog = catalogs.find((item) => item.packageId === assignment.packageId);
    const version = catalog?.versions.find(
      (item) => item.digestSha256 === catalog.defaultDigestSha256,
    );
    if (!version || version.status !== "published" || version.evaluation.status !== "passed") {
      throw new StoreConflictError(
        `Agent package '${assignment.packageId}' must have an evaluation-passed default version.`,
      );
    }
    return {
      role: assignment.role,
      packageId: assignment.packageId,
      digestSha256: version.digestSha256,
    };
  });
  const binding: ProjectAgentTemplateBinding = {
    schemaVersion: 1,
    projectTemplateId: projectTemplate.templateId,
    projectTemplateVersion: projectTemplate.version,
    teamTemplateId: teamTemplate.templateId,
    teamTemplateVersion: teamTemplate.version,
    rolePackages,
  };
  return { projectTemplate, teamTemplate, binding };
}
