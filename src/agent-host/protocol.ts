import { z } from "zod";

export const AGENT_HOST_PROTOCOL_VERSION = 2 as const;
export const AGENT_HOST_SCHEMA_VERSION = 2 as const;
export const AGENT_HOST_VERSION = "0.2.0-ac03a";

const MAX_RUNTIME_PROMPT_BYTES = 50 * 1024 * 1024;
const MAX_RUNTIME_FRAME_PAYLOAD_BYTES = 1024 * 1024;
const MAX_RUNTIME_FINAL_RESPONSE_BYTES = 256 * 1024;
const MAX_RUNTIME_FAILURE_DETAIL_BYTES = 2_000;
const MAX_RUNTIME_OUTPUT_PAGE_SIZE = 500;

const runtimeIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const runtimeModelSchema = z
  .string()
  .min(1)
  .max(300)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/);
const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/);
const positiveSafeIntegerSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
const nonnegativeSafeIntegerSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);
const timestampSchema = z
  .string()
  .max(64)
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/,
  )
  .refine(
    (value) => Number.isFinite(Date.parse(value)),
    "Timestamp must be a valid ISO-8601 instant.",
  );

export const runtimeReasoningEffortSchema = z.enum([
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

export type RuntimeReasoningEffort = z.infer<
  typeof runtimeReasoningEffortSchema
>;

export const runtimeSessionStateSchema = z.enum([
  "queued",
  "starting",
  "running",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export type RuntimeSessionState = z.infer<typeof runtimeSessionStateSchema>;

const runtimeProvenanceSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
    runtimeKind: z.literal("codex-cli"),
    projectId: runtimeIdentifierSchema,
    threadId: runtimeIdentifierSchema,
    runId: runtimeIdentifierSchema.optional(),
    taskId: runtimeIdentifierSchema.optional(),
    attemptId: runtimeIdentifierSchema.optional(),
    agentSessionId: runtimeIdentifierSchema.optional(),
    runtimeProfileId: runtimeIdentifierSchema,
    runtimeProfileRevision: positiveSafeIntegerSchema,
    modelProfileId: runtimeIdentifierSchema,
    modelProfileRevision: positiveSafeIntegerSchema,
    requestedModel: runtimeModelSchema,
    resolvedModel: runtimeModelSchema,
    requestedReasoning: runtimeReasoningEffortSchema,
    resolvedReasoning: runtimeReasoningEffortSchema,
    workspaceBindingId: runtimeIdentifierSchema,
    permissionPolicyId: runtimeIdentifierSchema,
    permissionPolicyHash: sha256HexSchema,
    effectiveSandbox: z.literal("read-only"),
    promptHash: sha256HexSchema,
    promptByteCount: nonnegativeSafeIntegerSchema.max(
      MAX_RUNTIME_PROMPT_BYTES,
    ),
  })
  .strict();

/**
 * The only client-controlled launch values accepted by Agent Host. The prompt
 * body, process policy, scheduler ownership, executable, argv, environment and
 * canonical workspace are deliberately absent and rejected by `.strict()`.
 */
export const runtimeSessionStartParamsSchema = runtimeProvenanceSchema;

export type RuntimeSessionStartParams = z.infer<
  typeof runtimeSessionStartParamsSchema
>;

export const runtimeSessionGetParamsSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
  })
  .strict();

export type RuntimeSessionGetParams = z.infer<
  typeof runtimeSessionGetParamsSchema
>;

export const runtimeSessionOutputParamsSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
    generation: positiveSafeIntegerSchema,
    afterSequence: nonnegativeSafeIntegerSchema.default(0),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_RUNTIME_OUTPUT_PAGE_SIZE)
      .default(100),
  })
  .strict();

export type RuntimeSessionOutputParams = z.infer<
  typeof runtimeSessionOutputParamsSchema
>;

export const runtimeSessionCancelParamsSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
    generation: positiveSafeIntegerSchema,
  })
  .strict();

export type RuntimeSessionCancelParams = z.infer<
  typeof runtimeSessionCancelParamsSchema
>;

