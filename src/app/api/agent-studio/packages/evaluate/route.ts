import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const inputSchema = z
  .object({
    packageId: z.string().trim().min(2).max(160),
    digestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    expectedCatalogVersion: z.number().int().positive().safe(),
    idempotencyKey: z.string().trim().min(8).max(160),
  })
  .strict();

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = inputSchema.parse(await request.json());
    const host = requireAgentHostClient();
    const current = (await host.getAgentPackage(input.packageId)).catalog;
    const version = current?.versions.find(
      (item) => item.digestSha256 === input.digestSha256,
    );
    if (!current || !version) throw new StoreConflictError("Agent package 후보를 찾지 못했습니다.");
    if (version.evaluation.status !== "pending") {
      return NextResponse.json(
        { catalog: current, evaluation: version.evaluation, replayed: true },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (current.catalogVersion !== input.expectedCatalogVersion) {
      throw new StoreConflictError("Agent package catalog가 변경되었습니다. 새로고침 후 다시 시도하세요.");
    }
    const report = await ariRuntime.evaluatePackageAgentCandidate({
      packageId: input.packageId,
      digestSha256: input.digestSha256,
    });
    const result = await host.recordAgentPackageEvaluation({
      idempotencyKey: input.idempotencyKey,
      packageId: input.packageId,
      digestSha256: input.digestSha256,
      expectedCatalogVersion: input.expectedCatalogVersion,
      evaluation: {
        status: report.status,
        evaluationId: report.evaluationId,
        resultDigestSha256: report.resultDigestSha256,
        evaluatedAt: report.evaluatedAt,
      },
    });
    return NextResponse.json(
      { catalog: result.catalog, evaluation: report, replayed: result.replayed },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
