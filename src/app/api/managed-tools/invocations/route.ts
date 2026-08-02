import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const runIdSchema = z.string().trim().min(2).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);

export async function GET(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const runId = runIdSchema.parse(new URL(request.url).searchParams.get("runId"));
    const { invocations } = await requireAgentHostClient().listManagedToolInvocations(runId);
    return NextResponse.json(
      {
        invocations: invocations.map((invocation) => ({
          schemaVersion: invocation.schemaVersion,
          invocationId: invocation.invocationId,
          version: invocation.version,
          toolId: invocation.toolId,
          configurationRevision: invocation.configurationRevision,
          runtimeRevision: invocation.runtimeRevision,
          capabilityRegistryRevision: invocation.capabilityRegistryRevision,
          provenance: invocation.provenance,
          operation: invocation.operation,
          risk: invocation.risk,
          approvalRequired: invocation.approvalRequired,
          approved: Boolean(invocation.approvalId),
          state: invocation.state,
          resultByteCount: invocation.resultByteCount,
          resultMediaType: invocation.resultMediaType,
          usageSource: invocation.usageSource,
          requestCount: invocation.requestCount,
          toolCallCount: invocation.toolCallCount,
          failureCode: invocation.failureCode,
          createdAt: invocation.createdAt,
          updatedAt: invocation.updatedAt,
        })),
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
