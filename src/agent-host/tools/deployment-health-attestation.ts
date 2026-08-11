import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalJson, payloadHash } from "../canonical";
import type {
  ManagedToolInvocationResult,
} from "./managed-tool-adapter";
import type { ManagedToolCommandCatalog } from "./managed-tool-command-catalog";
import type { ManagedToolInvocation } from "./managed-tool-invocation-protocol";
import type { ManagedToolRuntime } from "./managed-tool-runtime-protocol";

export const DEPLOYMENT_HEALTH_TOOL_ID = "mcp:deployment-health";
export const DEPLOYMENT_HEALTH_OPERATION = "deployment.health.run";

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const gitHashSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const boundedIdSchema = z.string().trim().min(2).max(160)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const timestampSchema = z.string().datetime({ offset: true });

export const deploymentHealthArgumentsSchema = z.object({
  schemaVersion: z.literal(1),
  profileId: boundedIdSchema,
  phase: z.enum(["pre-deploy", "post-deploy"]),
  expectedCommitSha: gitHashSchema,
}).strict();

const deploymentHealthStructuredResultSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("deployment-health-result"),
  profileId: boundedIdSchema,
  phase: z.enum(["pre-deploy", "post-deploy"]),
  commitSha: gitHashSchema,
  status: z.enum(["passed", "failed"]),
  startedAt: timestampSchema,
  completedAt: timestampSchema,
  checks: z.array(z.object({
    id: boundedIdSchema,
    status: z.enum(["passed", "failed"]),
    durationMs: z.number().int().nonnegative().max(60 * 60 * 1_000),
  }).strict()).min(1).max(100),
}).strict().superRefine((value, context) => {
  if (new Set(value.checks.map((check) => check.id)).size !== value.checks.length) {
    context.addIssue({
      code: "custom",
      path: ["checks"],
      message: "Deployment health check IDs must be unique.",
    });
  }
  const allPassed = value.checks.every((check) => check.status === "passed");
  if ((value.status === "passed") !== allPassed) {
    context.addIssue({
      code: "custom",
      path: ["status"],
      message: "Deployment health status must match all check results.",
    });
  }
  const startedAt = Date.parse(value.startedAt);
  const completedAt = Date.parse(value.completedAt);
  if (completedAt < startedAt || completedAt - startedAt > 60 * 60 * 1_000) {
    context.addIssue({
      code: "custom",
      path: ["completedAt"],
      message: "Deployment health execution time is invalid.",
    });
  }
});

const deploymentHealthMcpResultSchema = z.object({
  content: z.tuple([
    z.object({
      type: z.literal("text"),
      text: z.literal("deployment-health-result"),
    }).strict(),
  ]),
  structuredContent: deploymentHealthStructuredResultSchema,
  isError: z.literal(false).optional(),
}).strict();

const unsignedDeploymentHealthAttestationSchema = z.object({
  schemaVersion: z.literal(1),
  authority: z.literal("ari-managed-tool-health-runner-v1"),
  integrityBoundary: z.literal("host-journal+immutable-bundle-v1"),
  status: z.enum(["passed", "failed"]),
  profileId: boundedIdSchema,
  phase: z.enum(["pre-deploy", "post-deploy"]),
  commitSha: gitHashSchema,
  invocation: z.object({
    invocationId: boundedIdSchema,
    runId: boundedIdSchema,
    taskId: boundedIdSchema,
    attemptId: boundedIdSchema,
    attemptGeneration: z.number().int().positive().safe(),
    packageDigestSha256: hashSchema,
    policyHashSha256: hashSchema,
    inputHashSha256: hashSchema,
    sourceResultHashSha256: hashSchema,
    sourceResultByteCount: z.number().int().nonnegative().max(2 * 1024 * 1024),
  }).strict(),
  runner: z.object({
    toolId: z.literal(DEPLOYMENT_HEALTH_TOOL_ID),
    operation: z.literal(DEPLOYMENT_HEALTH_OPERATION),
    capabilityRegistryRevision: z.number().int().positive().safe(),
    configurationRevision: z.number().int().positive().safe(),
    runtimeRevision: z.number().int().positive().safe(),
    commandRef: z.literal("server-command:mcp:deployment-health"),
    bundleId: boundedIdSchema,
    bundleManifestHash: hashSchema,
    protocolVersion: z.literal("2025-06-18"),
  }).strict(),
  startedAt: timestampSchema,
  completedAt: timestampSchema,
  checks: deploymentHealthStructuredResultSchema.shape.checks,
}).strict();

