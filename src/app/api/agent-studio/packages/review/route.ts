import { Buffer } from "node:buffer";

import { NextResponse } from "next/server";

import {
  LOCAL_AGENT_PACKAGE_REVIEW_POLICY,
  reviewAgentPackage,
} from "@/core/agent-package";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreValidationError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_REVIEW_BODY_BYTES = 256 * 1024;

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const declared = Number(request.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_REVIEW_BODY_BYTES) {
      throw new StoreValidationError("Agent package review input exceeds 256 KiB.");
    }
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > MAX_REVIEW_BODY_BYTES) {
      throw new StoreValidationError("Agent package review input exceeds 256 KiB.");
    }
    let input: unknown;
    try {
      input = JSON.parse(text);
    } catch {
      throw new StoreValidationError("Agent package review input must be valid JSON.");
    }
    const review = reviewAgentPackage(input, LOCAL_AGENT_PACKAGE_REVIEW_POLICY);
    return NextResponse.json(
      { review },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
