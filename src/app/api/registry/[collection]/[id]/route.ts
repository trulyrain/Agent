import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { deleteRegistryRecord, updateRegistryRecord } from "@/server/registry/api";
import { registryCollectionSchema } from "@/server/registry/service";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const paramsSchema = z.object({
  collection: registryCollectionSchema,
  id: z.string().trim().min(1).max(200),
});

export async function PATCH(
  request: Request,
  context: { params: Promise<{ collection: string; id: string }> },
) {
  try {
    await ariRuntime.initialize();
    const { collection, id } = paramsSchema.parse(await context.params);
    const registry = await updateRegistryRecord(ariRuntime, collection, id, await request.json());
    return NextResponse.json({ registry }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ collection: string; id: string }> },
) {
  try {
    await ariRuntime.initialize();
    const { collection, id } = paramsSchema.parse(await context.params);
    const registry = await deleteRegistryRecord(ariRuntime, collection, id);
    return NextResponse.json({ registry }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
