import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";
import { publicRegistry } from "@/server/registry/api";
import { diagnoseRuntimeProfiles } from "@/server/registry/probe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  try {
    await ariRuntime.initialize();
    const providers = await ariRuntime.diagnoseProviders();
    const runtimes = await diagnoseRuntimeProfiles({ store: ariRuntime.store, providerStatuses: providers });
    return NextResponse.json(
      { providers, runtimes, registry: await publicRegistry(ariRuntime) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
