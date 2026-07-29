import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { toPublicThread } from "@/server/public-projection";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const threadPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    mode: z.enum(["chat", "work"]).optional(),
    projectId: z.string().trim().min(1).max(120).optional(),
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "변경할 대화 값을 입력하세요.");

export async function PATCH(
  request: Request,
  context: { params: Promise<{ threadId: string }> },
) {
  try {
    await ariRuntime.initialize();
    const [{ threadId }, input] = await Promise.all([
      context.params,
      request.json().then((body) => threadPatchSchema.parse(body)),
    ]);
    const thread = await ariRuntime.store.updateThread(threadId, {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.archived !== undefined ? { status: input.archived ? "archived" : "active" } : {}),
      ...(input.pinned !== undefined
        ? { pinnedAt: input.pinned ? new Date().toISOString() : undefined }
        : {}),
    });
    return NextResponse.json(
      { thread: toPublicThread(thread) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ threadId: string }> },
) {
  try {
    await ariRuntime.initialize();
    const { threadId } = await context.params;
    await ariRuntime.store.deleteThread(threadId);
    return new NextResponse(null, { status: 204, headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
