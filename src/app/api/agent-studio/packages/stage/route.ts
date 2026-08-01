import { Buffer } from "node:buffer";

import { NextResponse } from "next/server";

import { createAgentPackageBundleStore } from "@/server/agent-studio/bundle-store";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreValidationError } from "@/server/store";
import { agentPackageManifestSchema } from "@/core/agent-package";
import { resolveAgentPackageReviewPolicy } from "@/server/agent-studio/review-policy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_STAGE_BODY_BYTES = 8 * 1024 * 1024;
const bundleStore = createAgentPackageBundleStore();

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const declared = Number(request.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_STAGE_BODY_BYTES) {
      throw new StoreValidationError("Agent package staging input exceeds 8 MiB.");
    }
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > MAX_STAGE_BODY_BYTES) {
      throw new StoreValidationError("Agent package staging input exceeds 8 MiB.");
    }
    let input: unknown;
    try {
      input = JSON.parse(text);
    } catch {
      throw new StoreValidationError("Agent package staging input must be valid JSON.");
    }
    const manifest = agentPackageManifestSchema.parse(
      typeof input === "object" && input && "manifest" in input
        ? (input as { manifest: unknown }).manifest
        : undefined,
    );
    const policy = await resolveAgentPackageReviewPolicy(manifest);
    const receipt = await bundleStore.stage(input, policy);
    return NextResponse.json(
      { receipt },
      { status: 201, headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
