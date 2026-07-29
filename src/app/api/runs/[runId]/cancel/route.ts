import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { toPublicRun } from "@/server/public-projection";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";

export async function POST(
  _request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    await ariRuntime.initialize();
    const { runId } = await context.params;
    const run = await ariRuntime.cancelRun(runId);
    return NextResponse.json({ run: toPublicRun(run) }, { status: 202 });
  } catch (error) {
    return apiError(error);
  }
}
