import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { toPublicRun } from "@/server/public-projection";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const maxDuration = 300;

const approvalSchema = z.object({
  approved: z.boolean().default(true),
  feedback: z.string().trim().max(4_000).optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    await ariRuntime.initialize();
    const [{ runId }, input] = await Promise.all([
      context.params,
      request.json().then((body) => approvalSchema.parse(body)),
    ]);
    const run = input.approved
      ? await ariRuntime.startApprovedRun(runId, input.feedback)
      : await ariRuntime.rejectRun(runId, input.feedback);
    return NextResponse.json(
      { run: toPublicRun(run) },
      { status: input.approved ? 202 : 200 },
    );
  } catch (error) {
    return apiError(error);
  }
}