const runtimeOutputCheckpointSchema = z
  .object({
    sequence: nonnegativeSafeIntegerSchema,
    hash: sha256HexSchema.optional(),
  })
  .strict()
  .superRefine((checkpoint, context) => {
    if (checkpoint.sequence > 0 && !checkpoint.hash) {
      context.addIssue({
        code: "custom",
        message: "A non-empty output checkpoint requires a SHA-256 hash.",
        path: ["hash"],
      });
    }
  });

const runtimeFinalResponseSchema = z
  .object({
    text: boundedUtf8Text(MAX_RUNTIME_FINAL_RESPONSE_BYTES),
    finishReason: z.enum(["stop", "length", "error", "cancelled"]),
  })
  .strict();

const runtimeReportedUsageSchema = z
  .object({
    source: z.enum(["cli_reported", "unavailable"]),
    inputTokens: nonnegativeSafeIntegerSchema.optional(),
    outputTokens: nonnegativeSafeIntegerSchema.optional(),
    totalTokens: nonnegativeSafeIntegerSchema.optional(),
    cachedInputTokens: nonnegativeSafeIntegerSchema.optional(),
    reasoningTokens: nonnegativeSafeIntegerSchema.optional(),
  })
  .strict()
  .superRefine((usage, context) => {
    if (
      usage.totalTokens !== undefined &&
      usage.inputTokens !== undefined &&
      usage.outputTokens !== undefined &&
      usage.totalTokens < usage.inputTokens + usage.outputTokens
    ) {
      context.addIssue({
        code: "custom",
        message: "Total tokens cannot be smaller than input plus output tokens.",
        path: ["totalTokens"],
      });
    }
    if (
      usage.cachedInputTokens !== undefined &&
      usage.inputTokens !== undefined &&
      usage.cachedInputTokens > usage.inputTokens
    ) {
      context.addIssue({
        code: "custom",
        message: "Cached input tokens cannot exceed input tokens.",
        path: ["cachedInputTokens"],
      });
    }
  });

/**
 * Safe Agent Host RPC projection. Host owner IDs and scheduler lease epochs are
 * intentionally not part of this client-visible record.
 */
export const runtimeSessionRecordSchema = runtimeProvenanceSchema
  .extend({
    generation: positiveSafeIntegerSchema,
    state: runtimeSessionStateSchema,
    version: positiveSafeIntegerSchema,
    processId: positiveSafeIntegerSchema.optional(),
    exitCode: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
    failureCode: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/)
      .optional(),
    sanitizedFailureDetail: boundedUtf8Text(
      MAX_RUNTIME_FAILURE_DETAIL_BYTES,
    ).optional(),
    lastOutputSequence: nonnegativeSafeIntegerSchema,
    outputCheckpoint: runtimeOutputCheckpointSchema,
    sanitizedFinalResponse: runtimeFinalResponseSchema.optional(),
    sanitizedReportedUsage: runtimeReportedUsageSchema.optional(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    startedAt: timestampSchema.optional(),
    cancelRequestedAt: timestampSchema.optional(),
    cancelledAt: timestampSchema.optional(),
    interruptedAt: timestampSchema.optional(),
    completedAt: timestampSchema.optional(),
  })
  .strict()
  .superRefine((session, context) => {
    if (session.outputCheckpoint.sequence > session.lastOutputSequence) {
      context.addIssue({
        code: "custom",
        message: "The output checkpoint cannot exceed the last output sequence.",
        path: ["outputCheckpoint", "sequence"],
      });
    }
    if (session.state === "completed" && session.exitCode !== 0) {
      context.addIssue({
        code: "custom",
        message: "A completed runtime session must have exit code 0.",
        path: ["exitCode"],
      });
    }
    if (
      (session.state === "failed" || session.state === "interrupted") &&
      !session.failureCode
    ) {
      context.addIssue({
        code: "custom",
        message: "Failed and interrupted runtime sessions require a failure code.",
        path: ["failureCode"],
      });
    }
  });

export type RuntimeSessionRecordDto = z.infer<
  typeof runtimeSessionRecordSchema
>;

export const runtimeSessionStartResultSchema = z
  .object({
    session: runtimeSessionRecordSchema,
    replayed: z.boolean(),
  })
  .strict();

