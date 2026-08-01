import { NextResponse } from "next/server";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { consumeRemoteRateLimit } from "@/server/remote-rate-limit";
import {
  assertRemoteCsrf,
  remoteAccessToken,
  remoteLoopbackRpBinding,
  remoteTokenHash,
  setRemoteSessionCookies,
} from "@/server/remote-session-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const binding = remoteLoopbackRpBinding(request);
    consumeRemoteRateLimit(
      `session.rotate:${binding.origin}`,
      20,
      60_000,
    );
    const csrfToken = assertRemoteCsrf(request);
    const tokenHash = remoteTokenHash(remoteAccessToken(request));
    await ariRuntime.initialize();
    const result = await requireAgentHostClient().rotateRemoteSession({
      tokenHash,
      csrfSecretHash: remoteTokenHash(csrfToken),
      timestamp: new Date().toISOString(),
    });
    const response = NextResponse.json(
      { remoteSession: { schemaVersion: 1, session: result.session } },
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
