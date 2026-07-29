import { NextResponse } from "next/server";
import { z } from "zod";

import { TERMINAL_SESSION_PROTOCOL_VERSION } from "@/agent-host/terminal/terminal-protocol";
import {
  assertUnchangedTerminalBinding,
  loadAuthorizedTerminalSession,
} from "@/server/agent-host/terminal-gateway";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z
  .object({
    generation: z.number().int().positive().optional(),
    afterSequence: z.number().int().nonnegative().optional(),
    maxFrames: z.number().int().min(1).max(500).default(100),
    maxBytes: z
      .number()
      .int()
      .min(1024)
      .max(1024 * 1024)
      .default(256 * 1024),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.generation === undefined) !==
      (value.afterSequence === undefined)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "generation and afterSequence must be provided together.",
        path: ["afterSequence"],
      });
    }
  });

export async function GET(
  request: Request,
  context: {
    params: Promise<{ projectId: string; sessionId: string }>;
  },
) {
  try {
    assertLoopbackSameOrigin(request);
    const { projectId, sessionId } = await context.params;
    const url = new URL(request.url);
    const query = querySchema.parse({
      ...(url.searchParams.has("generation")
        ? { generation: Number(url.searchParams.get("generation")) }
        : {}),
      ...(url.searchParams.has("afterSequence")
        ? {
            afterSequence: Number(
              url.searchParams.get("afterSequence"),
            ),
          }
        : {}),
      ...(url.searchParams.has("maxFrames")
        ? { maxFrames: Number(url.searchParams.get("maxFrames")) }
        : {}),
      ...(url.searchParams.has("maxBytes")
        ? { maxBytes: Number(url.searchParams.get("maxBytes")) }
        : {}),
    });
    const { client, session } = await loadAuthorizedTerminalSession(
      projectId,
      sessionId,
      { requireReady: false },
    );
    const result = await client.attachTerminalSession({
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      terminalSessionId: sessionId,
      ...(query.generation !== undefined &&
      query.afterSequence !== undefined
        ? {
            afterCursor: {
              generation: query.generation,
              sequence: query.afterSequence,
            },
          }
        : {}),
      maxFrames: query.maxFrames,
      maxBytes: query.maxBytes,
    });
    assertUnchangedTerminalBinding(projectId, session, result.session);
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiError(error);
  }
}
