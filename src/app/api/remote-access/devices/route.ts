import { NextResponse } from "next/server";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { remoteNetworkPolicy } from "@/server/remote-network-policy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const inventory = await requireAgentHostClient().listRemoteDevices();
    const remoteActive =
      remoteNetworkPolicy().enabled &&
      process.env.ARI_REMOTE_LISTENER_ACTIVE === "1";
    return NextResponse.json(
      {
        remoteAccess: {
          schemaVersion: 1,
          activation: {
            state: remoteActive ? "bounded_canary" : "loopback_ready",
            reasonCode: remoteActive
              ? "bounded_canary_active"
              : "remote_bind_disabled",
            remoteBindEnabled: remoteActive,
            ...(remoteActive
              ? {
                  canaryExpiresAt:
                    process.env.ARI_REMOTE_CANARY_EXPIRES_AT,
                }
              : {}),
          },
          devices: inventory.devices,
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
