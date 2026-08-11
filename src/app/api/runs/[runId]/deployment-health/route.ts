import { createHash } from "node:crypto";

import { NextResponse } from "next/server";

import { deploymentHealthAttestationSchema } from "@/agent-host/tools/deployment-health-attestation";
import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  DEPLOYMENT_HEALTH_OPERATION,
  DEPLOYMENT_HEALTH_TOOL_ID,
} from "@/server/deployment-health-control";
import { deploymentHealthHistorySchema } from "@/server/deployment-health-history";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreNotFoundError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { runId } = await context.params;
    if (!await ariRuntime.store.getRun(runId)) {
      throw new StoreNotFoundError("Run", runId);
    }
    const host = requireAgentHostClient();
    const { invocations } = await host.listManagedToolInvocations(runId);
    const executions = await Promise.all(invocations
      .filter((item) =>
        item.toolId === DEPLOYMENT_HEALTH_TOOL_ID &&
        item.operation === DEPLOYMENT_HEALTH_OPERATION)
      .slice(-100)
      .reverse()
      .map(async (invocation) => {
        const base = {
          invocationId: invocation.invocationId,
          version: invocation.version,
          state: invocation.state,
          approved: Boolean(invocation.approvalId),
          ...(invocation.usageSource
            ? { usageSource: invocation.usageSource }
            : {}),
          ...(invocation.failureCode
            ? { failureCode: invocation.failureCode }
            : {}),
          createdAt: invocation.createdAt,
          updatedAt: invocation.updatedAt,
        };
        if (
          invocation.state !== "completed" ||
          !invocation.resultHashSha256
        ) return base;
        try {
          const result = await host.getManagedToolInvocationResult(
            invocation.invocationId,
            invocation.resultHashSha256,
          );
          const bytes = Buffer.from(result.contentBase64, "base64");
          try {
            if (
              result.invocationId !== invocation.invocationId ||
              result.sha256 !== invocation.resultHashSha256 ||
              result.byteCount !== bytes.byteLength ||
              createHash("sha256").update(bytes).digest("hex") !== result.sha256
            ) throw new Error("Attestation artifact integrity mismatch.");
            const attestation = deploymentHealthAttestationSchema.parse(
              JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
            );
            if (
              attestation.invocation.invocationId !== invocation.invocationId ||
              attestation.invocation.runId !== runId
            ) throw new Error("Attestation provenance mismatch.");
            return {
              ...base,
              phase: attestation.phase,
              status: attestation.status,
              commitSha: attestation.commitSha,
              commitment: attestation.commitment.value,
              checks: attestation.checks,
              bundleId: attestation.runner.bundleId,
              bundleManifestHash: attestation.runner.bundleManifestHash,
            };
          } finally {
            bytes.fill(0);
          }
        } catch {
          return { ...base, status: "invalid" as const };
        }
      }));
    return NextResponse.json(
      deploymentHealthHistorySchema.parse({
        schemaVersion: 1,
        runId,
        executions,
      }),
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
