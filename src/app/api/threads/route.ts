import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { toPublicThread } from "@/server/public-projection";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";

const createThreadSchema = z.object({
  projectId: z.string().min(1),
  mode: z.enum(["chat", "work"]),
  title: z.string().trim().max(120).optional(),
  temporary: z.boolean().optional(),
});

export async function POST(request: Request) {
  try {
    await ariRuntime.initialize();
    const input = createThreadSchema.parse(await request.json());
    const thread = await ariRuntime.store.createThread(input);
    return NextResponse.json(
      { thread: toPublicThread(thread) },
      { status: 201 },
    );
  } catch (error) {
    return apiError(error);
  }
}
