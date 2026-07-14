import { NextResponse } from "next/server";

import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await ariRuntime.initialize();
    const providers = await ariRuntime.providerStatuses();
    return NextResponse.json({
      status: providers.some((provider) => provider.available) ? "ok" : "degraded",
      storage: "ready",
      providers: providers.map(({ id, label, available, status, model }) => ({
        id,
        label,
        available,
        status,
        model,
      })),
      time: new Date().toISOString(),
    });
  } catch (error) {
    return NextResponse.json(
      { status: "down", error: error instanceof Error ? error.message : "Unknown error" },
      { status: 503 },
    );
  }
}
