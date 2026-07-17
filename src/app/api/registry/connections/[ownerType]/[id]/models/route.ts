import { NextResponse } from "next/server";
import { z } from "zod";

import { providerAdapterManifest, type CliConnectionKind } from "@/core/provider-manifests";
import { apiError } from "@/server/http";
import { publicRegistry } from "@/server/registry/api";
import { discoverApiConnection, discoverCliConnection } from "@/server/registry/connection-discovery";
import { RegistryService } from "@/server/registry/service";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { secretStore } from "@/server/secrets/store";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const paramsSchema = z.object({
  ownerType: z.enum(["provider", "runtime"]),
  id: z.string().trim().min(1).max(200),
});
const bodySchema = z.object({
  selectedModelIds: z.array(z.string().trim().min(1).max(300)).max(500),
  manualModelIds: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
  enabled: z.boolean().default(true),
}).strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ ownerType: string; id: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { ownerType, id } = paramsSchema.parse(await context.params);
    const input = bodySchema.parse(await request.json());
    const registry = await ariRuntime.store.registrySnapshot();

    let discovery;
    if (ownerType === "provider") {
      const provider = registry.providerConnections.find((item) => item.id === id);
      if (!provider || provider.managedBy !== "user" || provider.userDisabled || !provider.baseUrl) {
        throw new StoreConflictError("등록된 사용자 API 공급자를 찾지 못했습니다.");
      }
      const credential = provider.secretRef?.kind === "windows-dpapi"
        ? await secretStore.get(provider.secretRef.reference)
        : undefined;
      discovery = await discoverApiConnection({
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        credential,
      });
      if (input.manualModelIds.length) {
        throw new StoreConflictError("API 공급자는 서버에서 다시 확인한 catalog 모델만 저장할 수 있습니다.");
      }
    } else {
      const profile = registry.runtimeProfiles.find((item) => item.id === id);
      const manifest = profile ? providerAdapterManifest(profile.kind) : undefined;
      if (!profile || profile.managedBy !== "user" || profile.userDisabled || !manifest || manifest.surface !== "cli") {
        throw new StoreConflictError("등록된 사용자 CLI Runtime을 찾지 못했습니다.");
      }
      discovery = await discoverCliConnection(profile.kind as CliConnectionKind);
      if (
        input.manualModelIds.length &&
        (manifest.catalog !== "verified-or-manual" || discovery.modelDiscovery !== "unavailable")
      ) {
        throw new StoreConflictError("수동 모델 ID는 catalog가 없는 허용된 CLI Runtime에서만 사용할 수 있습니다.");
      }
    }

    if (discovery.status !== "ready") throw new StoreConflictError(discovery.detail);
    await new RegistryService(ariRuntime.store).syncConnectionModels({
      ownerType,
      ownerId: id,
      discoveredModels: discovery.models,
      selectedModelIds: input.selectedModelIds,
      manualModelIds: input.manualModelIds,
      enabled: input.enabled,
      ...(discovery.version ? { version: discovery.version } : {}),
    });
    await ariRuntime.syncRegisteredProviders();

    return NextResponse.json(
      { registry: await publicRegistry(ariRuntime), discovery },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
