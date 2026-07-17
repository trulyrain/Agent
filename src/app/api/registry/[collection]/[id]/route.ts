import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { deleteRegistryRecord, updateRegistryRecord } from "@/server/registry/api";
import { registryCollectionSchema } from "@/server/registry/service";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { secretStore } from "@/server/secrets/store";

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
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { collection, id } = paramsSchema.parse(await context.params);
    const registry = await updateRegistryRecord(ariRuntime, collection, id, await request.json());
    return NextResponse.json({ registry }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ collection: string; id: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { collection, id } = paramsSchema.parse(await context.params);
    const provider = collection === "providers"
      ? (await ariRuntime.store.registrySnapshot()).providerConnections.find((item) => item.id === id)
      : undefined;
    const secretReference = provider?.managedBy === "user" && provider.secretRef?.kind === "windows-dpapi"
      ? provider.secretRef.reference
      : undefined;
    const previousCredential = secretReference ? await secretStore.get(secretReference) : undefined;
    if (secretReference) await secretStore.delete(secretReference);
    let registry;
    try {
      registry = await deleteRegistryRecord(ariRuntime, collection, id);
    } catch (error) {
      if (secretReference && previousCredential) await secretStore.set(secretReference, previousCredential);
      throw error;
    }
    return NextResponse.json({ registry }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
