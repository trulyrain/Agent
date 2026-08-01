import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { toPublicRun } from "@/server/public-projection";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const responseSchema = z
  .object({
    gateId: z.string().min(1).max(200),
    requestHash: z.string().regex(/^[a-f0-9]{64}$/u),
    expectedVersion: z.number().int().positive(),
    answer: z.string().trim().min(1).max(4_000),
    confirmation: z.literal("respond-to-work-clarification"),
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
      request.json().then((body) => responseSchema.parse(body)),
    ]);
    const result = await ariRuntime.orchestrator.respondWorkClarification({
      runId,
      gateId: input.gateId,
      requestHash: input.requestHash,
      expectedVersion: input.expectedVersion,
      answer: input.answer,
      signal: request.signal,
    });
    return NextResponse.json(
      { run: toPublicRun(result.run), ...(result.plan ? { plan: result.plan } : {}) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
