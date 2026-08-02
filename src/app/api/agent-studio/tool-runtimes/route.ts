import { NextResponse } from "next/server";

import { managedToolRuntimeUpsertParamsSchema } from "@/agent-host/protocol";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { publicManagedToolRuntimeRegistry } from "@/server/tools/public-managed-tool-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const client = requireAgentHostClient();
    const [result, credentials] = await Promise.all([
      client.getManagedToolRuntimes(),
      client.getManagedToolCredentials(),
    ]);
    return NextResponse.json(
      { registry: publicManagedToolRuntimeRegistry(result.registry, credentials.registry) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = managedToolRuntimeUpsertParamsSchema.parse(await request.json());
    const result = await requireAgentHostClient().configureManagedToolRuntime(input);
    return NextResponse.json(
      { registry: publicManagedToolRuntimeRegistry(result.registry), replayed: result.replayed },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
