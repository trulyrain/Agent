import { z } from "zod";

import {
  ORCHESTRATION_PROTOCOL_VERSION,
  orchestrationPlanProposalSchema,
  routeCandidateSchema,
  routeRequestSchema,
} from "./orchestration-protocol-v1";

const id = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const positive = z.number().int().positive().safe();
const timestamp = z.string().datetime({ offset: true });

export const orchestrationHostCommandSchema = z.discriminatedUnion(
  "kind",
  [
    z
      .object({
        kind: z.literal("run.create"),
        runId: id,
        projectId: id,
        threadId: id,
        parentRunId: id.optional(),
        revisionNumber: positive.optional(),
        requestHash: hash,
        policySnapshotHash: hash,
        budgetLimitMicrousd: z.number().int().nonnegative().safe().optional(),
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.literal("plan.propose"),
        plan: orchestrationPlanProposalSchema,
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.literal("plan.approve"),
        runId: id,
        planRevision: positive,
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.literal("attempt.reserve"),
        attemptId: id,
        dispatchId: id,
        runId: id,
        planRevision: positive,
        taskId: id,
        expectedTaskVersion: positive,
        agentDefinitionId: id,
        agentDefinitionRevision: positive,
        runtimeProfileId: id.optional(),
        runtimeProfileRevision: positive.optional(),
        reasoningEffort: z.enum([
          "auto",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "ultra",
        ]),
        routeRequest: routeRequestSchema,
        routeCandidates: z.array(routeCandidateSchema).min(1).max(200),
        ownerHostId: id,
        schedulerEpoch: positive,
        leaseExpiresAtMs: positive,
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.enum(["attempt.dispatched", "attempt.running"]),
        attemptId: id,
        dispatchId: id,
        schedulerEpoch: positive,
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.literal("attempt.complete"),
        attemptId: id,
        dispatchId: id,
        schedulerEpoch: positive,
        evidenceHash: hash,
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.literal("attempt.fail"),
        attemptId: id,
        dispatchId: id,
        schedulerEpoch: positive,
        failureCode: id,
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.literal("task.authorize"),
        runId: id,
        planRevision: positive,
        taskId: id,
        authority: z.enum(["verifier", "main-agent"]),
        evidenceHash: hash,
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.literal("gate.open"),
        gateId: id,
        runId: id,
        planRevision: positive,
        taskId: id.optional(),
        gateKind: z.enum(["clarification", "approval", "budget", "replan"]),
        requestHash: hash,
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.literal("gate.resolve"),
        gateId: id,
        resolutionHash: hash,
        accepted: z.boolean(),
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.literal("usage.settle"),
        usageId: id,
        attemptId: id,
        source: z.enum([
          "provider",
          "runtime",
          "estimated",
          "unavailable",
        ]),
        inputTokens: z.number().int().nonnegative().safe().optional(),
        outputTokens: z.number().int().nonnegative().safe().optional(),
        totalTokens: z.number().int().nonnegative().safe().optional(),
        costMicrousd: z.number().int().nonnegative().safe().optional(),
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.literal("run.complete"),
        runId: id,
        finalEvidenceHash: hash,
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.literal("run.fail"),
        runId: id,
        failureCode: id,
        failureEvidenceHash: hash,
        timestamp,
      })
      .strict(),
    z
      .object({
        kind: z.enum(["run.cancel", "run.pause", "run.resume"]),
        runId: id,
        timestamp,
      })
      .strict(),
  ],
);

export type OrchestrationHostCommand = z.infer<
  typeof orchestrationHostCommandSchema
>;

export const orchestrationCommandParamsSchema = z
  .object({
    protocolVersion: z.literal(ORCHESTRATION_PROTOCOL_VERSION),
    idempotencyKey: z.string().min(8).max(160),
    command: orchestrationHostCommandSchema,
  })
  .strict();

export const orchestrationSnapshotParamsSchema = z
  .object({
    protocolVersion: z.literal(ORCHESTRATION_PROTOCOL_VERSION),
    runId: id,
  })
  .strict();

export const orchestrationThreadHistoryParamsSchema = z
  .object({
    protocolVersion: z.literal(ORCHESTRATION_PROTOCOL_VERSION),
    threadId: id,
  })
  .strict();
