import type { RuntimeSessionRecordDto } from "@/agent-host/protocol";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

const CANCELLATION_POLICIES = new Set([
  "policy:default:ask",
  "policy:default:auto-safe",
  "policy:default:full",
]);

/**
 * Cancellation is a safety action, but it still has to be bound to a current,
 * registered Agent policy. Fail closed when the Host session cannot be joined
 * back to the control-plane records that authorized it.
 */
export async function assertRuntimeCancellationPolicy(
  session: RuntimeSessionRecordDto,
): Promise<void> {
  if (!session.agentSessionId) {
    throw new StoreConflictError(
      "실행 세션의 현재 Agent 승인 정책을 확인할 수 없어 취소하지 않았습니다.",
    );
  }

  await ariRuntime.initialize();
  const registry = await ariRuntime.store.registrySnapshot();
  const agentSession = registry.agentSessions.find(
    (item) => item.id === session.agentSessionId,
  );
  if (
    !agentSession ||
    agentSession.projectId !== session.projectId ||
    agentSession.runtimeProfileId !== session.runtimeProfileId ||
    agentSession.runtimeProfileRevision !== session.runtimeProfileRevision ||
    agentSession.modelProfileId !== session.modelProfileId ||
    agentSession.modelProfileRevision !== session.modelProfileRevision
  ) {
    throw new StoreConflictError(
      "실행 세션과 등록된 Agent 실행 정책이 일치하지 않아 취소하지 않았습니다.",
    );
  }

  const capturedDefinition = registry.agentDefinitions.find(
    (item) =>
      item.id === agentSession.agentDefinitionId &&
      item.revision === agentSession.agentDefinitionRevision,
  );
  if (
    !capturedDefinition ||
    capturedDefinition.permissionPolicyId !== session.permissionPolicyId
  ) {
    throw new StoreConflictError(
      "실행 당시의 Agent 승인 정책을 검증할 수 없어 취소하지 않았습니다.",
    );
  }

  const currentDefinition = registry.agentDefinitions.find(
    (item) =>
      item.familyId === capturedDefinition.familyId &&
      item.isCurrent &&
      item.enabled &&
      !item.userDisabled,
  );
  if (
    !currentDefinition ||
    !CANCELLATION_POLICIES.has(currentDefinition.permissionPolicyId)
  ) {
    throw new StoreConflictError(
      "현재 Agent 승인 정책에서 실행 취소를 확인할 수 없습니다.",
    );
  }
}
