import { z } from "zod";

import {
  agentRoleSchema,
  modelCapabilitySchema,
  runtimeCapabilitySchema,
} from "./registry";

const identifierSchema = z
  .string()
  .trim()
  .min(2)
  .max(160)
  .regex(/^[a-z0-9][a-z0-9._:-]*$/u);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const semverSchema = z
  .string()
  .trim()
  .regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/u);

export const agentPackageRiskSchema = z.enum(["R0", "R1", "R2", "R3"]);
export type AgentPackageRisk = z.infer<typeof agentPackageRiskSchema>;

const packageFileSchema = z
  .object({
    path: z.string().trim().min(1).max(240),
    sha256: digestSchema,
    byteCount: z.number().int().nonnegative().max(16 * 1024 * 1024),
  })
  .strict()
  .superRefine((value, context) => {
    if (!safePackagePath(value.path)) {
      context.addIssue({
        code: "custom",
        message: "Agent package files must use safe package-relative paths.",
        path: ["path"],
      });
    }
  });

const exactHttpsOriginSchema = z
  .string()
  .url()
  .max(2_048)
  .superRefine((value, context) => {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:" ||
      parsed.origin !== value ||
      parsed.pathname !== "/" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      context.addIssue({
        code: "custom",
        message: "Agent package network requests must name an exact HTTPS origin.",
      });
    }
  });

export const agentPackageManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    packageId: identifierSchema,
    version: semverSchema,
    displayName: z.string().trim().min(1).max(160),
    publisher: z
      .object({
        id: identifierSchema,
        displayName: z.string().trim().min(1).max(160),
      })
      .strict(),
    source: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("local-folder"),
          digestSha256: digestSchema,
        })
        .strict(),
      z
        .object({
          kind: z.literal("signed-archive"),
          digestSha256: digestSchema,
          signature: z
            .object({
              algorithm: z.literal("ed25519"),
              keyId: identifierSchema,
              valueBase64: z
                .string()
                .length(88)
                .regex(/^[A-Za-z0-9+/]{86}==$/u),
            })
            .strict(),
        })
        .strict(),
    ]),
    agent: z
      .object({
        roles: z.array(agentRoleSchema).min(1).max(30),
        instructions: z
          .object({
            path: z.literal("instructions.md"),
            sha256: digestSchema,
            byteCount: z.number().int().positive().max(512 * 1024),
          })
          .strict(),
        requiredModelCapabilities: z
          .array(modelCapabilitySchema)
          .max(20)
          .default(["chat"]),
        requestedRuntimeCapabilities: z
          .array(runtimeCapabilitySchema)
          .max(30)
          .default([]),
        requestedTools: z.array(identifierSchema).max(100).default([]),
        secretRequirements: z
          .array(
            z
              .object({
                id: identifierSchema,
                purpose: z.string().trim().min(1).max(300),
              })
              .strict(),
          )
          .max(50)
          .default([]),
        networkOrigins: z.array(exactHttpsOriginSchema).max(50).default([]),
        workspaceAccess: z.enum(["none", "read", "git-worktree"]),
        declaredRisk: agentPackageRiskSchema,
        concurrency: z.number().int().positive().max(100).default(1),
        timeoutMs: z.number().int().positive().max(86_400_000).default(600_000),
        retryLimit: z.number().int().min(0).max(20).default(1),
        budgetUsd: z.number().finite().nonnegative().optional(),
      })
      .strict(),
    files: z.array(packageFileSchema).min(1).max(500),
  })
  .strict()
  .superRefine((value, context) => {
    uniqueStrings(value.agent.roles, context, ["agent", "roles"]);
    uniqueStrings(
      value.agent.requiredModelCapabilities,
      context,
      ["agent", "requiredModelCapabilities"],
    );
    uniqueStrings(
      value.agent.requestedRuntimeCapabilities,
      context,
      ["agent", "requestedRuntimeCapabilities"],
    );
    uniqueStrings(value.agent.requestedTools, context, ["agent", "requestedTools"]);
    uniqueStrings(
      value.agent.secretRequirements.map((item) => item.id),
      context,
      ["agent", "secretRequirements"],
    );
    uniqueStrings(value.agent.networkOrigins, context, ["agent", "networkOrigins"]);
    uniqueStrings(value.files.map((file) => file.path), context, ["files"]);

    const instructions = value.files.find(
      (file) => file.path === value.agent.instructions.path,
    );
    if (
      !instructions ||
      instructions.sha256 !== value.agent.instructions.sha256 ||
      instructions.byteCount !== value.agent.instructions.byteCount
    ) {
      context.addIssue({
        code: "custom",
        message: "The instructions file must match its immutable file inventory entry.",
        path: ["agent", "instructions"],
      });
    }
    const totalBytes = value.files.reduce((total, file) => total + file.byteCount, 0);
    if (totalBytes > 64 * 1024 * 1024) {
      context.addIssue({
        code: "custom",
        message: "The Agent package file inventory exceeds the 64 MiB review limit.",
        path: ["files"],
      });
    }
    if (
      value.agent.workspaceAccess === "git-worktree" &&
      !value.agent.roles.includes("coder")
    ) {
      context.addIssue({
        code: "custom",
        message: "Git worktree access is only valid for a Coder Agent package.",
        path: ["agent", "workspaceAccess"],
      });
    }
    const minimumRisk = minimumDeclaredRisk(value.agent);
    if (riskRank(value.agent.declaredRisk) < riskRank(minimumRisk)) {
      context.addIssue({
        code: "custom",
        message: `The declared Agent package risk understates its requested capabilities; minimum ${minimumRisk} is required.`,
        path: ["agent", "declaredRisk"],
      });
    }
  });

