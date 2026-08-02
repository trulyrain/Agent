import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { secretStore } from "@/server/secrets/store";
import { managedToolCredentialReference } from "@/agent-host/tools/tool-credential-reference";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const paramsSchema = z.object({
  toolId: z.string().trim().min(2).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/u),
  slotId: z.string().regex(/^credential-slot:[a-z0-9][a-z0-9._:-]{1,143}$/u),
}).strict();
const bodySchema = z.object({
  credential: z.string().min(1).max(32_768),
  expectedRegistryRevision: z.number().int().nonnegative().safe(),
  configurationRevision: z.number().int().positive().safe(),
  requestedAt: z.string().datetime(),
  operationId: z.string().uuid(),
}).strict();
const deleteSchema = bodySchema.omit({ credential: true });

export async function PUT(request: Request, context: { params: Promise<{ toolId: string; slotId: string }> }) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const [ids, input] = await Promise.all([context.params.then((value) => paramsSchema.parse(value)), request.json().then((value) => bodySchema.parse(value))]);
    if (!secretStore.available()) throw new Error("이 서버에서는 OS 계정 기반 자격 증명 저장소를 사용할 수 없습니다.");
    const reference = managedToolCredentialReference(ids.toolId, ids.slotId);
    await secretStore.set(reference, input.credential);
    try {
      const result = await requireAgentHostClient().recordManagedToolCredential({
        idempotencyKey: `tool-credential:${input.operationId}`,
        expectedRegistryRevision: input.expectedRegistryRevision,
        toolId: ids.toolId,
        slotId: ids.slotId,
        configurationRevision: input.configurationRevision,
        configured: true,
        timestamp: input.requestedAt,
      });
      return NextResponse.json({ configured: true, revision: result.registry.revision }, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      // Fail closed: never retain a credential that Host metadata did not
      // commit, and never copy a previous cleartext value into JS memory for
      // rollback. The user can safely set it again after resolving the error.
      await secretStore.delete(reference);
      throw error;
    }
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ toolId: string; slotId: string }> }) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const [ids, input] = await Promise.all([context.params.then((value) => paramsSchema.parse(value)), request.json().then((value) => deleteSchema.parse(value))]);
    const result = await requireAgentHostClient().recordManagedToolCredential({
      idempotencyKey: `tool-credential:${input.operationId}`,
      expectedRegistryRevision: input.expectedRegistryRevision,
      toolId: ids.toolId,
      slotId: ids.slotId,
      configurationRevision: input.configurationRevision,
      configured: false,
      timestamp: input.requestedAt,
    });
    await secretStore.delete(managedToolCredentialReference(ids.toolId, ids.slotId));
    return NextResponse.json({ configured: false, revision: result.registry.revision }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}
