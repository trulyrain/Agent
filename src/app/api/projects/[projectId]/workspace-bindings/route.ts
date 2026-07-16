import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";
import { createWorkspaceBackend } from "@/server/workspaces/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const paramsSchema = z.object({ projectId: z.string().uuid() });
const bindingSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("managed"), replace: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal("linked-folder"), linkedRoot: z.string().trim().min(1).max(4096), replace: z.boolean().optional() }).strict(),
]);

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    await ariRuntime.initialize();
    const { projectId } = paramsSchema.parse(await context.params);
    const input = bindingSchema.parse(await request.json());
    const workspace = await createWorkspaceBackend(ariRuntime.store).bindProject({ projectId, ...input });
    return NextResponse.json({ workspace }, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
