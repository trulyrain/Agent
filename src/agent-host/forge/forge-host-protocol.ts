import { z } from "zod";

import {
  forgeApprovalProofSchema,
  forgeWriteActionKindSchema,
  forgeWriteActionSchema,
} from "./forge-write-contract";

export const FORGE_HOST_PROTOCOL_VERSION = 1 as const;

const identifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u);
const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/u);
const timestampSchema = z.string().datetime({ offset: true });

export const forgeActionExecuteParamsSchema = z
  .object({
    protocolVersion: z.literal(FORGE_HOST_PROTOCOL_VERSION),
    actionId: identifierSchema,
    projectId: identifierSchema,
    runId: identifierSchema,
    connectionId: identifierSchema,
    connectionRevision: z.number().int().positive().safe(),
    action: forgeWriteActionSchema,
    approval: forgeApprovalProofSchema,
    idempotencyKey: idempotencyKeySchema,
    timestamp: timestampSchema,
  })
  .strict();

export type ForgeActionExecuteParams = z.infer<
  typeof forgeActionExecuteParamsSchema
>;

export const forgeActionGetParamsSchema = z
  .object({
    protocolVersion: z.literal(FORGE_HOST_PROTOCOL_VERSION),
    actionId: identifierSchema,
  })
  .strict();

export type ForgeActionGetParams = z.infer<
  typeof forgeActionGetParamsSchema
>;

export const forgeActionListParamsSchema = z
  .object({
    protocolVersion: z.literal(FORGE_HOST_PROTOCOL_VERSION),
    runId: identifierSchema,
    limit: z.number().int().min(1).max(100).default(50),
  })
  .strict();

export type ForgeActionListParams = z.infer<
  typeof forgeActionListParamsSchema
>;

export const forgeActionRecordSchema = z
  .object({
    actionId: identifierSchema,
    projectId: identifierSchema,
    runId: identifierSchema,
    connectionId: identifierSchema,
    connectionRevision: z.number().int().positive().safe(),
    forgeKind: z.enum(["github", "gitlab"]),
    repositoryExternalId: z.string().min(1).max(500),
    actionKind: forgeWriteActionKindSchema,
    riskLevel: z.enum(["R2", "R3"]),
    payloadHash: z.string().regex(/^[a-f0-9]{64}$/u),
    correlationKey: z.string().regex(/^[a-f0-9]{64}$/u),
    state: z.enum([
      "reserved",
      "executing",
      "reconcile-required",
      "applied",
      "failed",
    ]),
    version: z.number().int().positive().safe(),
    externalObjectId: z.string().min(1).max(500).optional(),
    failureCode: z.string().min(1).max(200).optional(),
  })
  .strict();

export const forgeActionExecuteResultSchema = z
  .object({
    protocolVersion: z.literal(FORGE_HOST_PROTOCOL_VERSION),
    action: forgeActionRecordSchema,
  })
  .strict();

export type ForgeActionExecuteResult = z.infer<
  typeof forgeActionExecuteResultSchema
>;

export const forgeActionGetResultSchema = z
  .object({
    protocolVersion: z.literal(FORGE_HOST_PROTOCOL_VERSION),
    action: forgeActionRecordSchema,
  })
  .strict();

export type ForgeActionGetResult = z.infer<
  typeof forgeActionGetResultSchema
>;

export const forgeActionAuditRecordSchema = z
  .object({
    actionId: identifierSchema,
    runId: identifierSchema,
    connectionId: identifierSchema,
    forgeKind: z.enum(["github", "gitlab"]),
    actionKind: forgeWriteActionKindSchema,
    riskLevel: z.enum(["R2", "R3"]),
    payloadHash: z.string().regex(/^[a-f0-9]{64}$/u),
    state: z.enum([
      "reserved",
      "executing",
      "reconcile-required",
      "applied",
      "failed",
    ]),
    version: z.number().int().positive().safe(),
    externalReceiptHash: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    externalObjectId: z.string().min(1).max(500).optional(),
    failureCode: z.string().min(1).max(200).optional(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    terminalAt: timestampSchema.optional(),
  })
  .strict();

export const forgeActionListResultSchema = z
  .object({
    protocolVersion: z.literal(FORGE_HOST_PROTOCOL_VERSION),
    runId: identifierSchema,
    actions: z.array(forgeActionAuditRecordSchema).max(100),
  })
  .strict();

export type ForgeActionListResult = z.infer<
  typeof forgeActionListResultSchema
>;
