import { NextResponse } from "next/server";
import { z } from "zod";

import { ManagedToolOrchestrator } from "@/server/agent-host/managed-tool-orchestrator";
import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  createDeploymentHealthDispatch,
  DEPLOYMENT_HEALTH_OPERATION,
  DEPLOYMENT_HEALTH_TOOL_ID,
  readDeploymentCommitSha,
} from "@/server/deployment-health-control";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError, StoreNotFoundError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const prepareSchema = z.object({
  phase: z.enum(["pre-deploy", "post-deploy"]),
}).strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const [{ runId }, input] = await Promise.all([
      context.params,
      request.json().then((value) => prepareSchema.parse(value)),
    ]);
    const run = await ariRuntime.store.getRun(runId);
    if (!run) throw new StoreNotFoundError("Run", runId);
    const [tasks, expectedCommitSha] = await Promise.all([
      ariRuntime.store.listRunTasks(runId),
      readDeploymentCommitSha(),
    ]);
    const dispatch = createDeploymentHealthDispatch({
      run,
      tasks,
      phase: input.phase,
      expectedCommitSha,
    });
    const host = requireAgentHostClient();
    const invocation = await new ManagedToolOrchestrator(host).dispatch({
      invocationId: dispatch.invocationId,
      idempotencyKey: `deployment-health:${dispatch.invocationId}`,
      toolId: DEPLOYMENT_HEALTH_TOOL_ID,
      operation: DEPLOYMENT_HEALTH_OPERATION,
      arguments: dispatch.arguments,
      provenance: dispatch.provenance,
      timestamp: new Date().toISOString(),
    });
    if (
      invocation.state !== "awaiting-approval" ||
      invocation.risk !== "R2" ||
      !invocation.approvalPayloadHashSha256
    ) {
      throw new StoreConflictError(
        "배포 health runner가 exact R2 승인 경계로 구성되지 않았습니다.",
      );
    }
    return NextResponse.json({
      schemaVersion: 1,
      kind: "deployment-health-approval",
      runId: run.id,
      phase: input.phase,
      expectedCommitSha,
      invocation: {
        invocationId: invocation.invocationId,
        version: invocation.version,
        state: invocation.state,
        toolId: invocation.toolId,
        operation: invocation.operation,
      },
      approval: {
        risk: "R2",
        required: true,
        payloadHash: invocation.approvalPayloadHashSha256,
        confirmation: "approve-exact-r2-health",
      },
    }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
