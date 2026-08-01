import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { consumeRemoteRateLimit } from "@/server/remote-rate-limit";
import {
  remoteLoopbackRpBinding,
  setRemoteSessionCookies,
} from "@/server/remote-session-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const binary = z.string().regex(/^[A-Za-z0-9_-]+$/).min(16).max(16_384);
const inputSchema = z
  .object({
    challengeId: z.string().uuid(),
    credentialId: binary,
    clientDataJson: binary,
    authenticatorData: binary,
    signature: binary,
  })
  .strict();

export async function POST(request: Request) {
  try {
    const binding = remoteLoopbackRpBinding(request);
    consumeRemoteRateLimit(
      `authentication.complete:${binding.origin}`,
      15,
      60_000,
    );
    const input = inputSchema.parse(await request.json());
    await ariRuntime.initialize();
    const result =
      await requireAgentHostClient().completeRemoteAuthentication({
        ...input,
        ...binding,
      });
    const response = NextResponse.json(
      {
        authentication: {
          schemaVersion: 1,
          device: result.device,
          session: result.session,
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
    setRemoteSessionCookies(response, {
      accessToken: result.accessToken,
      csrfToken: result.csrfToken,
      absoluteExpiresAt: result.session.absoluteExpiresAt,
      secure: new URL(binding.origin).protocol === "https:",
    });
    return response;
  } catch (error) {
    return apiError(error);
  }
}
