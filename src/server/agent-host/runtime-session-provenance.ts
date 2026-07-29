import type { RuntimeSessionRecordDto } from "@/agent-host/protocol";
import type { RuntimeChatExecutionBinding } from "@/core/types";

export interface RuntimeSessionScope {
  projectId: string;
  threadId: string;
}

/**
 * Exact, side-effect-free join predicate shared by cancellation and terminal
 * reconciliation. It deliberately returns only a boolean so a mismatch cannot
 * echo internal paths, policy hashes, or prompt provenance into an error.
 */
export function runtimeSessionMatchesBinding(
  session: RuntimeSessionRecordDto,
  binding: RuntimeChatExecutionBinding,
  scope: RuntimeSessionScope,
): boolean {
  const commonMatches =
    session.resultConsumer === "ari-runtime-chat-v1" &&
    session.threadId === scope.threadId &&
    session.sessionId === binding.runtimeSessionId &&
    session.generation === binding.generation &&
    session.runtimeKind === binding.runtimeKind &&
    session.runtimeProfileId === binding.runtimeProfileId &&
    session.runtimeProfileRevision === binding.runtimeProfileRevision &&
    session.modelProfileId === binding.modelProfileId &&
    session.modelProfileRevision === binding.modelProfileRevision &&
    session.workspaceBindingId === binding.workspaceBindingId &&
    session.permissionPolicyId === binding.permissionPolicyId &&
    session.permissionPolicyHash === binding.permissionPolicyHash &&
    session.requestedModel === binding.requestedModel &&
    session.resolvedModel === binding.resolvedModel &&
    session.requestedReasoning === binding.requestedReasoning &&
    session.resolvedReasoning === binding.resolvedReasoning &&
    session.promptHash === binding.promptHash &&
    session.promptByteCount === binding.promptByteCount;
  if (!commonMatches) return false;
  return (
    (binding.schemaVersion === 1 &&
      session.projectId === scope.projectId) ||
    (binding.schemaVersion === 2 &&
      session.projectId === binding.executionProjectId &&
      session.agentSessionId === binding.agentSessionId)
  );
}