export type AgentPackageManifest = z.infer<typeof agentPackageManifestSchema>;

/**
 * Returns the semantic bytes covered by source.digestSha256. The digest and
 * archive signature are deliberately excluded so the package hash is not
 * circular. File entries are sorted to make independently produced bundles
 * byte-for-byte reproducible.
 */
export function canonicalAgentPackagePayload(
  manifest: AgentPackageManifest,
): string {
  return stableJson({
    schemaVersion: manifest.schemaVersion,
    packageId: manifest.packageId,
    version: manifest.version,
    displayName: manifest.displayName,
    publisher: manifest.publisher,
    sourceKind: manifest.source.kind,
    agent: manifest.agent,
    files: [...manifest.files].sort((left, right) =>
      left.path.localeCompare(right.path, "en"),
    ),
  });
}

export interface AgentPackageReviewPolicy {
  allowUnsignedLocal: boolean;
  verifiedSigningKeyIds: readonly string[];
  registeredToolIds: readonly string[];
  allowedRuntimeCapabilities: readonly z.infer<typeof runtimeCapabilitySchema>[];
  allowedSecretRequirementIds: readonly string[];
  allowedNetworkOrigins: readonly string[];
  allowedWorkspaceAccess: readonly AgentPackageManifest["agent"]["workspaceAccess"][];
  maxRisk: AgentPackageRisk;
}

export type AgentPackageReviewIssueCode =
  | "unsigned_local_source"
  | "signature_unverified"
  | "tool_not_registered"
  | "runtime_capability_not_granted"
  | "secret_not_granted"
  | "network_origin_not_granted"
  | "workspace_access_not_granted"
  | "risk_exceeds_policy";

export interface AgentPackageReviewIssue {
  code: AgentPackageReviewIssueCode;
  target: string;
}

export interface AgentPackageReview {
  schemaVersion: 1;
  decision: "blocked" | "staging-eligible";
  package: {
    packageId: string;
    version: string;
    displayName: string;
    publisherId: string;
    sourceKind: AgentPackageManifest["source"]["kind"];
    digestSha256: string;
    fileCount: number;
    totalBytes: number;
  };
  agent: {
    roles: AgentPackageManifest["agent"]["roles"];
    declaredRisk: AgentPackageRisk;
    workspaceAccess: AgentPackageManifest["agent"]["workspaceAccess"];
    requiredModelCapabilities: AgentPackageManifest["agent"]["requiredModelCapabilities"];
    requestedRuntimeCapabilities: AgentPackageManifest["agent"]["requestedRuntimeCapabilities"];
    requestedTools: string[];
    secretRequirementIds: string[];
    networkOrigins: string[];
  };
  issues: AgentPackageReviewIssue[];
  dispatchAuthorized: false;
}

export class AgentPackagePolicyError extends Error {
  constructor(readonly review: AgentPackageReview) {
    super("The Agent package is not authorized for dispatch.");
    this.name = "AgentPackagePolicyError";
  }
}

export const LOCAL_AGENT_PACKAGE_REVIEW_POLICY: AgentPackageReviewPolicy = {
  allowUnsignedLocal: true,
  verifiedSigningKeyIds: [],
  registeredToolIds: ["web-search"],
  allowedRuntimeCapabilities: ["chat", "json", "tools", "workspace-read"],
  allowedSecretRequirementIds: [],
  allowedNetworkOrigins: [],
  allowedWorkspaceAccess: ["none", "read"],
  maxRisk: "R1",
};

