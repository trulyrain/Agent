import { NextResponse } from "next/server";

import { FORGE_HOST_PROTOCOL_VERSION } from "@/agent-host/forge/forge-host-protocol";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { toDeploymentForgeHistory } from "@/server/deployment-forge-history";
import { apiError } from "@/server/http";
import { toPublicRegistrySnapshot } from "@/server/registry/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreNotFoundError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { runId } = await context.params;
    const run = await ariRuntime.store.getRun(runId);
    if (!run) throw new StoreNotFoundError("Run", runId);
    const [history, registry] = await Promise.all([
      requireAgentHostClient().listForgeActions({
        protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
        runId,
        limit: 50,
      }),
      ariRuntime.store.registrySnapshot(),
    ]);
    if (history.runId !== run.id) {
      throw new StoreNotFoundError("Run", runId);
    }
    return NextResponse.json(
      toDeploymentForgeHistory(
        history,
        toPublicRegistrySnapshot(registry),
      ),
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
