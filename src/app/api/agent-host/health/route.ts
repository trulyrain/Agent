import { NextResponse } from "next/server";

import { safeAgentHostStatus } from "@/server/agent-host/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const status = await safeAgentHostStatus();
  return NextResponse.json(status, {
    status: status.configured && status.status === "unavailable" ? 503 : 200,
    headers: { "Cache-Control": "no-store" },
  });
}