export function reviewAgentPackage(
  input: unknown,
  policy: AgentPackageReviewPolicy,
): AgentPackageReview {
  const manifest = agentPackageManifestSchema.parse(input);
  const issues: AgentPackageReviewIssue[] = [];
  const addMissing = (
    values: readonly string[],
    allowed: readonly string[],
    code: AgentPackageReviewIssueCode,
  ) => {
    const grants = new Set(allowed);
    for (const value of values) {
      if (!grants.has(value)) issues.push({ code, target: value });
    }
  };

  if (manifest.source.kind === "local-folder") {
    if (!policy.allowUnsignedLocal) {
      issues.push({ code: "unsigned_local_source", target: manifest.packageId });
    }
  } else if (!policy.verifiedSigningKeyIds.includes(manifest.source.signature.keyId)) {
    issues.push({
      code: "signature_unverified",
      target: manifest.source.signature.keyId,
    });
  }
  addMissing(
    manifest.agent.requestedTools,
    policy.registeredToolIds,
    "tool_not_registered",
  );
  addMissing(
    manifest.agent.requestedRuntimeCapabilities,
    policy.allowedRuntimeCapabilities,
    "runtime_capability_not_granted",
  );
  addMissing(
    manifest.agent.secretRequirements.map((requirement) => requirement.id),
    policy.allowedSecretRequirementIds,
    "secret_not_granted",
  );
  addMissing(
    manifest.agent.networkOrigins,
    policy.allowedNetworkOrigins,
    "network_origin_not_granted",
  );
  if (!policy.allowedWorkspaceAccess.includes(manifest.agent.workspaceAccess)) {
    issues.push({
      code: "workspace_access_not_granted",
      target: manifest.agent.workspaceAccess,
    });
  }
  if (riskRank(manifest.agent.declaredRisk) > riskRank(policy.maxRisk)) {
    issues.push({ code: "risk_exceeds_policy", target: manifest.agent.declaredRisk });
  }

  return {
    schemaVersion: 1,
    decision: issues.length ? "blocked" : "staging-eligible",
    package: {
      packageId: manifest.packageId,
      version: manifest.version,
      displayName: manifest.displayName,
      publisherId: manifest.publisher.id,
      sourceKind: manifest.source.kind,
      digestSha256: manifest.source.digestSha256,
      fileCount: manifest.files.length,
      totalBytes: manifest.files.reduce((total, file) => total + file.byteCount, 0),
    },
    agent: {
      roles: [...manifest.agent.roles],
      declaredRisk: manifest.agent.declaredRisk,
      workspaceAccess: manifest.agent.workspaceAccess,
      requiredModelCapabilities: [...manifest.agent.requiredModelCapabilities],
      requestedRuntimeCapabilities: [...manifest.agent.requestedRuntimeCapabilities],
      requestedTools: [...manifest.agent.requestedTools],
      secretRequirementIds: manifest.agent.secretRequirements.map((item) => item.id),
      networkOrigins: [...manifest.agent.networkOrigins],
    },
    issues,
    dispatchAuthorized: false,
  };
}

export function assertAgentPackageCanStage(
  input: unknown,
  policy: AgentPackageReviewPolicy,
): AgentPackageReview {
  const review = reviewAgentPackage(input, policy);
  if (review.decision !== "staging-eligible") {
    throw new AgentPackagePolicyError(review);
  }
  return review;
}

function safePackagePath(value: string): boolean {
  if (
    value.includes("\\") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    return false;
  }
  return (
    value === "instructions.md" ||
    value.startsWith("schemas/") ||
    value.startsWith("evaluations/") ||
    value.startsWith("skills/") ||
    value.startsWith("tools/")
  );
}

function uniqueStrings(
  values: readonly string[],
  context: z.RefinementCtx,
  path: Array<string | number>,
): void {
  if (new Set(values).size !== values.length) {
    context.addIssue({
      code: "custom",
      message: "Agent package manifest lists must not contain duplicate values.",
      path,
    });
  }
}

function riskRank(value: AgentPackageRisk): number {
  return Number(value.slice(1));
}

function minimumDeclaredRisk(
  agent: AgentPackageManifest["agent"],
): AgentPackageRisk {
  if (
    agent.secretRequirements.length ||
    agent.networkOrigins.length ||
    agent.workspaceAccess === "git-worktree" ||
    agent.requestedRuntimeCapabilities.some((capability) =>
      capability === "workspace-write" || capability === "shell" || capability === "git"
    )
  ) {
    return "R2";
  }
  if (
    agent.requestedTools.length ||
    agent.workspaceAccess === "read" ||
    agent.requestedRuntimeCapabilities.some((capability) =>
      capability === "tools" || capability === "workspace-read"
    )
  ) {
    return "R1";
  }
  return "R0";
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right, "en"));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
