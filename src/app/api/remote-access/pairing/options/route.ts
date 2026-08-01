import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { consumeRemoteRateLimit } from "@/server/remote-rate-limit";
import { remoteLoopbackRpBinding } from "@/server/remote-session-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const inputSchema = z
  .object({
    displayName: z.string().trim().min(1).max(80),
    platform: z.enum(["ios", "android", "desktop", "unknown"]),
  })
  .strict();

export async function POST(request: Request) {
  try {
    const binding = remoteLoopbackRpBinding(request);
    consumeRemoteRateLimit(
      `pairing.begin:${binding.origin}`,
      5,
      5 * 60_000,
    );
    const input = inputSchema.parse(await request.json());
    await ariRuntime.initialize();
    const result = await requireAgentHostClient().beginRemotePairing({
      ...input,
      ...binding,
    });
    return NextResponse.json(
      {
        pairing: {
          schemaVersion: 1,
          challengeId: result.challengeId,
          pairingSecret: result.pairingSecret,
          expiresAt: result.expiresAt,
          publicKey: {
            challenge: result.challenge,
            rp: { id: result.rpId, name: "Ari" },
            user: {
              id: result.userId,
              name: "ari-owner",
              displayName: "Ari owner",
            },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
            timeout: 300_000,
            attestation: "none",
            authenticatorSelection: {
              residentKey: "preferred",
              userVerification: "required",
            },
          },
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
