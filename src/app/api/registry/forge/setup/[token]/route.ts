import { NextResponse } from "next/server";
import { z } from "zod";

import { discardForgeConnectionSetup } from "@/server/forge/connection-setup";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { secretStore } from "@/server/secrets/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const paramsSchema = z.object({
  token: z.string().uuid(),
});

export async function DELETE(
  request: Request,
  context: { params: Promise<{ token: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    const { token } = paramsSchema.parse(await context.params);
    await discardForgeConnectionSetup(secretStore, token);
    return NextResponse.json(
      { discarded: true },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
