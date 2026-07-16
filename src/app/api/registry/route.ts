import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { publicRegistry } from "@/server/registry/api";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await ariRuntime.initialize();
    return NextResponse.json(
      { registry: await publicRegistry(ariRuntime) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
