import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { ariRuntime, resolveSensitivity } from "@/server/runtime";

export const runtime = "nodejs";

const createProjectSchema = z.object({
  name: z.string().trim().min(1, "프로젝트 이름을 입력하세요.").max(80),
  description: z.string().trim().max(500).optional(),
  instructions: z.string().trim().max(10_000).optional(),
  sensitivity: z.string().optional(),
});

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
    return NextResponse.json({ project }, { status: 201 });
  } catch (error) {
    return apiError(error);
  }
}
