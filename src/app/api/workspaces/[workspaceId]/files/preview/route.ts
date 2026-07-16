import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";
import { createWorkspaceBackend } from "@/server/workspaces/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const paramsSchema = z.object({ workspaceId: z.string().trim().min(1).max(200) });
const querySchema = z.object({ path: z.string().min(1).max(4096) });

export async function GET(request: Request, context: { params: Promise<{ workspaceId: string }> }) {
  try {
    await ariRuntime.initialize();
    const { workspaceId } = paramsSchema.parse(await context.params);
    const query = querySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
    const preview = await createWorkspaceBackend(ariRuntime.store).preview(workspaceId, query.path);
    if (preview.type === "structured") {
      return NextResponse.json(preview, { headers: { "cache-control": "no-store" } });
    }
    return new Response(Buffer.from(preview.bytes), {
      headers: {
        "cache-control": "no-store",
        "content-type": preview.metadata.mime,
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(preview.metadata.name)}`,
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      },
    });
  } catch (error) {
    return apiError(error);
  }
}
