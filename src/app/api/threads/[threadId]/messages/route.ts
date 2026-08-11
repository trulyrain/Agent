import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError, titleFromMessage } from "@/server/http";
import {
  toPublicMessage,
  toPublicRun,
} from "@/server/public-projection";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError, StoreNotFoundError } from "@/server/store";
import { readSystemInfo, requestsSystemInfo, summarizeSystemInfo } from "@/server/tools/system-info";

export const runtime = "nodejs";
export const maxDuration = 300;

const messageSchema = z.object({
  content: z.string().trim().min(1, "메시지를 입력하세요.").max(100_000),
  responseId: z.string().uuid().optional(),
  preferredProvider: z.string().trim().min(1).max(160).optional(),
  preferredModel: z.string().trim().min(1).max(300).optional(),
  reasoningEffort: z.enum(["auto", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
  toolApproval: z.literal("system.info").optional(),
}).strict().superRefine((value, context) => {
  if (Boolean(value.preferredProvider) !== Boolean(value.preferredModel)) {
    context.addIssue({
      code: "custom",
      path: value.preferredProvider ? ["preferredModel"] : ["preferredProvider"],
      message: "Provider와 모델을 함께 선택하세요.",
    });
  }
  if (value.reasoningEffort && !value.preferredProvider) {
    context.addIssue({
      code: "custom",
      path: ["reasoningEffort"],
      message: "추론 강도는 Provider와 모델을 선택한 요청에서만 지정할 수 있습니다.",
    });
  }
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
    // Project classification is authoritative. A browser or direct HTTP client
    // must not downgrade an internal/confidential project by changing the body.
    const sensitivity = project.sensitivity;
    const settings = await ariRuntime.store.getSettings();
    let trustedSystemContext: string | undefined;
    let systemInfoFallback: string | undefined;
    if (requestsSystemInfo(input.content)) {
      const permission = settings.localTools?.systemInfo ?? "ask";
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

    if (thread.mode === "chat" && systemInfoFallback) {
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
      return NextResponse.json({
        mode: "chat",
        message: toPublicMessage(message),
        provider: "server-tool",
        model: "system.info",
      });
    }

    await ariRuntime.syncRegisteredProviders();
    const explicitSelection = input.preferredProvider && input.preferredModel
      ? {
          providerId: input.preferredProvider,
          model: input.preferredModel,
          reasoningEffort: input.reasoningEffort ?? "auto" as const,
        }
      : undefined;
    const modelSelection = explicitSelection ?? await ariRuntime.defaultModelSelection({
      mode: thread.mode,
      sensitivity,
    });
    if (!modelSelection) {
      throw new StoreConflictError(
        "등록되어 있고 현재 사용 가능한 모델이 없습니다. 설정에서 모델 공급자와 모델을 먼저 등록하세요.",
      );
    }
    await ariRuntime.assertSelectableModel(
      modelSelection.providerId,
      modelSelection.model,
      modelSelection.reasoningEffort,
      { mode: thread.mode, sensitivity },
    );
    let agentDefinitionId = "source" in modelSelection && modelSelection.source === "agent" &&
      "agentDefinitionId" in modelSelection && typeof modelSelection.agentDefinitionId === "string"
      ? modelSelection.agentDefinitionId
      : undefined;
    let agentDefinitionRevision = "source" in modelSelection && modelSelection.source === "agent" &&
      "agentDefinitionRevision" in modelSelection && typeof modelSelection.agentDefinitionRevision === "number"
      ? modelSelection.agentDefinitionRevision
      : undefined;
    let agentDisplayName = "source" in modelSelection && modelSelection.source === "agent" &&
      "agentDisplayName" in modelSelection && typeof modelSelection.agentDisplayName === "string"
      ? modelSelection.agentDisplayName
      : undefined;
    let mainAgentSelection:
      | Awaited<ReturnType<typeof ariRuntime.resolveAgentForModelSelection>>
      | undefined;
    let plannerAgentSelection:
      | Awaited<ReturnType<typeof ariRuntime.resolveDedicatedAgentModelSelection>>
      | undefined;

    if (thread.mode === "work") {
      const mainAgent = await ariRuntime.resolveAgentForModelSelection(
        "main",
        modelSelection,
        { mode: "work", sensitivity, projectId: project.id },
      );
      if (!mainAgent) {
        throw new StoreConflictError(
          "선택한 모델은 현재 활성화된 PM/Main Agent 정책에 연결할 수 없습니다. Agent 설정의 모델과 Runtime 범위를 확인하세요.",
        );
      }
      agentDefinitionId = mainAgent.agentDefinitionId;
      agentDefinitionRevision = mainAgent.agentDefinitionRevision;
      agentDisplayName = mainAgent.agentDisplayName;
      mainAgentSelection = mainAgent;
      plannerAgentSelection =
        await ariRuntime.resolveDedicatedAgentModelSelection("planner", {
          mode: "work",
          sensitivity,
          projectId: project.id,
        });
    } else {
      const chatAgent = await ariRuntime.resolveAgentForModelSelection(
        "main",
        modelSelection,
        { mode: "chat", sensitivity, projectId: project.id },
      );
      if (chatAgent) {
        agentDefinitionId = chatAgent.agentDefinitionId;
        agentDefinitionRevision = chatAgent.agentDefinitionRevision;
        agentDisplayName = chatAgent.agentDisplayName;
        mainAgentSelection = chatAgent;
      }
    }

    if (thread.mode === "chat") {
      try {
        const result = await ariRuntime.executeChat({
          projectId: project.id,
          threadId: thread.id,
          userMessage: input.content,
          sensitivity,
          ...(modelSelection ? {
            preferredProvider: modelSelection.providerId,
            preferredModel: modelSelection.model,
            reasoningEffort: modelSelection.reasoningEffort,
          } : {}),
          agentDefinitionId,
          agentDefinitionRevision,
          mainAgentSelection,
          trustedSystemContext,
        }, input.responseId);
        return NextResponse.json({
          mode: "chat",
          message: result.message,
          provider: result.response.provider,
          model: result.response.model,
          ...(result.managedTools ? { managedTools: result.managedTools } : {}),
        });
      } catch (error) {
        if (!systemInfoFallback) throw error;
        const failed = (await ariRuntime.store.listMessages(thread.id))
          .filter((message) => message.role === "assistant" && message.status === "failed")
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        const message = failed
          ? await ariRuntime.store.updateMessage(failed.id, { content: systemInfoFallback, status: "completed", provider: "server-tool", model: "system.info", error: undefined })
          : await ariRuntime.store.appendMessage({ threadId: thread.id, role: "assistant", content: systemInfoFallback, status: "completed", provider: "server-tool", model: "system.info" });
        return NextResponse.json({
          mode: "chat",
          message: toPublicMessage(message),
          provider: "server-tool",
          model: "system.info",
        });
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
      preferredProvider: modelSelection?.providerId,
      preferredModel: modelSelection?.model,
      reasoningEffort: modelSelection?.reasoningEffort,
      agentDefinitionId,
      agentDefinitionRevision,
      agentDisplayName,
      mainAgentSelection,
      plannerAgentSelection,
    });
    await ariRuntime.store.updateMessage(userMessage.id, { runId: result.run.id });
    return NextResponse.json(
      {
        mode: "work",
        run: toPublicRun(result.run),
        ...(result.plan ? { plan: result.plan } : {}),
        ...(result.clarification
          ? {
              clarification: {
                gateId: result.clarification.gateId,
                requestHash: result.clarification.requestHash,
                question: result.clarification.question,
                state: result.clarification.state,
                version: result.clarification.version,
                createdAt: result.clarification.createdAt,
              },
            }
          : {}),
      },
      { status: result.clarification ? 202 : 201 },
    );
  } catch (error) {
    return apiError(error);
  }
}