export type RuntimeSessionStartResultDto = z.infer<
  typeof runtimeSessionStartResultSchema
>;

export const runtimeSessionGetResultSchema = z
  .object({
    session: runtimeSessionRecordSchema,
  })
  .strict();

export type RuntimeSessionGetResult = z.infer<
  typeof runtimeSessionGetResultSchema
>;

export const framedLogKindSchema = z.enum([
  "status",
  "stdout",
  "stderr",
  "message",
  "usage",
  "terminal",
]);

export type FramedLogKindDto = z.infer<typeof framedLogKindSchema>;

const framedLogCursorSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
    generation: positiveSafeIntegerSchema,
    sequence: nonnegativeSafeIntegerSchema,
  })
  .strict();

const framedLogFrameSchema = framedLogCursorSchema
  .extend({
    sequence: positiveSafeIntegerSchema,
    kind: framedLogKindSchema,
    byteLength: nonnegativeSafeIntegerSchema.max(
      MAX_RUNTIME_FRAME_PAYLOAD_BYTES,
    ),
    sha256: sha256HexSchema,
    payload: boundedUtf8Text(MAX_RUNTIME_FRAME_PAYLOAD_BYTES),
  })
  .strict()
  .superRefine((frame, context) => {
    if (Buffer.byteLength(frame.payload, "utf8") !== frame.byteLength) {
      context.addIssue({
        code: "custom",
        message: "The frame byte length does not match its payload.",
        path: ["byteLength"],
      });
    }
  });

const framedLogGapSchema = z
  .object({
    reason: z.enum([
      "cursor-ahead",
      "generation-gap",
      "generation-mismatch",
      "generation-regression",
      "hash-mismatch",
      "length-mismatch",
      "malformed-frame",
      "payload-too-large",
      "sequence-gap",
      "session-mismatch",
    ]),
    expectedGeneration: positiveSafeIntegerSchema.optional(),
    actualGeneration: positiveSafeIntegerSchema.optional(),
    expectedSequence: nonnegativeSafeIntegerSchema.optional(),
    actualSequence: nonnegativeSafeIntegerSchema.optional(),
    byteOffset: nonnegativeSafeIntegerSchema,
  })
  .strict();

export const framedLogPageSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
    generation: positiveSafeIntegerSchema,
    frames: z.array(framedLogFrameSchema).max(MAX_RUNTIME_OUTPUT_PAGE_SIZE),
    cursor: framedLogCursorSchema,
    nextSequence: positiveSafeIntegerSchema,
    hasMore: z.boolean(),
    tornTail: z.boolean(),
    gap: framedLogGapSchema.optional(),
  })
  .strict()
  .superRefine((page, context) => {
    if (
      page.cursor.sessionId !== page.sessionId ||
      page.cursor.generation !== page.generation
    ) {
      context.addIssue({
        code: "custom",
        message: "The output cursor must identify the enclosing session generation.",
        path: ["cursor"],
      });
    }
    for (const [index, frame] of page.frames.entries()) {
      if (
        frame.sessionId !== page.sessionId ||
        frame.generation !== page.generation
      ) {
        context.addIssue({
          code: "custom",
          message: "Every output frame must identify the enclosing session generation.",
          path: ["frames", index],
        });
      }
    }
    const lastFrame = page.frames.at(-1);
    if (lastFrame && lastFrame.sequence !== page.cursor.sequence) {
      context.addIssue({
        code: "custom",
        message: "The output cursor must end at the final returned frame.",
        path: ["cursor", "sequence"],
      });
    }
    if (page.nextSequence !== page.cursor.sequence + 1) {
      context.addIssue({
        code: "custom",
        message: "The next output sequence must immediately follow the cursor.",
        path: ["nextSequence"],
      });
    }
  });

export type FramedLogPageDto = z.infer<typeof framedLogPageSchema>;

export const runtimeSessionOutputResultSchema = framedLogPageSchema;

export type RuntimeSessionOutputResult = z.infer<
  typeof runtimeSessionOutputResultSchema
>;

