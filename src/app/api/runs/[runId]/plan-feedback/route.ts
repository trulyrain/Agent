import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { toPublicRun } from "@/server/public-projection";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const maxDuration = 300;

const feedbackSchema = z.object({
  action: z.enum(["revise", "reject"]),
  feedback: z.string().trim().min(1, "수정 또는 거절 사유를 입력하세요.").max(4_000),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    await ariRuntime.initialize();
    const [{ runId }, input] = await Promise.all([
      context.params,
      request.json().then((body) => feedbackSchema.parse(body)),
    ]);
    const run =
      input.action === "revise"
        ? await ariRuntime.reviseRun(runId, input.feedback)
        : await ariRuntime.rejectRun(runId, input.feedback);
    return NextResponse.json(
      { run: toPublicRun(run) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
