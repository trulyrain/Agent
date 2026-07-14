import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError, titleFromMessage } from "@/server/http";
import { ariRuntime, resolveSensitivity } from "@/server/runtime";
import { StoreNotFoundError } from "@/server/store";

export const runtime = "nodejs";
export const maxDuration = 300;

const messageSchema = z.object({
  content: z.string().trim().min(1, "메시지를 입력하세요.").max(100_000),
  sensitivity: z.string().optional(),
  preferredProvider: z.string().max(60).optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ threadId: string }> },
) {
  try {
    await ariRuntime.initialize();
    const [{ threadId }, input] = await Promise.all([
      context.params,
      request.json().then((body) => messageSchema.parse(body)),
    ]);
    const thread = await ariRuntime.store.getThread(threadId);
    if (!thread) throw new StoreNotFoundError("Thread", threadId);
    const project = await ariRuntime.store.getProject(thread.projectId);
    if (!project) throw new StoreNotFoundError("Project", thread.projectId);
    const existingMessages = await ariRuntime.store.listMessages(threadId);
    const sensitivity = resolveSensitivity(input.sensitivity, project.sensitivity);

    if (existingMessages.length === 0) {
      await ariRuntime.store.updateThread(thread.id, { title: titleFromMessage(input.content) });
    }

    if (thread.mode === "chat") {
      const result = await ariRuntime.orchestrator.chat({
        projectId: project.id,
        threadId: thread.id,
        userMessage: input.content,
        sensitivity,
        preferredProvider: input.preferredProvider,
      });
      return NextResponse.json({
        mode: "chat",
        message: result.message,
        provider: result.response.provider,
        model: result.response.model,
        route: result.route,
      });
    }

    const userMessage = await ariRuntime.store.appendMessage({
      threadId: thread.id,
      role: "user",
      content: input.content,
      status: "completed",
    });
    const result = await ariRuntime.orchestrator.planWork({
      projectId: project.id,
      threadId: thread.id,
      objective: input.content,
      sensitivity,
      requestedByMessageId: userMessage.id,
      approvalRequired: true,
      preferredProvider: input.preferredProvider,
    });
    await ariRuntime.store.updateMessage(userMessage.id, { runId: result.run.id });
    return NextResponse.json(
      { mode: "work", run: result.run, plan: result.plan, route: result.route },
      { status: 201 },
    );
  } catch (error) {
    return apiError(error);
  }
}
