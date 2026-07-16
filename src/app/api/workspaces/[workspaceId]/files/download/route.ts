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
    const file = await createWorkspaceBackend(ariRuntime.store).download(workspaceId, query.path);
    return new Response(Buffer.from(file.bytes), {
      headers: {
        "cache-control": "no-store",
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.metadata.name)}`,
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    return apiError(error);
  }
}
