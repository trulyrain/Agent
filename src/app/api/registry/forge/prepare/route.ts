import { NextResponse } from "next/server";

import {
  forgeConnectionPrepareSchema,
  probeForgeConnection,
  validateForgeBaseUrl,
} from "@/server/forge/connection-service";
import { stageForgeConnectionSetup } from "@/server/forge/connection-setup";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { secretStore } from "@/server/secrets/store";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = forgeConnectionPrepareSchema.parse(
      await request.json(),
    );
    const baseUrl = validateForgeBaseUrl(
      input.kind,
      input.baseUrl,
    );
    const registry = await ariRuntime.store.registrySnapshot();
    const existing = input.connectionId
      ? registry.forgeConnections.find(
          (item) => item.id === input.connectionId,
        )
      : undefined;
    if (
      input.connectionId &&
      (!existing ||
        existing.managedBy !== "user" ||
        existing.userDisabled)
    ) {
      throw new StoreConflictError(
        "편집할 사용자 Forge 연결을 찾지 못했습니다.",
      );
    }
    if (existing?.kind !== undefined && existing.kind !== input.kind) {
      throw new StoreConflictError(
        "기존 Forge 연결의 타입은 변경할 수 없습니다.",
      );
    }

    let credential = input.credential;
    if (
      !credential &&
      existing?.secretRef?.kind === "windows-dpapi"
    ) {
      credential = await secretStore.get(
        existing.secretRef.reference,
      );
    }
    if (!credential) {
      throw new StoreConflictError(
        "Forge 연결에는 Access Token이 필요합니다.",
      );
    }

    const probe = await probeForgeConnection({
      connectionId:
        existing?.id ?? "forge:setup:pending",
      connectionRevision: existing?.revision ?? 1,
      kind: input.kind,
      baseUrl,
      credential,
    });
    if (probe.status !== "ready") {
      credential = undefined;
      return NextResponse.json(probe, {
        status: probe.status === "unauthorized" ? 401 : 503,
        headers: { "cache-control": "no-store" },
      });
    }
    const setupToken = await stageForgeConnectionSetup(
      secretStore,
      {
        ...(existing
          ? {
              connectionId: existing.id,
              connectionRevision: existing.revision,
            }
          : {}),
        displayName: input.displayName,
        kind: input.kind,
        baseUrl,
        credential,
        ...(probe.authenticatedAccountId
          ? {
              authenticatedAccountId:
                probe.authenticatedAccountId,
            }
          : {}),
      },
    );
    credential = undefined;
    return NextResponse.json(
      { ...probe, setupToken },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
