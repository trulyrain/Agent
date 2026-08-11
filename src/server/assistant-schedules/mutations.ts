import { createHash } from "node:crypto";

import { payloadHash } from "@/agent-host/canonical";
import { assistantSchedulePolicySnapshotHash } from "@/agent-host/schedules/assistant-schedule-policy";
import {
  assistantScheduleCompositionSchema,
  assistantScheduleTriggerSchema,
  type AssistantScheduleComposition,
} from "@/agent-host/schedules/assistant-schedule-protocol";
import type {
  AssistantScheduleScopeCommitment,
} from "@/agent-host/schedules/assistant-schedule-scope-protocol";
import type { RegistryCollections } from "@/core/registry";
import type { AriStoreData, Project, Role, Thread } from "@/core/types";
import {
  requireAgentHostClient,
  type AgentHostClient,
} from "@/server/agent-host/client";
import { scheduledBindingPermissionPolicyHash } from "@/server/agent-host/scheduled-binding-policy";
import {
  ariRuntime,
  type AriRuntime,
  type ResolvedAgentModelSelection,
} from "@/server/runtime";
import {
  StoreConflictError,
  StoreNotFoundError,
} from "@/server/store";
import {
  projectAssistantScheduleEligibility,
  threadAssistantScheduleEligibility,
} from "./scope-commitment";
import { z } from "zod";

const MAX_INSTRUCTION_BYTES = 1024 * 1024;
const SPECIALIST_ORDER = [
  "researcher",
  "coder",
  "tester",
  "architect",
  "usage-monitor",
  "deployer",
  "analyst",
] as const;
const specialistRoleSchema = z.enum(SPECIALIST_ORDER);

const specialistRolesSchema = z.array(specialistRoleSchema)
  .min(1)
  .max(SPECIALIST_ORDER.length)
  .superRefine((roles, context) => {
    if (new Set(roles).size !== roles.length) {
      context.addIssue({
        code: "custom",
        path: [],
        message: "전문 Agent 역할은 중복될 수 없습니다.",
      });
    }
  })
  .transform((roles) =>
    SPECIALIST_ORDER.filter((role) => roles.includes(role)));

const operationIdSchema = z.string().uuid().toLowerCase();
const displayNameSchema = z.string().trim().min(1).max(160);
const UNSAFE_FROZEN_DISPLAY_NAME = /[\u0000-\u001f\u007f-\u009f\p{Cf}]/u;

export const assistantScheduleCreateWebSchema = z.object({
  operationId: operationIdSchema,
  displayName: displayNameSchema,
  projectId: z.string().uuid(),
  threadId: z.string().uuid(),
  instruction: z.string().min(1).refine(
    (value) => value.trim().length > 0,
    "업무 지시를 입력하세요.",
  ),
  trigger: assistantScheduleTriggerSchema,
  misfirePolicy: z.enum(["skip", "run-once"]).default("skip"),
  specialistRoles: specialistRolesSchema,
}).strict();

const retainBindingSchema = z.object({
  mode: z.literal("retain"),
}).strict();
const refreshBindingSchema = z.object({
  mode: z.literal("refresh"),
  specialistRoles: specialistRolesSchema,
}).strict();

export const assistantScheduleUpdateWebSchema = z.object({
  operationId: operationIdSchema,
  expectedVersion: z.number().int().positive().safe(),
  displayName: displayNameSchema.optional(),
  instruction: z.string().min(1).refine(
    (value) => value.trim().length > 0,
    "교체할 업무 지시를 입력하세요.",
  ).optional(),
  trigger: assistantScheduleTriggerSchema.optional(),
  misfirePolicy: z.enum(["skip", "run-once"]).optional(),
  bindingUpdate: z.discriminatedUnion("mode", [
    retainBindingSchema,
    refreshBindingSchema,
  ]).default({ mode: "retain" }),
}).strict().superRefine((value, context) => {
  if (
    value.displayName === undefined &&
    value.instruction === undefined &&
    value.trigger === undefined &&
    value.misfirePolicy === undefined &&
    value.bindingUpdate.mode === "retain"
  ) {
    context.addIssue({
      code: "custom",
      path: [],
      message: "변경할 예약 업무 값을 입력하세요.",
    });
  }
});

