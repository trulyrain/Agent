import { NextResponse } from "next/server";
import { z } from "zod";

import { providerAdapterManifest } from "@/core/provider-manifests";
import { apiError } from "@/server/http";
import { discoverApiConnection } from "@/server/registry/connection-discovery";
import { stageProviderSetup } from "@/server/registry/provider-setup";
import { validateProviderUrl } from "@/server/registry/service";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { secretStore } from "@/server/secrets/store";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  providerId: z.string().trim().min(1).max(200).optional(),
  displayName: z.string().trim().min(1).max(160),
  kind: z.enum(["openai-compatible", "openai-api", "gemini-api", "anthropic-api"]),
  baseUrl: z.string().trim().min(1).max(2_048),
  credential: z.string().min(1).max(16_384).optional(),
}).strict();

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = bodySchema.parse(await request.json());
    const baseUrl = validateProviderUrl(input.kind, input.baseUrl);
    const manifest = providerAdapterManifest(input.kind);
    if (!manifest || manifest.surface !== "api") throw new StoreConflictError("지원되는 API 공급자 타입이 아닙니다.");

    let credential = input.credential;
    let providerRevision: number | undefined;
    if (input.providerId) {
      const registry = await ariRuntime.store.registrySnapshot();
      const provider = registry.providerConnections.find((item) => item.id === input.providerId);
      if (!provider || provider.managedBy !== "user" || provider.userDisabled) {
        throw new StoreConflictError("편집할 사용자 공급자를 찾지 못했습니다.");
      }
      if (provider.kind !== input.kind) throw new StoreConflictError("기존 공급자의 타입은 변경할 수 없습니다.");
      providerRevision = provider.revision;
      if (!credential && provider.secretRef?.kind === "windows-dpapi") {
        credential = await secretStore.get(provider.secretRef.reference);
      }
    }
    if (manifest.authentication === "api-key" && !credential) {
      throw new StoreConflictError("이 공급자는 API key가 필요합니다.");
    }

    const discovery = await discoverApiConnection({ kind: input.kind, baseUrl, credential });
    if (discovery.status !== "ready") {
      credential = undefined;
      return NextResponse.json(discovery, { headers: { "cache-control": "no-store" } });
    }
    const setupToken = await stageProviderSetup(secretStore, {
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(providerRevision ? { providerRevision } : {}),
      displayName: input.displayName,
      kind: input.kind,
      baseUrl,
      ...(credential ? { credential } : {}),
    });
    credential = undefined;
    return NextResponse.json(
      { ...discovery, setupToken },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
