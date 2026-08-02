import { NextResponse } from "next/server";

import { managedToolRuntimeActivateParamsSchema } from "@/agent-host/protocol";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { publicManagedToolRuntimeRegistry } from "@/server/tools/public-managed-tool-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = managedToolRuntimeActivateParamsSchema.parse(await request.json());
    const client = requireAgentHostClient();
    const result = await client.activateManagedToolRuntime(input);
    const credentials = await client.getManagedToolCredentials();
    return NextResponse.json({ registry: publicManagedToolRuntimeRegistry(result.registry, credentials.registry), replayed: result.replayed }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