export const assistantScheduleTransitionWebSchema = z.object({
  operationId: operationIdSchema,
  expectedVersion: z.number().int().positive().safe(),
}).strict();

export type AssistantScheduleCreateWebInput = z.infer<
  typeof assistantScheduleCreateWebSchema
>;
export type AssistantScheduleUpdateWebInput = z.infer<
  typeof assistantScheduleUpdateWebSchema
>;
export type AssistantScheduleTransitionWebInput = z.infer<
  typeof assistantScheduleTransitionWebSchema
>;
export type AssistantScheduleSpecialistRole = z.infer<
  typeof specialistRoleSchema
>;

export function encodeAssistantScheduleInstruction(instruction: string) {
  const bytes = new TextEncoder().encode(instruction);
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (
    bytes.byteLength < 1 ||
    bytes.byteLength > MAX_INSTRUCTION_BYTES ||
    decoded !== instruction
  ) {
    bytes.fill(0);
    throw new z.ZodError([{
      code: "custom",
      path: ["instruction"],
      message: "업무 지시는 올바른 UTF-8 기준 1 MiB 이하여야 합니다.",
    }]);
  }
  return bytes;
}

export function assistantScheduleId(operationId: string) {
  return `schedule:web:${operationId}`;
}

export function assistantScheduleIdempotencyKey(
  action:
    | "create"
    | "update"
    | "activate"
    | "pause"
    | "archive"
    | "restore",
  operationId: string,
) {
  return `assistant-schedule-${action}:web:${operationId}`;
}

export function assistantScheduleCreateIntentHash(
  input: Omit<AssistantScheduleCreateWebInput, "instruction">,
  instructionSha256: string,
) {
  return payloadHash({
    schemaVersion: 1,
    action: "create",
    ...input,
    instructionSha256,
  });
}

export function assistantScheduleUpdateIntentHash(
  scheduleId: string,
  input: Omit<AssistantScheduleUpdateWebInput, "instruction">,
  instructionSha256?: string,
) {
  return payloadHash({
    schemaVersion: 1,
    action: "update",
    scheduleId,
    ...input,
    instruction: instructionSha256
      ? { kind: "replace", sha256: instructionSha256 }
      : { kind: "preserve" },
  });
}

