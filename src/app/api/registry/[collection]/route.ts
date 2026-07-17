import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { createRegistryRecord } from "@/server/registry/api";
import { registryCollectionSchema } from "@/server/registry/service";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ collection: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const collection = registryCollectionSchema.parse((await context.params).collection);
    const registry = await createRegistryRecord(ariRuntime, collection, await request.json());
    return NextResponse.json({ registry }, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
