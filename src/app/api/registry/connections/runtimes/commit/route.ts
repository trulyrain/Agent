import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";

import { providerAdapterManifest } from "@/core/provider-manifests";
import { apiError } from "@/server/http";
import { publicRegistry } from "@/server/registry/api";
import { discoverCliConnection } from "@/server/registry/connection-discovery";
import { RegistryService } from "@/server/registry/service";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  runtimeId: z.string().trim().min(1).max(200).optional(),
  runtimeRevision: z.number().int().positive().optional(),
  displayName: z.string().trim().min(1).max(160),
  kind: z.enum(["codex-cli", "gemini-cli", "claude-code-cli", "antigravity-cli"]),
  selectedModelIds: z.array(z.string().trim().min(1).max(300)).max(500),
  manualModelIds: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
  enabled: z.boolean().default(true),
  maxSensitivity: z.enum(["public", "internal", "confidential"]).default("internal"),
}).strict();

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = bodySchema.parse(await request.json());
    const manifest = providerAdapterManifest(input.kind);
    if (!manifest || manifest.surface !== "cli" || !manifest.runtimePreset) {
      throw new StoreConflictError("지원되는 CLI Runtime 타입이 아닙니다.");
    }
    if (input.runtimeId) {
      const registry = await ariRuntime.store.registrySnapshot();
      const existing = registry.runtimeProfiles.find((item) => item.id === input.runtimeId);
      if (!existing || existing.managedBy !== "user" || existing.userDisabled || existing.kind !== input.kind) {
        throw new StoreConflictError("편집할 사용자 Runtime을 찾지 못했습니다.");
      }
      if (input.runtimeRevision !== existing.revision) {
        throw new StoreConflictError("연결 확인 이후 Runtime 설정이 변경되었습니다. 최신 상태를 불러와 다시 확인하세요.");
      }
    }
    const discovery = await discoverCliConnection(input.kind);
    if (discovery.status !== "ready") throw new StoreConflictError(discovery.detail);
    if (
      input.manualModelIds.length
      && (manifest.catalog !== "verified-or-manual" || discovery.modelDiscovery !== "unavailable")
    ) {
      throw new StoreConflictError("수동 모델 ID는 catalog가 없는 허용된 CLI Runtime에서만 사용할 수 있습니다.");
    }
    if (!input.selectedModelIds.length && !input.manualModelIds.length) {
      throw new StoreConflictError("사용할 모델을 하나 이상 선택하세요.");
    }
    const runtimeId = input.runtimeId ?? `runtime:user:${randomUUID()}`;
    await new RegistryService(ariRuntime.store).syncConnectionModels({
      ownerType: "runtime",
      ownerId: runtimeId,
      discoveredModels: discovery.models,
      selectedModelIds: input.selectedModelIds,
      manualModelIds: input.manualModelIds,
      enabled: input.enabled,
      ...(discovery.version ? { version: discovery.version } : {}),
      runtimeCommit: {
        createIfMissing: !input.runtimeId,
        displayName: input.displayName,
        kind: input.kind,
        maxSensitivity: input.maxSensitivity,
      },
    });
    let runtimeWarning: string | undefined;
    try {
      await ariRuntime.syncRegisteredProviders();
    } catch {
      runtimeWarning = "Runtime은 저장했지만 실행 catalog 새로고침에 실패했습니다. 전체 상태 새로고침을 실행하세요.";
    }
    return NextResponse.json(
      { registry: await publicRegistry(ariRuntime), discovery, ...(runtimeWarning ? { warning: runtimeWarning } : {}) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
