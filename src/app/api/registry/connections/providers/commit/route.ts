import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { publicRegistry } from "@/server/registry/api";
import { discoverApiConnection } from "@/server/registry/connection-discovery";
import {
  discardProviderSetup,
  providerSetupNetworkPolicy,
  readProviderSetup,
} from "@/server/registry/provider-setup";
import { RegistryService } from "@/server/registry/service";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { secretStore } from "@/server/secrets/store";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  setupToken: z.string().uuid(),
  selectedModelIds: z.array(z.string().trim().min(1).max(300)).min(1).max(500),
  enabled: z.boolean().default(true),
  maxSensitivity: z.enum(["public", "internal", "confidential"]).default("internal"),
}).strict();

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = bodySchema.parse(await request.json());
    const setup = await readProviderSetup(secretStore, input.setupToken);
    const discovery = await discoverApiConnection({
      kind: setup.kind,
      baseUrl: setup.baseUrl,
      credential: setup.credential,
    });
    if (discovery.status !== "ready") throw new StoreConflictError(discovery.detail);

    const providerId = setup.providerId ?? `provider:user:${randomUUID()}`;
    const registry = await ariRuntime.store.registrySnapshot();
    const existing = registry.providerConnections.find((item) => item.id === providerId);
    if (setup.providerId && (!existing || existing.managedBy !== "user" || existing.userDisabled)) {
      throw new StoreConflictError("편집할 사용자 공급자를 찾지 못했습니다.");
    }
    if (existing && setup.providerRevision !== existing.revision) {
      throw new StoreConflictError("연결 확인 이후 공급자 설정이 변경되었습니다. 최신 상태를 불러와 다시 확인하세요.");
    }
    const oldReference = existing?.secretRef?.kind === "windows-dpapi"
      ? existing.secretRef.reference
      : undefined;
    const newReference = setup.credential
      ? `ari:provider:${providerId}:${randomUUID()}`
      : undefined;
    if (newReference && setup.credential) await secretStore.set(newReference, setup.credential);
    try {
      await new RegistryService(ariRuntime.store).syncConnectionModels({
        ownerType: "provider",
        ownerId: providerId,
        discoveredModels: discovery.models,
        selectedModelIds: input.selectedModelIds,
        manualModelIds: [],
        enabled: input.enabled,
        providerCommit: {
          createIfMissing: !setup.providerId,
          displayName: setup.displayName,
          kind: setup.kind,
          baseUrl: setup.baseUrl,
          networkPolicy: providerSetupNetworkPolicy(setup.baseUrl),
          credentialConfigured: Boolean(newReference),
          maxSensitivity: input.maxSensitivity,
          ...(newReference ? { secretReference: newReference } : {}),
        },
      });
    } catch (error) {
      if (newReference) await secretStore.delete(newReference).catch(() => undefined);
      throw error;
    }
    if (oldReference && oldReference !== newReference) {
      await secretStore.delete(oldReference).catch(() => undefined);
    }
    await discardProviderSetup(secretStore, input.setupToken).catch(() => undefined);
    let runtimeWarning: string | undefined;
    try {
      await ariRuntime.syncRegisteredProviders();
    } catch {
      runtimeWarning = "연결은 저장했지만 실행 catalog 새로고침에 실패했습니다. 전체 상태 새로고침을 실행하세요.";
    }
    return NextResponse.json(
      { registry: await publicRegistry(ariRuntime), discovery, ...(runtimeWarning ? { warning: runtimeWarning } : {}) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
