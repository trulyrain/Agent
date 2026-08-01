import { NextResponse } from "next/server";
import { z } from "zod";

import { agentPackageManifestSchema } from "@/core/agent-package";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { createAgentPackageBundleStore } from "@/server/agent-studio/bundle-store";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { resolveAgentPackageReviewPolicy } from "@/server/agent-studio/review-policy";
import {
  agentCreateSchema,
  RegistryService,
} from "@/server/registry/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const requestSchema = z
  .object({
    manifest: agentPackageManifestSchema,
    expectedCatalogVersion: z.number().int().nonnegative().safe(),
    approvalId: z.string().uuid(),
    idempotencyKey: z.string().trim().min(8).max(160),
    agentSelection: z
      .object({
        allowedRuntimeIds: z.array(z.string().trim().min(1).max(160)).max(100).default([]),
        allowedModelIds: z.array(z.string().trim().min(1).max(160)).max(200).default([]),
        selectionMode: z.enum(["auto", "manual"]).default("auto"),
        fallbackPolicy: z.enum(["none", "same-provider", "policy-routed"]).default("policy-routed"),
        defaultReasoning: z.enum(["auto", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).default("auto"),
        permissionPolicyId: z.enum(["policy:default:ask", "policy:default:auto-safe", "policy:default:full"]).default("policy:default:ask"),
      })
      .strict(),
  })
  .strict();

const bundleStore = createAgentPackageBundleStore();

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = requestSchema.parse(await request.json());
    const policy = await resolveAgentPackageReviewPolicy(input.manifest);
    const { manifest, receipt } = await bundleStore.verifyStagedManifest(input.manifest, policy);
    const instruction = receipt.files.find(
      (file) => file.path === manifest.agent.instructions.path,
    );
    if (!instruction) throw new Error("The staged Agent package instruction blob is unavailable.");

    const agentInput = agentCreateSchema.parse({
      displayName: manifest.displayName,
      roles: manifest.agent.roles,
      enabled: true,
      ...input.agentSelection,
      requiredCapabilities: manifest.agent.requiredModelCapabilities,
      toolAllowlist: manifest.agent.requestedTools,
      workspaceAccess: manifest.agent.workspaceAccess,
      concurrency: manifest.agent.concurrency,
      timeoutMs: manifest.agent.timeoutMs,
      retryLimit: manifest.agent.retryLimit,
      ...(manifest.agent.budgetUsd === undefined
        ? {}
        : { budgetUsd: manifest.agent.budgetUsd }),
    });
    const registry = new RegistryService(ariRuntime.store);
    const agent = await registry.createPackagedAgent(agentInput, {
      packageId: manifest.packageId,
      version: manifest.version,
      digestSha256: manifest.source.digestSha256,
      publisherId: manifest.publisher.id,
      instructionsRef: instruction.blobRef,
      instructionsHash: instruction.sha256,
    });
    const result = await requireAgentHostClient().publishAgentPackage({
      idempotencyKey: input.idempotencyKey,
      expectedCatalogVersion: input.expectedCatalogVersion,
      package: {
        schemaVersion: 1,
        packageId: manifest.packageId,
        version: manifest.version,
        digestSha256: manifest.source.digestSha256,
        publisherId: manifest.publisher.id,
        sourceKind: manifest.source.kind,
        agentDefinitionId: agent.id,
        agentDefinitionRevision: agent.revision,
        instructionsSha256: instruction.sha256,
        instructionsBlobRef: instruction.blobRef,
        declaredRisk: manifest.agent.declaredRisk,
        workspaceAccess: manifest.agent.workspaceAccess,
        requestedTools: manifest.agent.requestedTools,
        requestedRuntimeCapabilities: manifest.agent.requestedRuntimeCapabilities,
        approvalId: input.approvalId,
        // The staging receipt is immutable, making retries produce the exact
        // same Host command payload instead of a time-dependent conflict.
        publishedAt: receipt.stagedAt,
      },
    });
    return NextResponse.json(
      { catalog: result.catalog, replayed: result.replayed },
      { status: result.replayed ? 200 : 201, headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}
