import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { toPublicProviderConnection } from "@/server/registry/public";
import { RegistryService } from "@/server/registry/service";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { secretStore } from "@/server/secrets/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const paramsSchema = z.object({ id: z.string().trim().min(1).max(200) });
const bodySchema = z.object({ credential: z.string().min(1).max(16_384) }).strict();

function reference(id: string) {
  return `ari:provider:${id}`;
}

export async function PUT(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { id } = paramsSchema.parse(await context.params);
    const { credential } = bodySchema.parse(await request.json());
    if (!secretStore.available()) throw new Error("이 서버에서는 OS 계정 기반 자격 증명 저장소를 사용할 수 없습니다.");
    const secretRef = reference(id);
    const previousCredential = await secretStore.get(secretRef).catch(() => undefined);
    await secretStore.set(secretRef, credential);
    let provider;
    try {
      provider = await new RegistryService(ariRuntime.store).setProviderCredential(id, secretRef, true);
      await ariRuntime.syncRegisteredProviders();
    } catch (error) {
      if (previousCredential) await secretStore.set(secretRef, previousCredential);
      else await secretStore.delete(secretRef);
      throw error;
    }
    return NextResponse.json(
      { provider: toPublicProviderConnection(provider) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { id } = paramsSchema.parse(await context.params);
    const secretRef = reference(id);
    const previousCredential = await secretStore.get(secretRef);
    await secretStore.delete(secretRef);
    let provider;
    try {
      provider = await new RegistryService(ariRuntime.store).setProviderCredential(id, secretRef, false);
    } catch (error) {
      if (previousCredential) await secretStore.set(secretRef, previousCredential);
      throw error;
    }
    await ariRuntime.syncRegisteredProviders();
    return NextResponse.json(
      { provider: toPublicProviderConnection(provider) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
