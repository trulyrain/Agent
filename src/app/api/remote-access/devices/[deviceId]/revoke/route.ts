import { createHash } from "node:crypto";

import { NextResponse } from "next/server";
import { z } from "zod";

import { canonicalJson } from "@/agent-host/canonical";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const deviceIdSchema = z.string().uuid();
const revokeSchema = z
  .object({
    operationId: z.string().uuid(),
    requestedAt: z.string().datetime(),
    expectedVersion: z.number().int().positive().safe(),
    confirmation: z.literal("revoke-device"),
  })
  .strict();

const MAX_REQUEST_CLOCK_SKEW_MS = 10 * 60_000;

export async function POST(
  request: Request,
  context: { params: Promise<{ deviceId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const [{ deviceId: rawDeviceId }, input] = await Promise.all([
      context.params,
      request.json().then((body) => revokeSchema.parse(body)),
    ]);
    const deviceId = deviceIdSchema.parse(rawDeviceId);
    if (
      Math.abs(Date.now() - Date.parse(input.requestedAt)) >
      MAX_REQUEST_CLOCK_SKEW_MS
    ) {
      throw new StoreConflictError(
        "장치 폐기 요청이 만료되었습니다. 목록을 새로고침한 뒤 다시 시도하세요.",
      );
    }
    const idempotencyKey = `remote-revoke:${input.operationId}`;
    const correlationHash = createHash("sha256")
      .update(
        canonicalJson({
          operation: "device.revoke",
          deviceId,
          expectedVersion: input.expectedVersion,
          operationId: input.operationId,
          requestedAt: input.requestedAt,
        }),
      )
      .digest("hex");
    const result = await requireAgentHostClient().revokeRemoteDevice(
      {
        deviceId,
        expectedVersion: input.expectedVersion,
        timestamp: input.requestedAt,
        auditEventId: input.operationId,
        correlationHash,
        idempotencyKey,
      },
      idempotencyKey,
    );
    return NextResponse.json(
      {
        remoteAccess: {
          schemaVersion: 1,
          device: result.device,
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
