import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { resolveProjectTemplateApplication } from "@/server/agent-studio/template-application";
import { apiError } from "@/server/http";
import { toPublicProject, toPublicThread } from "@/server/public-projection";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { createWorkspaceBackend } from "@/server/workspaces/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const applySchema = z.object({
  projectTemplateId: z.string().trim().min(2).max(160),
  projectName: z.string().trim().min(1).max(80),
}).strict();

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = applySchema.parse(await request.json());
    const host = requireAgentHostClient();
    const [{ registry }, { catalogs }] = await Promise.all([
      host.getCustomAgentTemplates(),
      host.listAgentPackages(),
    ]);
    const { projectTemplate, binding } = resolveProjectTemplateApplication(
      registry,
      catalogs,
      input.projectTemplateId,
    );

    const project = await ariRuntime.store.createProject({
      name: input.projectName,
      description: projectTemplate.description,
      instructions: projectTemplate.instructions,
      sensitivity: projectTemplate.sensitivity,
      agentTemplateBinding: binding,
    });
    try {
      const workspace = projectTemplate.managedWorkspace
        ? await createWorkspaceBackend(ariRuntime.store).bindProject({
            projectId: project.id,
            kind: "managed",
          })
        : undefined;
      const thread = await ariRuntime.store.createThread({
        projectId: project.id,
        mode: projectTemplate.defaultMode,
      });
      return NextResponse.json({
        project: toPublicProject(project),
        thread: toPublicThread(thread),
        ...(workspace ? { workspace } : {}),
      }, { status: 201, headers: { "cache-control": "no-store" } });
    } catch (error) {
      await ariRuntime.store.deleteProject(project.id).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    return apiError(error);
  }
}
