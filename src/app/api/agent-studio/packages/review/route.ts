import { Buffer } from "node:buffer";

import { NextResponse } from "next/server";

import { agentPackageManifestSchema, reviewAgentPackage } from "@/core/agent-package";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreValidationError } from "@/server/store";
import { resolveAgentPackageReviewPolicy } from "@/server/agent-studio/review-policy";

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
    const manifest = agentPackageManifestSchema.parse(input);
    const policy = await resolveAgentPackageReviewPolicy(manifest);
    const review = reviewAgentPackage(manifest, policy);
    return NextResponse.json(
      { review },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
