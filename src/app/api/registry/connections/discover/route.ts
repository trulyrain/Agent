import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { connectionDiscoverySchema, discoverApiConnection, discoverCliConnection } from "@/server/registry/connection-discovery";
import { secretStore } from "@/server/secrets/store";
import { StoreConflictError } from "@/server/store";
import { validateProviderUrl } from "@/server/registry/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = connectionDiscoverySchema.parse(await request.json());
    if (input.surface === "cli") {
      return NextResponse.json(await discoverCliConnection(input.kind), { headers: { "cache-control": "no-store" } });
    }
    let credential: string | undefined;
    const registry = await ariRuntime.store.registrySnapshot();
    const provider = registry.providerConnections.find((item) => item.id === input.providerId && item.managedBy === "user" && !item.userDisabled);
    if (!provider) throw new StoreConflictError("등록된 사용자 공급자를 찾지 못했습니다.");
    const requestedBaseUrl = validateProviderUrl(input.kind, input.baseUrl);
    if (provider.kind !== input.kind || provider.baseUrl !== requestedBaseUrl) {
      throw new StoreConflictError("저장된 인증정보는 동일한 공급자 타입과 endpoint에서만 사용할 수 있습니다.");
    }
    if (provider.secretRef?.kind === "windows-dpapi") credential = await secretStore.get(provider.secretRef.reference);
    return NextResponse.json(await discoverApiConnection({ kind: input.kind, baseUrl: input.baseUrl, credential }), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
