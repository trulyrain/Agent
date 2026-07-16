import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";
import { createWorkspaceBackend } from "@/server/workspaces/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z.object({ projectId: z.string().uuid().optional() });

export async function GET(request: Request) {
  try {
    await ariRuntime.initialize();
    const query = querySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
    const workspaces = await createWorkspaceBackend(ariRuntime.store).list(query.projectId);
    return NextResponse.json({ workspaces }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
