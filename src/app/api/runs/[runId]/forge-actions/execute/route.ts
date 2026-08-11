import { randomUUID } from "node:crypto";

import { NextResponse } from "next/server";
import { z } from "zod";

import {
  forgePayloadHash,
  forgeRiskLevel,
  forgeWriteActionSchema,
} from "@/agent-host/forge/forge-write-contract";
import { FORGE_HOST_PROTOCOL_VERSION } from "@/agent-host/forge/forge-host-protocol";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { hasVerifiedCompletionAssessment } from "@/server/deployment-proposal";
import {
  hasVerifiedR2ForgeEvidence,
  summarizeDeploymentEvidence,
} from "@/server/deployment-evidence";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import {
  StoreConflictError,
  StoreNotFoundError,
} from "@/server/store";
import { createWorkspaceBackend } from "@/server/workspaces/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const executeSchema = z
  .object({
    actionId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u),
    connectionId: z.string().trim().min(1).max(200),
    connectionRevision: z.number().int().positive().safe(),
    action: forgeWriteActionSchema,
    approvedPayloadHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u),
    approvedEvidenceCommitment: z
      .string()
      .regex(/^[a-f0-9]{64}$/u),
    confirmation: z.literal("approve-exact-r2"),
    idempotencyKey: z
      .string()
      .trim()
      .min(8)
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/u),
    workspaceId: z.string().trim().min(1).max(200).optional(),
    workspaceRevision: z.number().int().positive().safe().optional(),
    repositoryRelativePath: z.string().max(4_096).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const workspaceFields = [
      value.workspaceId,
      value.workspaceRevision,
      value.repositoryRelativePath,
    ];
    if (
      value.action.kind === "push" &&
      workspaceFields.some((field) => field === undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["workspaceId"],
        message:
          "A push requires an exact workspace binding and repository-relative path.",
      });
    }
    if (
      value.action.kind !== "push" &&
      workspaceFields.some((field) => field !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["workspaceId"],
        message:
          "Workspace staging is accepted only for a push action.",
      });
    }
  });

export async function POST(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const [{ runId }, input] = await Promise.all([
      context.params,
      request.json().then((body) => executeSchema.parse(body)),
    ]);
    const run = await ariRuntime.store.getRun(runId);
    if (!run) throw new StoreNotFoundError("Run", runId);
    if (!hasVerifiedCompletionAssessment(run)) {
      throw new StoreConflictError(
        "서버 품질 검증을 통과한 완료 Run만 Forge 변경을 실행할 수 있습니다.",
      );
    }
    const tasks = await ariRuntime.store.listRunTasks(runId);
    if (!hasVerifiedR2ForgeEvidence(tasks)) {
      throw new StoreConflictError(
        "무결성과 구조 검증을 통과한 rollback 및 pre-deploy health 증거가 필요합니다.",
      );
    }
    const deploymentEvidence = summarizeDeploymentEvidence(tasks);
    if (
      !deploymentEvidence.commitment ||
      deploymentEvidence.commitment !== input.approvedEvidenceCommitment
    ) {
      throw new StoreConflictError(
        "승인 이후 배포 증거가 변경되었거나 commitment가 일치하지 않습니다.",
      );
    }
    const payloadHash = forgePayloadHash(input.action);
    if (
      payloadHash !== input.approvedPayloadHash ||
      forgeRiskLevel(input.action) !== "R2" ||
      ["merge", "deploy", "delete"].includes(input.action.kind)
    ) {
      throw new StoreConflictError(
        "승인이 이 exact R2 Forge payload와 일치하지 않습니다.",
      );
    }
    const registry =
      await ariRuntime.store.registrySnapshot();
    const connection = registry.forgeConnections.find(
      (item) =>
        item.id === input.connectionId &&
        item.revision === input.connectionRevision &&
        item.enabled &&
        !item.userDisabled &&
        item.health === "ready" &&
        item.secretConfigured,
    );
    if (!connection) {
      throw new StoreConflictError(
        "승인 이후 Forge 연결이 변경되었거나 사용할 수 없습니다.",
      );
    }
    const approvedAt = new Date();
    const hostClient = requireAgentHostClient();
    if (input.action.kind === "push") {
      const workspaceId = input.workspaceId!;
      const workspaceRevision = input.workspaceRevision!;
      const repositoryRelativePath =
        input.repositoryRelativePath!;
      const claim =
        await createWorkspaceBackend(
          ariRuntime.store,
        ).resolveGitRepositoryWorkspace({
          workspaceId,
          revision: workspaceRevision,
          projectId: run.projectId,
          relativePath: repositoryRelativePath,
        });
      let repositoryPath = claim.takeCanonicalRoot();
      try {
        await hostClient.stageForgeGitPush({
          protocolVersion: 1,
          actionId: input.actionId,
          projectId: run.projectId,
          runId: run.id,
          connectionId: connection.id,
          connectionRevision: connection.revision,
          forgeKind: connection.kind,
          action: input.action,
          repositoryPath,
        });
      } finally {
        repositoryPath = "";
      }
    }
    const result = await hostClient.executeForgeAction({
      protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
      actionId: input.actionId,
      projectId: run.projectId,
      runId: run.id,
      connectionId: connection.id,
      connectionRevision: connection.revision,
      action: input.action,
      approval: {
        approvalId: `approval:${randomUUID()}`,
        actionKind: input.action.kind,
        payloadHash,
        riskLevel: "R2",
        approvedBy: "local-user",
        approvedAt: approvedAt.toISOString(),
        expiresAt: new Date(
          approvedAt.getTime() + 5 * 60_000,
        ).toISOString(),
      },
      idempotencyKey: input.idempotencyKey,
      timestamp: approvedAt.toISOString(),
    });
    return NextResponse.json(
      {
        schemaVersion: 1,
        action: {
          actionId: result.action.actionId,
          runId: result.action.runId,
          connectionId: result.action.connectionId,
          connectionRevision:
            result.action.connectionRevision,
          forgeKind: result.action.forgeKind,
          repositoryExternalId:
            result.action.repositoryExternalId,
          actionKind: result.action.actionKind,
          riskLevel: result.action.riskLevel,
          state: result.action.state,
          version: result.action.version,
          ...(result.action.externalObjectId
            ? {
                externalObjectId:
                  result.action.externalObjectId,
              }
            : {}),
          ...(result.action.failureCode
            ? { failureCode: result.action.failureCode }
            : {}),
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
