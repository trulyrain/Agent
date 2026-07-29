import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { toPublicProject } from "@/server/public-projection";
import { ariRuntime, resolveSensitivity } from "@/server/runtime";
import { createWorkspaceBackend } from "@/server/workspaces/backend";

export const runtime = "nodejs";

const createProjectSchema = z.object({
  name: z.string().trim().min(1, "프로젝트 이름을 입력하세요.").max(80),
  description: z.string().trim().max(500).optional(),
  instructions: z.string().trim().max(10_000).optional(),
  sensitivity: z.string().optional(),
  workspace: z.literal("managed").optional(),
}).strict();

export async function POST(request: Request) {
  try {
    await ariRuntime.initialize();
    const input = createProjectSchema.parse(await request.json());
    const project = await ariRuntime.store.createProject({
      name: input.name,
      description: input.description,
      instructions: input.instructions,
      sensitivity: resolveSensitivity(input.sensitivity),
    });
    let workspace;
    if (input.workspace === "managed") {
      try {
        workspace = await createWorkspaceBackend(ariRuntime.store).bindProject({
          projectId: project.id,
          kind: "managed",
        });
      } catch (error) {
        await ariRuntime.store.deleteProject(project.id).catch(() => undefined);
        throw error;
      }
    }
    return NextResponse.json(
      { project: toPublicProject(project), ...(workspace ? { workspace } : {}) },
      { status: 201 },
    );
  } catch (error) {
    return apiError(error);
  }
}
