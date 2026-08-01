import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { authorizeRemoteApiRequest } from "@/server/remote-request-authorization";
import { toRemoteRunSummary } from "@/server/remote-public-projection";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const maxDuration = 300;

const inputSchema = z
  .object({
    approved: z.boolean(),
    feedback: z.string().trim().max(4_000).optional(),
    confirmation: z.literal("resolve-r1-work-plan"),
  })
  .strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    await authorizeRemoteApiRequest(request, "approval.r1.resolve");
    const [{ runId }, input] = await Promise.all([
      context.params,
      request.json().then((body) => inputSchema.parse(body)),
    ]);
    const run = input.approved
      ? await ariRuntime.startApprovedRun(runId, input.feedback)
      : await ariRuntime.rejectRun(runId, input.feedback);
    return NextResponse.json(
      { remoteRun: toRemoteRunSummary(run) },
      {
        status: input.approved ? 202 : 200,
        headers: { "cache-control": "no-store" },
      },
    );
  } catch (error) {
    return apiError(error);
  }
}
