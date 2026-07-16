import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";
import { createWorkspaceBackend } from "@/server/workspaces/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const paramsSchema = z.object({ workspaceId: z.string().trim().min(1).max(200) });
const querySchema = z.object({ path: z.string().max(4096).default(""), cursor: z.coerce.number().int().min(0).optional() });

export async function GET(request: Request, context: { params: Promise<{ workspaceId: string }> }) {
  try {
    await ariRuntime.initialize();
    const { workspaceId } = paramsSchema.parse(await context.params);
    const query = querySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
    const tree = await createWorkspaceBackend(ariRuntime.store).tree(workspaceId, query.path, query.cursor);
    return NextResponse.json(tree, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
