import { NextResponse } from "next/server";
import { z } from "zod";

import { prepareImport } from "@/server/data-transfer";
import { apiError } from "@/server/http";
import { createImportSession } from "@/server/import-session";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({ bundle: z.unknown() }).strict();

export async function POST(request: Request) {
  try {
    await ariRuntime.initialize();
    const { bundle: rawBundle } = bodySchema.parse(await request.json());
    const { bundle, preview } = prepareImport(rawBundle);
    const token = createImportSession(bundle);
    return NextResponse.json({ token, preview }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
