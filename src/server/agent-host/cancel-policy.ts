import { createHash } from "node:crypto";

import type {
  RuntimeSessionCancelParams,
  RuntimeSessionCancelResult,
  RuntimeSessionRecordDto,
} from "@/agent-host/protocol";
import type {
  AriStoreData,
  RuntimeChatExecutionBinding,
} from "@/core/types";
import {
  type AriJsonStore,
  type RuntimeCancellationPolicySelection,
  StoreConflictError,
} from "@/server/store";
import { runtimeSessionMatchesBinding } from "./runtime-session-provenance";
import {
  hashReadOnlyChatRuntimePolicy,
  verifyReadOnlyChatRuntimePolicy,
} from "./runtime-policy";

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
  binding: RuntimeChatExecutionBinding,
  registryStore: Pick<AriJsonStore, "snapshot">,
): Promise<void> {
  const registry = await registryStore.snapshot();
  assertRuntimeCancellationPolicySnapshot(session, binding, registry);
}

export interface RuntimeCancellationPolicyClient {
  cancelRuntimeSession(
    params: RuntimeSessionCancelParams,
    idempotencyKey: string,
  ): Promise<RuntimeSessionCancelResult>;
}

export async function cancelRuntimeSessionWithPolicy(input: {
  session: RuntimeSessionRecordDto;
  store: AriJsonStore;
  client: RuntimeCancellationPolicyClient;
  expectedThreadId?: string;
  expectedResponseId?: string;
}): Promise<RuntimeSessionCancelResult> {
  const reservation = await input.store.reserveRuntimeCancellation(
    {
      session: input.session,
      ...(input.expectedThreadId
        ? { expectedThreadId: input.expectedThreadId }
        : {}),
      ...(input.expectedResponseId
        ? { expectedResponseId: input.expectedResponseId }
        : {}),
    },
    (snapshot, binding) =>
      assertRuntimeCancellationPolicySnapshot(
        input.session,
        binding,
        snapshot,
      ),
  );
  const mutation = {
    intentId: reservation.intent.intentId,
    runtimeSessionId: reservation.intent.runtimeSessionId,
    generation: reservation.intent.generation,
    policyProofHash: reservation.intent.policyProofHash,
  };
  const dispatched = await input.store.markRuntimeCancellationDispatched(
    mutation,
  );
  const intent = dispatched.intent;
  if (!intent) {
    throw new StoreConflictError(
      "Runtime cancellation dispatch reservation is missing.",
    );
  }

  // Once dispatch is durably recorded, every transport and Host response is
  // ambiguous with respect to another caller using the same idempotency key.
  // Keep the policy freeze until an exact accepted/terminal session rejoins.
  const result = await input.client.cancelRuntimeSession(
    {
      sessionId: intent.runtimeSessionId,
      generation: intent.generation,
      expectedVersion: intent.expectedHostSessionVersion,
      expectedAgentSessionId: intent.agentSessionId,
      expectedPermissionPolicyHash:
        reservation.binding.permissionPolicyHash,
      expectedWorkspaceBindingId:
        reservation.binding.workspaceBindingId,
    },
    runtimeCancellationIdempotencyKey({
      sessionId: intent.runtimeSessionId,
      generation: intent.generation,
    }),
  );

  if (
    !runtimeSessionMatchesBinding(result.session, reservation.binding, {
      projectId: reservation.projectId,
      threadId: reservation.threadId,
    }) ||
    (result.cancellationRequested
      ? result.session.state !== "cancelling" &&
        result.session.state !== "cancelled"
      : result.session.state !== "completed" &&
        result.session.state !== "failed" &&
        result.session.state !== "cancelled" &&
        result.session.state !== "interrupted")
  ) {
    throw new StoreConflictError(
      "Agent Host cancellation result does not match the reserved request.",
    );
  }
  await input.store.finalizeRuntimeCancellation({
    ...mutation,
    hostSession: result.session,
  });
  return result;
}

export function runtimeCancellationIdempotencyKey(input: {
  sessionId: string;
  generation: number;
}): string {
  const hash = createHash("sha256")
    .update(
      ["ari-runtime-cancel-v1", input.sessionId, String(input.generation)].join(
        "\0",
      ),
      "utf8",
    )
    .digest("hex");
  return `runtime-cancel:${hash}`;
}

