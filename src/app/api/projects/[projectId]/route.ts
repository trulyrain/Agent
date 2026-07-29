import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { toPublicProject } from "@/server/public-projection";
import { ariRuntime, resolveSensitivity } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const projectPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(500).optional(),
    instructions: z.string().trim().max(10_000).optional(),
    sensitivity: z.enum(["public", "internal", "confidential"]).optional(),
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "변경할 Project 값을 입력하세요.");

export async function PATCH(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  try {
    await ariRuntime.initialize();
    const [{ projectId }, input] = await Promise.all([
      context.params,
      request.json().then((body) => projectPatchSchema.parse(body)),
    ]);
    const project = await ariRuntime.store.updateProject(projectId, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
      ...(input.sensitivity !== undefined ? { sensitivity: resolveSensitivity(input.sensitivity) } : {}),
      ...(input.archived !== undefined ? { status: input.archived ? "archived" : "active" } : {}),
      ...(input.pinned !== undefined
        ? { pinnedAt: input.pinned ? new Date().toISOString() : undefined }
        : {}),
    });
    return NextResponse.json(
      { project: toPublicProject(project) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  try {
    await ariRuntime.initialize();
    const { projectId } = await context.params;
    await ariRuntime.store.deleteProject(projectId);
    return new NextResponse(null, { status: 204, headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
