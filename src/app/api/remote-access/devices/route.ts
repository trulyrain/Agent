import { NextResponse } from "next/server";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const inventory = await requireAgentHostClient().listRemoteDevices();
    return NextResponse.json(
      {
        remoteAccess: {
          schemaVersion: 1,
          activation: {
            state: "loopback_ready",
            reasonCode: "remote_bind_disabled",
            remoteBindEnabled: false,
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
