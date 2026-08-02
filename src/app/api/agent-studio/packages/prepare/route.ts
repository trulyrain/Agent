import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { NextResponse } from "next/server";
import { z } from "zod";

import {
  agentPackageManifestSchema,
  canonicalAgentPackagePayload,
  reviewAgentPackage,
  type AgentPackageManifest,
} from "@/core/agent-package";
import { agentRoleSchema, modelCapabilitySchema } from "@/core/registry";
import { createAgentPackageBundleStore } from "@/server/agent-studio/bundle-store";
import { resolveAgentPackageReviewPolicy } from "@/server/agent-studio/review-policy";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreValidationError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 768 * 1024;
const inputSchema = z
  .object({
    packageId: z.string().trim().min(2).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/u),
    version: z.string().trim().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/u),
    displayName: z.string().trim().min(1).max(160),
    publisherId: z.string().trim().min(2).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/u).default("publisher:local"),
    publisherName: z.string().trim().min(1).max(160).default("Local user"),
    roles: z.array(agentRoleSchema).min(1).max(30),
    instructions: z.string().min(1).max(512 * 1024),
    requiredModelCapabilities: z.array(modelCapabilitySchema).max(20).default(["chat"]),
    webSearch: z.boolean().default(false),
    requestedTools: z.array(z.string().trim().min(2).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/u)).max(100).default([]),
    workspaceAccess: z.enum(["none", "read"]).default("none"),
    concurrency: z.number().int().positive().max(8).default(1),
    timeoutMs: z.number().int().positive().max(86_400_000).default(600_000),
    retryLimit: z.number().int().min(0).max(5).default(1),
    budgetUsd: z.number().finite().nonnegative().optional(),
  })
  .strict();

const bundleStore = createAgentPackageBundleStore();

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
      throw new StoreValidationError("Agent Studio draft exceeds 768 KiB.");
    }
    let candidate: unknown;
    try {
      candidate = JSON.parse(text);
    } catch {
      throw new StoreValidationError("Agent Studio draft must be valid JSON.");
    }
    const input = inputSchema.parse(candidate);
    const instructionBytes = Buffer.from(input.instructions, "utf8");
    const instructionHash = sha256(instructionBytes);
    const runtimeCapabilities = [
      "chat" as const,
      ...(input.webSearch || input.requestedTools.length ? ["tools" as const] : []),
      ...(input.workspaceAccess === "read" ? ["workspace-read" as const] : []),
    ];
    const manifest: AgentPackageManifest = {
      schemaVersion: 1,
      packageId: input.packageId,
      version: input.version,
      displayName: input.displayName,
      publisher: { id: input.publisherId, displayName: input.publisherName },
      source: { kind: "local-folder", digestSha256: "0".repeat(64) },
      agent: {
        roles: input.roles,
        instructions: {
          path: "instructions.md",
          sha256: instructionHash,
          byteCount: instructionBytes.byteLength,
        },
        requiredModelCapabilities: [
          ...new Set([
            ...input.requiredModelCapabilities,
            ...(input.webSearch || input.requestedTools.length ? ["tools" as const] : []),
          ]),
        ],
        requestedRuntimeCapabilities: runtimeCapabilities,
        requestedTools: [...new Set([...(input.webSearch ? ["web-search"] : []), ...input.requestedTools])],
        secretRequirements: [],
        networkOrigins: [],
        workspaceAccess: input.workspaceAccess,
        declaredRisk:
          input.webSearch || input.requestedTools.length || input.workspaceAccess === "read" ? "R1" : "R0",
        concurrency: input.concurrency,
        timeoutMs: input.timeoutMs,
        retryLimit: input.retryLimit,
        ...(input.budgetUsd === undefined ? {} : { budgetUsd: input.budgetUsd }),
      },
      files: [{
        path: "instructions.md",
        sha256: instructionHash,
        byteCount: instructionBytes.byteLength,
      }],
    };
    manifest.source.digestSha256 = sha256(
      Buffer.from(canonicalAgentPackagePayload(manifest), "utf8"),
    );
    const parsedManifest = agentPackageManifestSchema.parse(manifest);
    const policy = await resolveAgentPackageReviewPolicy(parsedManifest);
    const review = reviewAgentPackage(parsedManifest, policy);
    const receipt = await bundleStore.stage({
      manifest: parsedManifest,
      files: [{
        path: "instructions.md",
        contentBase64: instructionBytes.toString("base64"),
      }],
    }, policy);
    return NextResponse.json(
      { manifest: parsedManifest, review, receipt },
      { status: 201, headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