export const deploymentHealthAttestationSchema =
  unsignedDeploymentHealthAttestationSchema.extend({
    commitment: z.object({
      algorithm: z.literal("sha256"),
      value: hashSchema,
    }).strict(),
  }).strict();

export type DeploymentHealthAttestation = z.infer<
  typeof deploymentHealthAttestationSchema
>;

export function requiresDeploymentHealthSanitization(
  toolId: string,
  operation: string,
) {
  return toolId === DEPLOYMENT_HEALTH_TOOL_ID &&
    operation === DEPLOYMENT_HEALTH_OPERATION;
}

export function sanitizeDeploymentHealthResult(input: {
  catalog: ManagedToolCommandCatalog;
  runtime: ManagedToolRuntime;
  invocation: ManagedToolInvocation;
  operation: string;
  arguments: Readonly<Record<string, unknown>>;
  result: ManagedToolInvocationResult;
}): ManagedToolInvocationResult {
  if (!requiresDeploymentHealthSanitization(
    input.runtime.toolId,
    input.operation,
  )) return input.result;
  if (
    input.runtime.adapterKind !== "mcp-stdio" ||
    input.runtime.workspaceAccess !== "read" ||
    input.runtime.approvalPolicy !== "always" ||
    input.runtime.commandRef !== "server-command:mcp:deployment-health" ||
    input.invocation.state !== "running" ||
    input.invocation.toolId !== input.runtime.toolId ||
    input.invocation.operation !== input.operation ||
    input.invocation.risk !== "R2" ||
    !input.invocation.approvalRequired ||
    !input.invocation.approvalPayloadHashSha256 ||
    !input.invocation.approvalId ||
    input.result.mediaType !== "application/json"
  ) {
    throw new Error("Deployment health runner binding is invalid.");
  }
  const command = input.catalog.resolve(input.runtime.commandRef);
  if (!command) throw new Error("Deployment health runner bundle is unavailable.");
  const argumentsValue = deploymentHealthArgumentsSchema.parse(input.arguments);
  const serializedArguments = canonicalJson(argumentsValue);
  if (
    input.invocation.inputHashSha256 !== payloadHash(argumentsValue) ||
    input.invocation.inputByteCount !== Buffer.byteLength(serializedArguments, "utf8")
  ) {
    throw new Error("Deployment health runner input drifted.");
  }
  const sourceBytes = Buffer.from(input.result.output);
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(sourceBytes);
    const parsed = deploymentHealthMcpResultSchema.parse(JSON.parse(decoded));
    const result = parsed.structuredContent;
    if (
      result.profileId !== argumentsValue.profileId ||
      result.phase !== argumentsValue.phase ||
      result.commitSha !== argumentsValue.expectedCommitSha
    ) {
      throw new Error("Deployment health result does not match its exact request.");
    }
    const unsigned = unsignedDeploymentHealthAttestationSchema.parse({
      schemaVersion: 1,
      authority: "ari-managed-tool-health-runner-v1",
      integrityBoundary: "host-journal+immutable-bundle-v1",
      status: result.status,
      profileId: result.profileId,
      phase: result.phase,
      commitSha: result.commitSha,
      invocation: {
        invocationId: input.invocation.invocationId,
        runId: input.invocation.provenance.runId,
        taskId: input.invocation.provenance.taskId,
        attemptId: input.invocation.provenance.attemptId,
        attemptGeneration: input.invocation.provenance.attemptGeneration,
        packageDigestSha256: input.invocation.provenance.packageDigestSha256,
        policyHashSha256: input.invocation.provenance.policyHashSha256,
        inputHashSha256: input.invocation.inputHashSha256,
        sourceResultHashSha256: createHash("sha256").update(sourceBytes).digest("hex"),
        sourceResultByteCount: sourceBytes.byteLength,
      },
      runner: {
        toolId: input.runtime.toolId,
        operation: input.operation,
        capabilityRegistryRevision: input.runtime.capabilityRegistryRevision,
        configurationRevision: input.runtime.configurationRevision,
        runtimeRevision: input.runtime.runtimeRevision,
        commandRef: command.commandRef,
        bundleId: command.bundleId,
        bundleManifestHash: command.bundleManifestHash,
        protocolVersion: command.protocolVersion,
      },
      startedAt: result.startedAt,
      completedAt: result.completedAt,
      checks: result.checks,
    });
    const attestation = deploymentHealthAttestationSchema.parse({
      ...unsigned,
      commitment: { algorithm: "sha256", value: payloadHash(unsigned) },
    });
    return {
      mediaType: "application/json",
      output: Buffer.from(canonicalJson(attestation), "utf8"),
      usage: input.result.usage,
    };
  } finally {
    sourceBytes.fill(0);
  }
}
