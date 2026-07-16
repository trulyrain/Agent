import { NextResponse } from "next/server";

import { ariRuntime } from "@/server/runtime";
import { safeAgentHostStatus } from "@/server/agent-host/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await ariRuntime.initialize();
    const [providers, agentHost] = await Promise.all([
      ariRuntime.providerStatuses(),
      safeAgentHostStatus(),
    ]);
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
      agentHost,
      time: new Date().toISOString(),
    });
  } catch (error) {
    return NextResponse.json(
      { status: "down", error: error instanceof Error ? error.message : "Unknown error" },
      { status: 503 },
    );
  }
}
