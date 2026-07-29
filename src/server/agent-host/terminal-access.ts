import type { AriStoreData } from "@/core/types";
import type { TerminalSessionRecord } from "@/agent-host/terminal/terminal-protocol";

import {
  StoreConflictError,
  StoreNotFoundError,
} from "../store";

export function assertTerminalProject(
  snapshot: AriStoreData,
  projectId: string,
) {
  const project = snapshot.projects.find((item) => item.id === projectId);
  if (!project) throw new StoreNotFoundError("Project", projectId);
  if (project.status !== "active") {
    throw new StoreConflictError(
      "Terminal sessions require an active project.",
    );
  }
  return project;
}

export function assertTerminalWorkspaceBinding(
  snapshot: AriStoreData,
  projectId: string,
  workspaceBindingId: string,
  options: { requireReady: boolean },
) {
  const binding = snapshot.workspaceBindings.find(
    (item) =>
      item.id === workspaceBindingId &&
      item.projectId === projectId &&
      item.enabled &&
      !item.userDisabled,
  );
  if (!binding) {
    throw new StoreConflictError(
      "The terminal workspace binding is not enabled for this project.",
    );
  }
  if (
    binding.kind !== "managed" ||
    binding.managedBy !== "system" ||
    binding.access !== "write"
  ) {
    throw new StoreConflictError(
      "Terminal sessions require a system-managed writable workspace.",
    );
  }
  if (options.requireReady && binding.status !== "ready") {
    throw new StoreConflictError(
      "The terminal workspace binding is not ready.",
    );
  }
  return binding;
}

export function assertTerminalSessionProjectBinding(
  snapshot: AriStoreData,
  projectId: string,
  session: TerminalSessionRecord,
  options: { requireReady: boolean },
) {
  if (session.projectId !== projectId) {
    throw new StoreConflictError(
      "The terminal session belongs to a different project.",
    );
  }
  const binding = assertTerminalWorkspaceBinding(
    snapshot,
    projectId,
    session.workspaceBindingId,
    options,
  );
  if (session.workspaceBindingRevision !== binding.revision) {
    throw new StoreConflictError(
      "The terminal session workspace binding revision is stale.",
    );
  }
  return session;
}
