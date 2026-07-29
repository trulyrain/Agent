import { createHash } from "node:crypto";

import { z } from "zod";

import { forgeConnectionRefSchema } from "./forge-read-contract";

const id = z.string().min(1).max(500);
const gitRef = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (value) =>
      !value.startsWith("-") &&
      !value.includes("..") &&
      !value.includes("\\") &&
      !/[\u0000-\u001f\u007f ~^:?*[\\]/u.test(value),
    "Invalid Git ref.",
  );
const objectId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const boundedText = (maximum: number) => z.string().min(1).max(maximum);
export const forgeWriteActionKindSchema = z.enum([
  "push",
  "draft-change-request",
  "comment",
  "pipeline-trigger",
  "pipeline-retry",
  "merge",
  "deploy",
  "delete",
]);

export const forgeWriteActionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("push"),
      repositoryExternalId: id,
      branch: gitRef,
      expectedRemoteSha: objectId.optional(),
      sourceSha: objectId,
      protectedBranch: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      kind: z.literal("draft-change-request"),
      repositoryExternalId: id,
      sourceBranch: gitRef,
      targetBranch: gitRef,
      title: boundedText(1_000),
      description: z.string().max(20_000).default(""),
      targetProtected: z.boolean().default(true),
    })
    .strict(),
  z
    .object({
      kind: z.literal("comment"),
      repositoryExternalId: id,
      subjectKind: z.enum(["issue", "change-request"]),
      subjectIid: z.number().int().positive().safe(),
      body: boundedText(20_000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("pipeline-trigger"),
      repositoryExternalId: id,
      ref: gitRef,
      variables: z
        .record(
          z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u),
          z.string().max(4_096),
        )
        .default({}),
    })
    .strict(),
  z
    .object({
      kind: z.literal("pipeline-retry"),
      repositoryExternalId: id,
      pipelineExternalId: id,
    })
    .strict(),
  z
    .object({
      kind: z.enum(["merge", "deploy", "delete"]),
      repositoryExternalId: id,
      targetExternalId: id,
      protectedTarget: z.boolean().default(true),
    })
    .strict(),
]);

export type ForgeWriteAction = z.infer<typeof forgeWriteActionSchema>;
export type ExecutableForgeWriteAction = Exclude<
  ForgeWriteAction,
  { kind: "merge" | "deploy" | "delete" }
>;

export const forgeApprovalProofSchema = z
  .object({
    approvalId: id,
    actionKind: forgeWriteActionKindSchema,
    payloadHash: z.string().regex(/^[a-f0-9]{64}$/u),
    riskLevel: z.enum(["R2", "R3"]),
    approvedBy: id,
    approvedAt: z.string().datetime({ offset: true }),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type ForgeApprovalProof = z.infer<typeof forgeApprovalProofSchema>;

export const forgeWriteReceiptSchema = z
  .object({
    connection: forgeConnectionRefSchema,
    actionKind: forgeWriteActionKindSchema,
    repositoryExternalId: id,
    correlationKey: z.string().regex(/^[a-f0-9]{64}$/u),
    externalObjectId: id,
    status: z.enum(["applied", "already-applied"]),
    observedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type ForgeWriteReceipt = z.infer<typeof forgeWriteReceiptSchema>;

export interface ForgeWriteAdapter {
  readonly connection: z.infer<typeof forgeConnectionRefSchema>;
  execute(
    action: ExecutableForgeWriteAction,
    correlationKey: string,
  ): Promise<ForgeWriteReceipt>;
  reconcile(
    action: ExecutableForgeWriteAction,
    correlationKey: string,
  ): Promise<ForgeWriteReceipt | undefined>;
}

export function forgePayloadHash(action: ForgeWriteAction): string {
  const parsed = forgeWriteActionSchema.parse(action);
  return createHash("sha256")
    .update(stableJson(parsed), "utf8")
    .digest("hex");
}

export function forgeCorrelationKey(
  connectionId: string,
  connectionRevision: number,
  action: ForgeWriteAction,
  idempotencyKey: string,
): string {
  if (!idempotencyKey || idempotencyKey.length > 500) {
    throw new Error("Invalid Forge idempotency key.");
  }
  return createHash("sha256")
    .update(
      stableJson({
        connectionId,
        connectionRevision,
        payloadHash: forgePayloadHash(action),
        idempotencyKey,
      }),
      "utf8",
    )
    .digest("hex");
}

export function forgeRiskLevel(action: ForgeWriteAction): "R2" | "R3" {
  if (
    action.kind === "merge" ||
    action.kind === "deploy" ||
    action.kind === "delete" ||
    (action.kind === "push" && action.protectedBranch)
  ) {
    return "R3";
  }
  return "R2";
}

export function isExecutableForgeAction(
  action: ForgeWriteAction,
): action is ExecutableForgeWriteAction {
  return !["merge", "deploy", "delete"].includes(action.kind);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
