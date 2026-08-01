import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { remoteNetworkPolicy } from "@/server/remote-network-policy";
import { createRemotePairingInvitation } from "@/server/remote-pairing-invitations";
import { assertLoopbackSameOrigin } from "@/server/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    z.object({}).strict().parse(await request.json());
    const policy = remoteNetworkPolicy();
    if (!policy.enabled || !policy.origin) {
      throw new Error("Remote canary configuration is not active.");
    }
    const invitation = createRemotePairingInvitation();
    return NextResponse.json(
      {
        pairingInvitation: {
          schemaVersion: 1,
          expiresAt: invitation.expiresAt,
          url: `${policy.origin}/remote#pair=${invitation.token}`,
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
