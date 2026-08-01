import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { consumeRemoteRateLimit } from "@/server/remote-rate-limit";
import { remoteLoopbackRpBinding } from "@/server/remote-session-security";
import { assertRemoteNetworkRequest } from "@/server/remote-network-policy";
import { consumeRemotePairingInvitation } from "@/server/remote-pairing-invitations";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const inputSchema = z
  .object({
    displayName: z.string().trim().min(1).max(80),
    platform: z.enum(["ios", "android", "desktop", "unknown"]),
    invitationToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/u).optional(),
  })
  .strict();

export async function POST(request: Request) {
  try {
    const networkPolicy = assertRemoteNetworkRequest(request);
    const binding = remoteLoopbackRpBinding(request);
    consumeRemoteRateLimit(
      `pairing.begin:${binding.origin}`,
      5,
      5 * 60_000,
    );
    const input = inputSchema.parse(await request.json());
    if (networkPolicy?.enabled) {
      consumeRemotePairingInvitation(input.invitationToken);
    }
    await ariRuntime.initialize();
    const result = await requireAgentHostClient().beginRemotePairing({
      displayName: input.displayName,
      platform: input.platform,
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
