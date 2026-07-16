import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError, titleFromMessage } from "@/server/http";
import { ariRuntime, resolveSensitivity } from "@/server/runtime";
import { StoreNotFoundError } from "@/server/store";
import { readSystemInfo, requestsSystemInfo, summarizeSystemInfo } from "@/server/tools/system-info";

export const runtime = "nodejs";
export const maxDuration = 300;

const messageSchema = z.object({
  content: z.string().trim().min(1, "메시지를 입력하세요.").max(100_000),
  sensitivity: z.string().optional(),
  preferredProvider: z.string().max(60).optional(),
  toolApproval: z.literal("system.info").optional(),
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
    const modelSelection = (await ariRuntime.store.getSettings()).modelSelection;
    let trustedSystemContext: string | undefined;
    let systemInfoFallback: string | undefined;
    if (requestsSystemInfo(input.content)) {
      const permission = (await ariRuntime.store.getSettings()).localTools?.systemInfo ?? "ask";
      if (permission === "deny") {
        return NextResponse.json({ error: "PC information access is disabled in local tool settings." }, { status: 403 });
      }
      if (permission === "ask" && input.toolApproval !== "system.info") {
        return NextResponse.json(
          { error: "PC information access requires approval.", code: "local_tool_approval_required", tool: "system.info" },
          { status: 409 },
        );
      }
      const info = await readSystemInfo();
      trustedSystemContext = `Verified local server system information (read-only): ${JSON.stringify(info)}. Use only these facts; do not claim access beyond this data.`;
      systemInfoFallback = summarizeSystemInfo(info);
    }

    if (existingMessages.length === 0) {
      await ariRuntime.store.updateThread(thread.id, { title: titleFromMessage(input.content) });
    }

    if (thread.mode === "chat") {
      if (systemInfoFallback) {
        await ariRuntime.store.appendMessage({ threadId: thread.id, role: "user", content: input.content, status: "completed" });
        const message = await ariRuntime.store.appendMessage({
          threadId: thread.id,
          role: "assistant",
          content: systemInfoFallback,
          status: "completed",
          provider: "server-tool",
          model: "system.info",
          metadata: { completedAt: new Date().toISOString(), tool: "system.info", access: "read-only" },
        });
        return NextResponse.json({ mode: "chat", message, provider: "server-tool", model: "system.info" });
      }
      try {
        const result = await ariRuntime.orchestrator.chat({
          projectId: project.id,
          threadId: thread.id,
          userMessage: input.content,
          sensitivity,
          preferredProvider: input.preferredProvider,
          ...(modelSelection?.providerId ? { preferredProvider: modelSelection.providerId } : {}),
          ...(modelSelection?.model ? { preferredModel: modelSelection.model } : {}),
          ...(modelSelection?.reasoningEffort ? { reasoningEffort: modelSelection.reasoningEffort } : {}),
          trustedSystemContext,
        });
        return NextResponse.json({
          mode: "chat",
          message: result.message,
          provider: result.response.provider,
          model: result.response.model,
          route: result.route,
        });
      } catch (error) {
        if (!systemInfoFallback) throw error;
        const failed = (await ariRuntime.store.listMessages(thread.id))
          .filter((message) => message.role === "assistant" && message.status === "failed")
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        const message = failed
          ? await ariRuntime.store.updateMessage(failed.id, { content: systemInfoFallback, status: "completed", provider: "server-tool", model: "system.info", error: undefined })
          : await ariRuntime.store.appendMessage({ threadId: thread.id, role: "assistant", content: systemInfoFallback, status: "completed", provider: "server-tool", model: "system.info" });
        return NextResponse.json({ mode: "chat", message, provider: "server-tool", model: "system.info" });
      }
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
      preferredProvider: modelSelection?.providerId ?? input.preferredProvider,
      preferredModel: modelSelection?.model,
      reasoningEffort: modelSelection?.reasoningEffort,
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
