import { createHash } from "node:crypto";

import { payloadHash } from "@/agent-host/canonical";
import { assistantSchedulePolicySnapshotHash } from "@/agent-host/schedules/assistant-schedule-policy";
import {
  assistantScheduleCompositionSchema,
  assistantScheduleTriggerSchema,
  type AssistantScheduleComposition,
} from "@/agent-host/schedules/assistant-schedule-protocol";
import type { Role } from "@/core/types";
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
import { z } from "zod";

const MAX_INSTRUCTION_BYTES = 1024 * 1024;
const SPECIALIST_ORDER = ["researcher", "coder", "analyst"] as const;
const specialistRoleSchema = z.enum(SPECIALIST_ORDER);

const specialistRolesSchema = z.array(specialistRoleSchema)
  .min(1)
  .max(3)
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
  action: "create" | "update" | "activate" | "pause" | "archive",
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
    project.sensitivity !== "internal" ||
    thread.status !== "active" ||
    thread.mode !== "work" ||
    thread.projectId !== project.id
  ) {
    throw new StoreConflictError(
      "예약 업무는 같은 활성 프로젝트의 internal 등급 Work 대화에만 연결할 수 있습니다.",
    );
  }

  const roles: Role[] = ["main", ...input.specialistRoles, "verifier"];
  const selections = await Promise.all(roles.map(async (role) => ({
    role,
    selection: await dependencies.runtime.resolveAgentModelSelection(role, {
      mode: "work",
      sensitivity: "internal",
      projectId: project.id,
    }),
  })));
  if (selections.some(({ selection }) => !selection?.packageBinding)) {
    throw new StoreConflictError(
      "예약 업무에 필요한 평가 완료 Agent 패키지와 모델 구성을 찾을 수 없습니다.",
    );
  }

  const assignments = await Promise.all(selections.map(async ({
    role,
    selection: candidate,
  }) => {
    const selection = candidate as ResolvedAgentModelSelection & {
      packageBinding: NonNullable<ResolvedAgentModelSelection["packageBinding"]>;
    };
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
    };
  }));

  const composition = assistantScheduleCompositionSchema.parse({
    schemaVersion: 1,
    snapshotId: `snapshot:schedule:${input.operationId}`,
    policySnapshotHash: "0".repeat(64),
    routingPolicy: "balanced",
    assignments,
    capturedAt: dependencies.now(),
  });
  composition.policySnapshotHash =
    assistantSchedulePolicySnapshotHash(composition);
  return assistantScheduleCompositionSchema.parse(composition);
}
