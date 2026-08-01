import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { consumeRemoteRateLimit } from "@/server/remote-rate-limit";
import { remoteLoopbackRpBinding } from "@/server/remote-session-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const binary = z.string().regex(/^[A-Za-z0-9_-]+$/).min(16).max(16_384);
const inputSchema = z
  .object({
    challengeId: z.string().uuid(),
    pairingSecret: binary,
    credentialId: binary,
    clientDataJson: binary,
    authenticatorData: binary,
  })
  .strict();

export async function POST(request: Request) {
  try {
    const binding = remoteLoopbackRpBinding(request);
    consumeRemoteRateLimit(
      `pairing.complete:${binding.origin}`,
      10,
      5 * 60_000,
    );
    const input = inputSchema.parse(await request.json());
    await ariRuntime.initialize();
    const result = await requireAgentHostClient().completeRemotePairing({
      ...input,
      ...binding,
    });
    return NextResponse.json(
      { pairing: { schemaVersion: 1, device: result.device } },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
