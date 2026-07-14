import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { consumeImportSession } from "@/server/import-session";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({ token: z.string().uuid() }).strict();

export async function POST(request: Request) {
  try {
    await ariRuntime.initialize();
    const { token } = bodySchema.parse(await request.json());
    const result = await ariRuntime.store.importBundle(consumeImportSession(token));
    return NextResponse.json({ result }, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
