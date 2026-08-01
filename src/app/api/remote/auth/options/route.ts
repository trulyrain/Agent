import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { consumeRemoteRateLimit } from "@/server/remote-rate-limit";
import { remoteLoopbackRpBinding } from "@/server/remote-session-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const inputSchema = z.object({ deviceId: z.string().uuid() }).strict();

export async function POST(request: Request) {
  try {
    const binding = remoteLoopbackRpBinding(request);
    const input = inputSchema.parse(await request.json());
    consumeRemoteRateLimit(
      `authentication.begin:${input.deviceId}`,
      10,
      60_000,
    );
    await ariRuntime.initialize();
    const result =
      await requireAgentHostClient().beginRemoteAuthentication({
        deviceId: input.deviceId,
        ...binding,
      });
    return NextResponse.json(
      {
        authentication: {
          schemaVersion: 1,
          challengeId: result.challengeId,
          expiresAt: result.expiresAt,
          publicKey: {
            challenge: result.challenge,
            rpId: result.rpId,
            timeout: 300_000,
            userVerification: "required",
          },
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
