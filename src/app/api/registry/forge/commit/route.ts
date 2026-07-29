import { randomUUID } from "node:crypto";

import { NextResponse } from "next/server";

import {
  ForgeConnectionService,
  forgeConnectionCommitSchema,
  probeForgeConnection,
} from "@/server/forge/connection-service";
import {
  configuredForgeSecretReference,
  discardForgeConnectionSetup,
  forgeCredentialReference,
  readForgeConnectionSetup,
} from "@/server/forge/connection-setup";
import { apiError } from "@/server/http";
import { publicRegistry } from "@/server/registry/api";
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
    const input = forgeConnectionCommitSchema.parse(
      await request.json(),
    );
    const setup = await readForgeConnectionSetup(
      secretStore,
      input.setupToken,
    );
    const probe = await probeForgeConnection({
      connectionId:
        setup.connectionId ?? "forge:setup:pending",
      connectionRevision: setup.connectionRevision ?? 1,
      kind: setup.kind,
      baseUrl: setup.baseUrl,
      credential: setup.credential,
    });
    if (probe.status !== "ready") {
      throw new StoreConflictError(probe.detail);
    }

    const snapshot = await ariRuntime.store.registrySnapshot();
    const existing = setup.connectionId
      ? snapshot.forgeConnections.find(
          (item) => item.id === setup.connectionId,
        )
      : undefined;
    if (
      setup.connectionId &&
      (!existing ||
        existing.managedBy !== "user" ||
        existing.userDisabled)
    ) {
      throw new StoreConflictError(
        "편집할 사용자 Forge 연결을 찾지 못했습니다.",
      );
    }
    if (
      existing &&
      setup.connectionRevision !== existing.revision
    ) {
      throw new StoreConflictError(
        "연결 확인 이후 Forge 설정이 변경되었습니다. 다시 확인하세요.",
      );
    }

    const connectionId =
      setup.connectionId ??
      `forge:user:${randomUUID()}`;
    const oldReference =
      configuredForgeSecretReference(existing);
    const newReference =
      forgeCredentialReference(connectionId);
    await secretStore.set(newReference, setup.credential);
    try {
      await new ForgeConnectionService(
        ariRuntime.store,
      ).commit({
        ...(setup.connectionId
          ? { connectionId: setup.connectionId }
          : { newConnectionId: connectionId }),
        ...(setup.connectionRevision
          ? { expectedRevision: setup.connectionRevision }
          : {}),
        displayName: setup.displayName,
        kind: setup.kind,
        baseUrl: setup.baseUrl,
        enabled: input.enabled,
        secretReference: newReference,
        ...(probe.authenticatedAccountId
          ? {
              authenticatedAccountId:
                probe.authenticatedAccountId,
            }
          : {}),
      });
    } catch (error) {
      await secretStore.delete(newReference).catch(() => undefined);
      throw error;
    }
    if (
      oldReference &&
      oldReference !== newReference
    ) {
      await secretStore.delete(oldReference).catch(() => undefined);
    }
    await discardForgeConnectionSetup(
      secretStore,
      input.setupToken,
    ).catch(() => undefined);
    return NextResponse.json(
      {
        registry: await publicRegistry(ariRuntime),
        probe,
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