export const runtimeSessionCancelResultSchema = z
  .object({
    session: runtimeSessionRecordSchema,
    cancellationRequested: z.boolean(),
  })
  .strict();

export type RuntimeSessionCancelResult = z.infer<
  typeof runtimeSessionCancelResultSchema
>;

export const rpcMethodSchema = z.enum([
  "host.status",
  "lease.acquire",
  "lease.renew",
  "lease.release",
  "state.transition",
  "outbox.list",
  "outbox.ack",
  "migration.dryRun",
  "migration.commit",
  "migration.rollback",
  "runtime.session.start",
  "runtime.session.get",
  "runtime.session.output",
  "runtime.session.cancel",
]);

export type RpcMethod = z.infer<typeof rpcMethodSchema>;

export const rpcRequestSchema = z
  .object({
    protocolVersion: z.literal(AGENT_HOST_PROTOCOL_VERSION),
    requestId: z.string().trim().min(1).max(160),
    method: rpcMethodSchema,
    idempotencyKey: z
      .string()
      .regex(
        /^(?!((?:sk|api[-_]?key|token|bearer|password|secret)[._:-]))[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/i,
        "The idempotency key must be an opaque identifier.",
      )
      .optional(),
    params: z.unknown().default({}),
  })
  .strict()
  .superRefine((request, context) => {
    if (
      request.method === "runtime.session.start" &&
      !request.idempotencyKey
    ) {
      context.addIssue({
        code: "custom",
        message: "runtime.session.start requires an idempotency key.",
        path: ["idempotencyKey"],
      });
    }

    const runtimeParamsSchema = runtimeParamsSchemaFor(request.method);
    if (!runtimeParamsSchema) return;
    const parsed = runtimeParamsSchema.safeParse(request.params);
    if (parsed.success) return;
    for (const issue of parsed.error.issues) {
      context.addIssue({
        code: "custom",
        message: issue.message,
        path: ["params", ...issue.path],
      });
    }
  });

export type RpcRequest = z.infer<typeof rpcRequestSchema>;

export const rpcSuccessSchema = z
  .object({
    protocolVersion: z.literal(AGENT_HOST_PROTOCOL_VERSION),
    requestId: z.string().trim().min(1).max(160),
    ok: z.literal(true),
    result: z.unknown(),
  })
  .strict();

export type RpcSuccess = z.infer<typeof rpcSuccessSchema>;

export const rpcFailureSchema = z
  .object({
    protocolVersion: z.literal(AGENT_HOST_PROTOCOL_VERSION),
    requestId: z.string().trim().min(1).max(160),
    ok: z.literal(false),
    error: z
      .object({
        code: z.string().trim().min(1).max(160),
        message: z.string().min(1).max(2_000),
      })
      .strict(),
  })
  .strict();

export type RpcFailure = z.infer<typeof rpcFailureSchema>;

export const rpcResponseSchema = z.discriminatedUnion("ok", [
  rpcSuccessSchema,
  rpcFailureSchema,
]);

export type RpcResponse = z.infer<typeof rpcResponseSchema>;

export interface AgentHostSafeHealth {
  status: "ok" | "degraded";
  hostVersion: string;
  protocolVersion: number;
  schemaVersion: number;
  hostId: string;
  pid: number;
  startedAt: string;
  database: "ready" | "degraded";
  lease: { held: boolean; epoch?: number; expiresAt?: string };
}

function runtimeParamsSchemaFor(method: RpcMethod): z.ZodType | undefined {
  switch (method) {
    case "runtime.session.start":
      return runtimeSessionStartParamsSchema;
    case "runtime.session.get":
      return runtimeSessionGetParamsSchema;
    case "runtime.session.output":
      return runtimeSessionOutputParamsSchema;
    case "runtime.session.cancel":
      return runtimeSessionCancelParamsSchema;
    default:
      return undefined;
  }
}

function boundedUtf8Text(maximumBytes: number) {
  return z
    .string()
    .refine((value) => !value.includes("\0"), "Text cannot contain NUL bytes.")
    .refine(
      (value) => Buffer.byteLength(value, "utf8") <= maximumBytes,
      `Text cannot exceed ${maximumBytes} UTF-8 bytes.`,
    );
}