function assertRuntimeCancellationPolicySnapshot(
  session: RuntimeSessionRecordDto,
  binding: RuntimeChatExecutionBinding,
  registry: AriStoreData,
): RuntimeCancellationPolicySelection {
  if (!session.agentSessionId) {
    throw new StoreConflictError(
      "실행 세션의 현재 Agent 승인 정책을 확인할 수 없어 취소하지 않았습니다.",
    );
  }

  const agentSession = registry.agentSessions.find(
    (item) => item.id === session.agentSessionId,
  );
  if (
    !agentSession ||
    agentSession.runtimeProfileId !== session.runtimeProfileId ||
    agentSession.runtimeProfileRevision !== session.runtimeProfileRevision ||
    agentSession.modelProfileId !== session.modelProfileId ||
    agentSession.modelProfileRevision !== session.modelProfileRevision
  ) {
    throw new StoreConflictError(
      "실행 세션과 등록된 Agent 실행 정책이 일치하지 않아 취소하지 않았습니다.",
    );
  }
  if (
    agentSession.schemaVersion === 1 &&
    agentSession.projectId !== session.projectId
  ) {
    throw new StoreConflictError(
      "실행 세션과 등록된 Work 승인 정책이 일치하지 않아 취소하지 않았습니다.",
    );
  }

  if (
    binding.schemaVersion === 2 &&
    (agentSession.schemaVersion !== 2 ||
      agentSession.id !== binding.agentSessionId ||
      agentSession.executionProjectId !== binding.executionProjectId ||
      agentSession.agentDefinitionId !== binding.agentDefinitionId ||
      agentSession.agentDefinitionRevision !==
        binding.agentDefinitionRevision ||
      agentSession.workspaceBindingId !== binding.workspaceBindingId ||
      agentSession.workspaceBindingRevision !==
        binding.workspaceBindingRevision ||
      agentSession.permissionPolicyId !== binding.permissionPolicyId ||
      agentSession.permissionPolicyHash !== binding.permissionPolicyHash)
  ) {
    throw new StoreConflictError(
      "실행 세션과 등록된 Chat 승인 정책이 일치하지 않아 취소하지 않았습니다.",
    );
  }

  if (agentSession.schemaVersion === 2) {
    const thread = registry.threads.find(
      (item) => item.id === agentSession.threadId,
    );
    const workspaceBinding = registry.workspaceBindings.find(
      (item) =>
        item.id === agentSession.workspaceBindingId &&
        item.revision === agentSession.workspaceBindingRevision,
    );
    if (
      binding.schemaVersion !== 2 ||
      agentSession.executionProjectId !== session.projectId ||
      agentSession.threadId !== session.threadId ||
      !thread ||
      thread.id !== agentSession.threadId ||
      thread.projectId !== agentSession.projectId ||
      agentSession.workspaceBindingId !== session.workspaceBindingId ||
      agentSession.permissionPolicyId !== session.permissionPolicyId ||
      agentSession.permissionPolicyHash !== session.permissionPolicyHash ||
      !workspaceBinding ||
      workspaceBinding.projectId !== agentSession.executionProjectId
    ) {
      throw new StoreConflictError(
        "실행 세션의 Chat 승인 provenance를 검증할 수 없어 취소하지 않았습니다.",
      );
    }
  }

  const capturedDefinition = registry.agentDefinitions.find(
    (item) =>
      item.id === agentSession.agentDefinitionId &&
      item.revision === agentSession.agentDefinitionRevision,
  );
  if (agentSession.schemaVersion === 1 && (
    !capturedDefinition ||
    capturedDefinition.permissionPolicyId !== session.permissionPolicyId
  )) {
    throw new StoreConflictError(
      "실행 당시의 Agent 승인 정책을 검증할 수 없어 취소하지 않았습니다.",
    );
  }

  if (agentSession.schemaVersion === 2) {
    let storedPolicyIsValid = false;
    try {
      storedPolicyIsValid =
        hashReadOnlyChatRuntimePolicy(
          agentSession.permissionPolicySnapshot,
        ) === agentSession.permissionPolicyHash;
    } catch {
      storedPolicyIsValid = false;
    }
    if (
      !storedPolicyIsValid ||
      (capturedDefinition !== undefined &&
        (capturedDefinition.familyId !== agentSession.agentFamilyId ||
          !verifyReadOnlyChatRuntimePolicy(
            {
              snapshot: agentSession.permissionPolicySnapshot,
              permissionPolicyHash: agentSession.permissionPolicyHash,
            },
            capturedDefinition,
          )))
    ) {
      throw new StoreConflictError(
        "실행 당시의 Chat 승인 정책 해시를 검증할 수 없어 취소하지 않았습니다.",
      );
    }
  }

  if (!CANCELLATION_POLICIES.has(session.permissionPolicyId)) {
    throw new StoreConflictError(
      "실행 당시의 Agent 승인 정책에서 안전한 실행 취소를 확인할 수 없습니다.",
    );
  }
  // Cancellation only removes capability. Disabling or retiring the current
  // Agent definition must block new work, never emergency termination of the
  // exact captured session/generation/provenance.
  return {
    currentAgentDefinitionId: agentSession.agentDefinitionId,
    currentAgentDefinitionRevision:
      agentSession.agentDefinitionRevision,
  };
}
