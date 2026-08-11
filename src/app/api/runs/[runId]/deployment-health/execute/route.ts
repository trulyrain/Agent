import { randomUUID } from "node:crypto";

import { NextResponse } from "next/server";
import { z } from "zod";

import { canonicalJson, payloadHash } from "@/agent-host/canonical";
import { deploymentHealthAttestationSchema } from "@/agent-host/tools/deployment-health-attestation";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { ManagedToolOrchestrator } from "@/server/agent-host/managed-tool-orchestrator";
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
export const maxDuration = 300;

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().trim().min(2).max(160)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const executeSchema = z.object({
  phase: z.enum(["pre-deploy", "post-deploy"]),
  invocationId: id,
  expectedVersion: z.number().int().positive().safe(),
  approvedPayloadHash: hash,
  confirmation: z.literal("approve-exact-r2-health"),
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
      request.json().then((value) => executeSchema.parse(value)),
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
    const current = (await host.getManagedToolInvocation(input.invocationId))
      .invocation;
    const serialized = canonicalJson(dispatch.arguments);
    if (
      !current ||
      current.invocationId !== dispatch.invocationId ||
      current.version !== input.expectedVersion ||
      current.state !== "awaiting-approval" ||
      current.toolId !== DEPLOYMENT_HEALTH_TOOL_ID ||
      current.operation !== DEPLOYMENT_HEALTH_OPERATION ||
      current.risk !== "R2" ||
      current.approvalPayloadHashSha256 !== input.approvedPayloadHash ||
      current.inputHashSha256 !== payloadHash(dispatch.arguments) ||
      current.inputByteCount !== Buffer.byteLength(serialized, "utf8") ||
      payloadHash(current.provenance) !== payloadHash(dispatch.provenance)
    ) {
      throw new StoreConflictError(
        "승인이 현재 exact R2 배포 health invocation과 일치하지 않습니다.",
      );
    }
    const orchestrator = new ManagedToolOrchestrator(host);
    const completed = await orchestrator.approveAndExecute({
      invocation: current,
      approvalId: `health-approval:${randomUUID()}`,
      approvalPayloadHashSha256: input.approvedPayloadHash,
      arguments: dispatch.arguments,
      idempotencyKey: `deployment-health-execute:${current.invocationId}`,
      timestamp: new Date().toISOString(),
    });
    const result = await orchestrator.result(completed);
    const attestation = deploymentHealthAttestationSchema.parse(
      JSON.parse(result.text),
    );
    if (
      attestation.invocation.invocationId !== completed.invocationId ||
      attestation.invocation.runId !== run.id ||
      attestation.phase !== input.phase ||
      attestation.commitSha !== expectedCommitSha ||
      completed.resultHashSha256 !== result.sha256
    ) {
      throw new StoreConflictError(
        "배포 health attestation의 영속 provenance가 일치하지 않습니다.",
      );
    }
    return NextResponse.json({
      schemaVersion: 1,
      kind: "deployment-health-attestation",
      runId: run.id,
      invocation: {
        invocationId: completed.invocationId,
        version: completed.version,
        state: completed.state,
      },
      attestation,
      usageTelemetry: completed.usageSource ?? "unavailable",
    }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
