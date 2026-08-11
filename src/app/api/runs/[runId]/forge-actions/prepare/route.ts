import { NextResponse } from "next/server";
import { z } from "zod";

import {
  forgePayloadHash,
  forgeRiskLevel,
  forgeWriteActionSchema,
} from "@/agent-host/forge/forge-write-contract";
import { apiError } from "@/server/http";
import { hasVerifiedCompletionAssessment } from "@/server/deployment-proposal";
import {
  hasVerifiedR2ForgeEvidence,
  summarizeDeploymentEvidence,
} from "@/server/deployment-evidence";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import {
  StoreConflictError,
  StoreNotFoundError,
} from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const prepareSchema = z
  .object({
    connectionId: z.string().trim().min(1).max(200),
    action: forgeWriteActionSchema,
  })
  .strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const [{ runId }, input] = await Promise.all([
      context.params,
      request.json().then((body) => prepareSchema.parse(body)),
    ]);
    const run = await ariRuntime.store.getRun(runId);
    if (!run) throw new StoreNotFoundError("Run", runId);
    if (!hasVerifiedCompletionAssessment(run)) {
      throw new StoreConflictError(
        "서버 품질 검증을 통과한 완료 Run만 Forge 변경을 준비할 수 있습니다.",
      );
    }
    const tasks = await ariRuntime.store.listRunTasks(runId);
    if (!hasVerifiedR2ForgeEvidence(tasks)) {
      throw new StoreConflictError(
        "무결성과 구조 검증을 통과한 rollback 및 pre-deploy health 증거가 필요합니다.",
      );
    }
    const deploymentEvidence = summarizeDeploymentEvidence(tasks);
    if (!deploymentEvidence.commitment) {
      throw new StoreConflictError("배포 증거 commitment를 생성할 수 없습니다.");
    }
    const registry =
      await ariRuntime.store.registrySnapshot();
    const connection = registry.forgeConnections.find(
      (item) =>
        item.id === input.connectionId &&
        item.enabled &&
        !item.userDisabled &&
        item.health === "ready" &&
        item.secretConfigured,
    );
    if (!connection) {
      throw new StoreConflictError(
        "사용 가능한 Forge 연결을 찾지 못했습니다.",
      );
    }
    const riskLevel = forgeRiskLevel(input.action);
    return NextResponse.json(
      {
        schemaVersion: 1,
        runId: run.id,
        projectId: run.projectId,
        connection: {
          id: connection.id,
          revision: connection.revision,
          kind: connection.kind,
          displayName: connection.displayName,
          baseUrl: connection.baseUrl,
        },
        action: input.action,
        payloadHash: forgePayloadHash(input.action),
        evidenceCommitment: deploymentEvidence.commitment,
        riskLevel,
        executable:
          riskLevel === "R2" &&
          !["merge", "deploy", "delete"].includes(
            input.action.kind,
          ),
        approvalInstruction:
          riskLevel === "R2"
            ? "표시된 exact payload를 확인한 뒤 별도 실행 요청에서 승인하세요."
            : "R3 action은 현재 Web Forge 실행 경로에서 비활성화되어 있습니다.",
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
