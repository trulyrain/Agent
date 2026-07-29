import { NextResponse } from "next/server";

import {
  TERMINAL_SESSION_PROTOCOL_VERSION,
  terminalSessionCreateParamsSchema,
} from "@/agent-host/terminal/terminal-protocol";
import type { SafeTerminalLaunchSpec } from "@/agent-host/terminal/terminal-supervisor";
import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  assertTerminalProject,
  assertTerminalSessionProjectBinding,
  assertTerminalWorkspaceBinding,
} from "@/server/agent-host/terminal-access";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createBodySchema = terminalSessionCreateParamsSchema.omit({
  protocolVersion: true,
  projectId: true,
  workspaceBindingRevision: true,
});

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    const { projectId } = await context.params;
    const url = new URL(request.url);
    const limitValue = url.searchParams.get("limit");
    const limit =
      limitValue === null || limitValue.trim() === ""
        ? 100
        : Number(limitValue);
    await ariRuntime.initialize();
    const snapshot = await ariRuntime.store.snapshot();
    assertTerminalProject(snapshot, projectId);
    const result = await requireAgentHostClient().listTerminalSessions(
      projectId,
      limit,
    );
    for (const session of result.sessions) {
      assertTerminalSessionProjectBinding(
        snapshot,
        projectId,
        session,
        { requireReady: false },
      );
    }
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiError(error);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    const [{ projectId }, body] = await Promise.all([
      context.params,
      request.json().then((value) => createBodySchema.parse(value)),
    ]);
    await ariRuntime.initialize();
    const snapshot = await ariRuntime.store.snapshot();
    assertTerminalProject(snapshot, projectId);
    const binding = assertTerminalWorkspaceBinding(
      snapshot,
      projectId,
      body.workspaceBindingId,
      { requireReady: true },
    );
    const launch: SafeTerminalLaunchSpec = {
      terminalSessionId: body.terminalSessionId,
      generation: 1,
      projectId,
      workspaceBindingId: body.workspaceBindingId,
      workspaceBindingRevision: binding.revision,
      shellProfileId: body.shellProfileId,
      relativeCwd: body.relativeCwd,
      dimensions: body.dimensions,
    };
    const client = requireAgentHostClient();
    await client.stageTerminalWorkspace(launch, binding.rootPath);
    const result = await client.createTerminalSession({
      ...body,
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      projectId,
      workspaceBindingRevision: binding.revision,
    });
    if (!result.created) {
      await client.discardTerminalStage({
        schemaVersion: 1,
        launch,
      });
    }
    assertTerminalSessionProjectBinding(
      snapshot,
      projectId,
      result.session,
      { requireReady: true },
    );
    if (
      result.session.terminalSessionId !== body.terminalSessionId ||
      result.session.workspaceBindingId !== body.workspaceBindingId ||
      result.session.workspaceBindingRevision !== binding.revision
    ) {
      throw new StoreConflictError(
        "Agent Host returned a different terminal session binding.",
      );
    }
    return NextResponse.json(result, {
      status: result.created ? 201 : 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiError(error);
  }
}
