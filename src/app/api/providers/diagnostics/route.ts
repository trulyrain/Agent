import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";
import { publicRegistry } from "@/server/registry/api";
import { diagnoseRuntimeProfiles } from "@/server/registry/probe";
import { diagnoseUserProviderConnections } from "@/server/registry/user-provider-probe";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { secretStore } from "@/server/secrets/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const providers = await ariRuntime.diagnoseProviders();
    const userProviders = await diagnoseUserProviderConnections({ store: ariRuntime.store, secrets: secretStore });
    const runtimes = await diagnoseRuntimeProfiles({ store: ariRuntime.store, providerStatuses: providers });
    await ariRuntime.syncRegisteredProviders();
    return NextResponse.json(
      { providers, userProviders, runtimes, registry: await publicRegistry(ariRuntime) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
