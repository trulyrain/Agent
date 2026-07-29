import { NextResponse } from "next/server";
import { z } from "zod";

import { ForgeConnectionService } from "@/server/forge/connection-service";
import { apiError } from "@/server/http";
import { publicRegistry } from "@/server/registry/api";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { secretStore } from "@/server/secrets/store";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const paramsSchema = z.object({
  id: z.string().trim().min(1).max(200),
});

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { id } = paramsSchema.parse(await context.params);
    const snapshot = await ariRuntime.store.registrySnapshot();
    const connection = snapshot.forgeConnections.find(
      (item) => item.id === id,
    );
    if (!connection || connection.userDisabled) {
      throw new StoreConflictError(
        "Forge 연결을 찾지 못했습니다.",
      );
    }
    const reference =
      connection.secretRef?.kind === "windows-dpapi"
        ? connection.secretRef.reference
        : undefined;
    await new ForgeConnectionService(
      ariRuntime.store,
    ).removeCredential(id);
    if (reference) {
      await secretStore.delete(reference).catch(() => undefined);
    }
    return NextResponse.json(
      { registry: await publicRegistry(ariRuntime) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