export function sha256Bytes(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

interface CompositionDependencies {
  runtime: Pick<AriRuntime, "store" | "resolveAgentModelSelection">;
  client: Pick<AgentHostClient, "getAgentPackage">;
  now: () => string;
}

interface ScopeCommitmentDependencies {
  runtime: Pick<AriRuntime, "store">;
  client: Pick<AgentHostClient, "getAssistantScheduleScopeStatus">;
}

export async function captureAssistantScheduleComposition(
  input: {
    operationId: string;
    projectId: string;
    threadId: string;
    specialistRoles: AssistantScheduleSpecialistRole[];
  },
  dependencies: CompositionDependencies = {
    runtime: ariRuntime,
    client: requireAgentHostClient(),
    now: () => new Date().toISOString(),
  },
): Promise<AssistantScheduleComposition> {
  const [project, thread] = await Promise.all([
    dependencies.runtime.store.getProject(input.projectId),
    dependencies.runtime.store.getThread(input.threadId),
  ]);
  if (!project) throw new StoreNotFoundError("Project", input.projectId);
  if (!thread) throw new StoreNotFoundError("Thread", input.threadId);
  // Scheduled Work must never bind to a conversation that the startup
  // retention pass may remove. Check both flags from the same Thread snapshot:
  // legacy/corrupt data can retain expiresAt even when temporary is false.
  if (thread.temporary || thread.expiresAt !== undefined) {
    throw new StoreConflictError(
      "예약 업무는 임시 또는 만료 예정인 대화에 연결할 수 없습니다.",
    );
  }
  if (
    project.status !== "active" ||
    thread.status !== "active" ||
    thread.mode !== "work" ||
    thread.projectId !== project.id
  ) {
    throw new StoreConflictError(
      "예약 업무는 같은 활성 프로젝트의 Work 대화에만 연결할 수 있습니다.",
    );
  }

  // Capture one immutable Registry view for every public identity label. The
  // resolver may only select IDs/revisions that exist in this exact view;
  // current Registry names must never be joined onto an old Schedule later.
  const registry = await dependencies.runtime.store.registrySnapshot();
  const roles: Role[] = ["main", ...input.specialistRoles, "verifier"];
  const selections = await Promise.all(roles.map(async (role) => ({
    role,
    selection: await dependencies.runtime.resolveAgentModelSelection(role, {
      mode: "work",
      sensitivity: project.sensitivity,
      projectId: project.id,
    }),
  })));
  if (selections.some(({ selection }) => !selection?.packageBinding)) {
    throw new StoreConflictError(
      "예약 업무에 필요한 평가 완료 Agent 패키지와 모델 구성을 찾을 수 없습니다.",
    );
  }

  const capturedAssignments = await Promise.all(selections.map(async ({
    role,
    selection: candidate,
  }) => {
    const selection = candidate as ResolvedAgentModelSelection & {
      packageBinding: NonNullable<ResolvedAgentModelSelection["packageBinding"]>;
    };
    const publicIdentity = freezePublicIdentity(
      role,
      selection,
      registry,
    );
    const catalog = (await dependencies.client.getAgentPackage(
      selection.packageBinding.packageId,
    )).catalog;
    const version = catalog?.versions.find((item) =>
      item.digestSha256 === selection.packageBinding.digestSha256 &&
      item.agentDefinitionId === selection.agentDefinitionId &&
      item.agentDefinitionRevision === selection.agentDefinitionRevision &&
      item.status === "published" &&
      item.evaluation.status === "passed");
    if (!catalog || !version) {
      throw new StoreConflictError(
        "예약 업무 Agent 패키지의 평가·게시 상태를 고정할 수 없습니다.",
      );
    }
    return {
      binding: {
        role,
        agentDefinitionId: selection.agentDefinitionId,
        agentDefinitionRevision: selection.agentDefinitionRevision,
        packageId: selection.packageBinding.packageId,
        packageCatalogVersion: catalog.catalogVersion,
        packageDigestSha256: selection.packageBinding.digestSha256,
        providerConnectionId: selection.ownerProfileId,
        providerConnectionRevision: selection.ownerProfileRevision,
        modelProfileId: selection.modelProfileId,
        modelProfileRevision: selection.modelProfileRevision,
        ...(selection.runtimeProfileId
          ? {
              runtimeProfileId: selection.runtimeProfileId,
              runtimeProfileRevision: selection.runtimeProfileRevision!,
            }
          : {}),
        reasoningEffort: selection.reasoningEffort,
        permissionPolicyId: selection.permissionPolicyId,
        permissionPolicyHash: scheduledBindingPermissionPolicyHash({
          ...selection,
          packageBinding: selection.packageBinding,
        }),
      },
      publicIdentity,
    };
  }));

  const composition = assistantScheduleCompositionSchema.parse({
    schemaVersion: 3,
    snapshotId: `snapshot:schedule:${input.operationId}`,
    policySnapshotHash: "0".repeat(64),
    routingPolicy: "balanced",
    sensitivity: project.sensitivity,
    assignments: capturedAssignments.map((item) => item.binding),
    publicIdentitySnapshot: {
      schemaVersion: 1,
      assignments: capturedAssignments.map((item) => item.publicIdentity),
    },
    capturedAt: dependencies.now(),
  });
  composition.policySnapshotHash =
    assistantSchedulePolicySnapshotHash(composition);
  return assistantScheduleCompositionSchema.parse(composition);
}

function freezePublicIdentity(
  role: Role,
  selection: ResolvedAgentModelSelection,
  registry: RegistryCollections,
) {
  const agent = registry.agentDefinitions.find((item) =>
    item.id === selection.agentDefinitionId &&
    item.revision === selection.agentDefinitionRevision);
  const model = registry.modelProfiles.find((item) =>
    item.id === selection.modelProfileId &&
    item.revision === selection.modelProfileRevision);
  if (!agent || !model) throwRegistryCompositionDrift();

  if (selection.runtimeProfileId) {
    const runtimeRevision = selection.runtimeProfileRevision;
    const runtime = registry.runtimeProfiles.find((item) =>
      item.id === selection.runtimeProfileId &&
      item.revision === runtimeRevision);
    if (
      runtimeRevision === undefined ||
      !runtime ||
      selection.ownerProfileId !== selection.runtimeProfileId ||
      selection.ownerProfileRevision !== runtimeRevision ||
      model.runtimeProfileId !== runtime.id ||
      model.providerConnectionId !== undefined
    ) {
      throwRegistryCompositionDrift();
    }
    return {
      role,
      agentDisplayName: frozenDisplayName(agent.displayName),
      ownerKind: "runtime" as const,
      ownerDisplayName: frozenDisplayName(runtime.displayName),
      modelDisplayName: frozenDisplayName(model.displayName),
    };
  }

  const provider = registry.providerConnections.find((item) =>
    item.id === selection.ownerProfileId &&
    item.revision === selection.ownerProfileRevision);
  if (
    selection.runtimeProfileRevision !== undefined ||
    !provider ||
    model.providerConnectionId !== provider.id ||
    model.runtimeProfileId !== undefined
  ) {
    throwRegistryCompositionDrift();
  }
  return {
    role,
    agentDisplayName: frozenDisplayName(agent.displayName),
    ownerKind: "provider" as const,
    ownerDisplayName: frozenDisplayName(provider.displayName),
    modelDisplayName: frozenDisplayName(model.displayName),
  };
}

function frozenDisplayName(value: string) {
  if (
    value !== value.trim() ||
    value.length < 1 ||
    value.length > 160 ||
    UNSAFE_FROZEN_DISPLAY_NAME.test(value)
  ) {
    throwRegistryCompositionDrift();
  }
  return value;
}

function throwRegistryCompositionDrift(): never {
  throw new StoreConflictError(
    "예약 업무 Agent 구성을 고정하는 동안 Registry가 변경되었거나 표시 이름이 유효하지 않습니다. 다시 시도하세요.",
  );
}

export async function captureAssistantScheduleScopeCommitment(
  input: {
    projectId: string;
    threadId: string;
  },
  dependencies: ScopeCommitmentDependencies = {
    runtime: ariRuntime,
    client: requireAgentHostClient(),
  },
): Promise<AssistantScheduleScopeCommitment> {
  const snapshot = await dependencies.runtime.store.snapshot();
  const scope = scheduledScopeSnapshot(
    snapshot,
    input.projectId,
    input.threadId,
  );
  return captureScopeCommitmentForSnapshot(input, scope, dependencies.client);
}

async function captureScopeCommitmentForSnapshot(
  input: { projectId: string; threadId: string },
  scope: ReturnType<typeof scheduledScopeSnapshot>,
  client: ScopeCommitmentDependencies["client"],
): Promise<AssistantScheduleScopeCommitment> {
  const [projectStatus, threadStatus] = await Promise.all([
    client.getAssistantScheduleScopeStatus({
      scopeKind: "project",
      projectId: input.projectId,
    }),
    client.getAssistantScheduleScopeStatus({
      scopeKind: "thread",
      threadId: input.threadId,
    }),
  ]);
  const projectVersion = assertHostScopeMatches({
    scope: projectStatus.scope,
    scopeKind: "project",
    scopeId: input.projectId,
    eligibilityHash: scope.project.eligibilityHash,
  });
  const threadVersion = assertHostScopeMatches({
    scope: threadStatus.scope,
    scopeKind: "thread",
    scopeId: input.threadId,
    eligibilityHash: scope.thread.eligibilityHash,
    projectId: input.projectId,
  });
  return {
    project: {
      version: projectVersion,
      eligibilityHash: scope.project.eligibilityHash,
    },
    thread: {
      version: threadVersion,
      eligibilityHash: scope.thread.eligibilityHash,
      projectId: input.projectId,
    },
  };
}

export async function captureAssistantScheduleCompositionAndScope(
  input: {
    operationId: string;
    projectId: string;
    threadId: string;
    specialistRoles: AssistantScheduleSpecialistRole[];
  },
  dependencies: CompositionDependencies & ScopeCommitmentDependencies = {
    runtime: ariRuntime,
    client: requireAgentHostClient(),
    now: () => new Date().toISOString(),
  },
) {
  const before = scheduledScopeSnapshot(
    await dependencies.runtime.store.snapshot(),
    input.projectId,
    input.threadId,
  );
  const composition = await captureAssistantScheduleComposition(
    input,
    dependencies,
  );
  const after = scheduledScopeSnapshot(
    await dependencies.runtime.store.snapshot(),
    input.projectId,
    input.threadId,
  );
  if (
    before.project.eligibilityHash !== after.project.eligibilityHash ||
    before.project.storeUpdatedAt !== after.project.storeUpdatedAt ||
    before.thread.eligibilityHash !== after.thread.eligibilityHash ||
    before.thread.storeUpdatedAt !== after.thread.storeUpdatedAt
  ) {
    throw new StoreConflictError(
      "예약 업무 구성을 고정하는 동안 Project 또는 대화가 변경되었습니다. 다시 시도하세요.",
    );
  }
  const scopeCommitment = await captureScopeCommitmentForSnapshot(
    input,
    after,
    dependencies.client,
  );
  return { composition, scopeCommitment };
}

function scheduledScopeSnapshot(
  snapshot: AriStoreData,
  projectId: string,
  threadId: string,
) {
  const project = snapshot.projects.find((item) => item.id === projectId);
  const thread = snapshot.threads.find((item) => item.id === threadId);
  if (!project) throw new StoreNotFoundError("Project", projectId);
  if (!thread) throw new StoreNotFoundError("Thread", threadId);
  assertScheduledScopeEligible(project, thread);
  return {
    project: projectAssistantScheduleEligibility(
      project,
      snapshot.workspaceBindings,
    ),
    thread: threadAssistantScheduleEligibility(thread),
  };
}

function assertScheduledScopeEligible(project: Project, thread: Thread) {
  if (thread.temporary || thread.expiresAt !== undefined) {
    throw new StoreConflictError(
      "예약 업무는 임시 또는 만료 예정인 대화에 연결할 수 없습니다.",
    );
  }
  if (
    project.status !== "active" ||
    thread.status !== "active" ||
    thread.mode !== "work" ||
    thread.projectId !== project.id
  ) {
    throw new StoreConflictError(
      "예약 업무는 같은 활성 프로젝트의 Work 대화에만 연결할 수 있습니다.",
    );
  }
}

function assertHostScopeMatches(input: {
  scope: Awaited<ReturnType<
    AgentHostClient["getAssistantScheduleScopeStatus"]
  >>["scope"];
  scopeKind: "project" | "thread";
  scopeId: string;
  eligibilityHash: string;
  projectId?: string;
}) {
  if (!input.scope) return 0;
  if (
    input.scope.scopeKind !== input.scopeKind ||
    input.scope.scopeId !== input.scopeId ||
    input.scope.state !== "active" ||
    !input.scope.eligible ||
    input.scope.eligibilityHash !== input.eligibilityHash ||
    (input.scopeKind === "thread" &&
      input.scope.projectId !== input.projectId)
  ) {
    throw new StoreConflictError(
      "예약 업무의 Project 또는 대화 수명주기 상태가 변경되었습니다. 다시 확인하세요.",
    );
  }
  return input.scope.version;
}
