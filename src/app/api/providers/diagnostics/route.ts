import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  try {
    await ariRuntime.initialize();
    const providers = await ariRuntime.diagnoseProviders();
    return NextResponse.json(
      { providers },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
