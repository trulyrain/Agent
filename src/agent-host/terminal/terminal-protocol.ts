import { z } from "zod";

export const TERMINAL_SESSION_PROTOCOL_VERSION = 1 as const;

export const MAX_TERMINAL_INPUT_BYTES = 16 * 1024;
export const MAX_TERMINAL_OUTPUT_FRAME_BYTES = 64 * 1024;
export const MAX_TERMINAL_ATTACH_FRAMES = 500;
export const MAX_TERMINAL_ATTACH_BYTES = 1024 * 1024;

const terminalIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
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
const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/);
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
const terminalFailureCodeSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const idempotencyKeySchema = z
  .string()
  .min(16)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

export const terminalRelativeCwdSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => value === "." || isSafeRelativePath(value), {
    message:
      "relativeCwd must be a normalized slash-separated relative path.",
  });

export const terminalDimensionsSchema = z
  .object({
    columns: z.number().int().min(20).max(500),
    rows: z.number().int().min(5).max(200),
  })
  .strict();

export type TerminalDimensions = z.infer<typeof terminalDimensionsSchema>;

export const terminalSessionStateSchema = z.enum([
  "starting",
  "running",
  "terminating",
  "exited",
  "failed",
  "interrupted",
  "history-only",
]);

export type TerminalSessionState = z.infer<
  typeof terminalSessionStateSchema
>;

export const terminalExitMetadataSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("exited"),
        exitCode: z.number().int().min(-2_147_483_648).max(2_147_483_647),
        occurredAt: timestampSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("failed"),
        exitCode: z
          .number()
          .int()
          .min(-2_147_483_648)
          .max(2_147_483_647)
          .optional(),
        failureCode: terminalFailureCodeSchema,
        occurredAt: timestampSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("interrupted"),
        failureCode: terminalFailureCodeSchema,
        occurredAt: timestampSchema,
      })
      .strict(),
  ]);

export type TerminalExitMetadata = z.infer<
  typeof terminalExitMetadataSchema
>;

export const terminalCapabilitiesSchema = z
  .object({
    canAttach: z.literal(true),
    canInput: z.boolean(),
    canResize: z.boolean(),
    canSignal: z.boolean(),
    canTerminate: z.boolean(),
  })
  .strict();

export const terminalOutputCursorSchema = z
  .object({
    generation: positiveSafeIntegerSchema,
    sequence: nonnegativeSafeIntegerSchema,
  })
  .strict();

export type TerminalOutputCursor = z.infer<
  typeof terminalOutputCursorSchema
>;

export const terminalSessionRecordSchema = z
  .object({
    protocolVersion: z.literal(TERMINAL_SESSION_PROTOCOL_VERSION),
    terminalSessionId: terminalIdentifierSchema,
    projectId: terminalIdentifierSchema,
    workspaceBindingId: terminalIdentifierSchema,
    workspaceBindingRevision: positiveSafeIntegerSchema,
    agentSessionId: terminalIdentifierSchema.optional(),
    shellProfileId: terminalIdentifierSchema,
    relativeCwd: terminalRelativeCwdSchema,
    dimensions: terminalDimensionsSchema,
    generation: positiveSafeIntegerSchema,
    state: terminalSessionStateSchema,
    nextOutputSequence: positiveSafeIntegerSchema,
    lastCheckpointSequence: nonnegativeSafeIntegerSchema,
    capabilities: terminalCapabilitiesSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    lastAttachedAt: timestampSchema.optional(),
    lastOutputAt: timestampSchema.optional(),
    terminal: terminalExitMetadataSchema.optional(),
  })
  .strict()
  .superRefine((session, context) => {
    const isActive = session.state === "running";
    const hasInteractiveCapability =
      session.capabilities.canInput ||
      session.capabilities.canResize ||
      session.capabilities.canSignal ||
      session.capabilities.canTerminate;
    if (isActive !== hasInteractiveCapability) {
      context.addIssue({
        code: "custom",
        path: ["capabilities"],
        message:
          "Interactive capabilities must be enabled exactly for running sessions.",
      });
    }
    if (
      session.lastCheckpointSequence >= session.nextOutputSequence
    ) {
      context.addIssue({
        code: "custom",
        path: ["lastCheckpointSequence"],
        message:
          "lastCheckpointSequence must be lower than nextOutputSequence.",
      });
    }
    if (session.state === "exited" && session.terminal?.kind !== "exited") {
      context.addIssue({
        code: "custom",
        path: ["terminal"],
        message: "Exited sessions require exited terminal metadata.",
      });
    }
    if (session.state === "failed" && session.terminal?.kind !== "failed") {
      context.addIssue({
        code: "custom",
        path: ["terminal"],
        message: "Failed sessions require failed terminal metadata.",
      });
    }
    if (
      session.state === "interrupted" &&
      session.terminal?.kind !== "interrupted"
    ) {
      context.addIssue({
        code: "custom",
        path: ["terminal"],
        message: "Interrupted sessions require interrupted terminal metadata.",
      });
    }
    if (
      session.state === "history-only" &&
      session.terminal === undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["terminal"],
        message: "History-only sessions require terminal metadata.",
      });
    }
    if (
      ["starting", "running", "terminating"].includes(session.state) &&
      session.terminal !== undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["terminal"],
        message: "Active sessions cannot contain terminal metadata.",
      });
    }
  });

export type TerminalSessionRecord = z.infer<
  typeof terminalSessionRecordSchema
>;

export const terminalOutputChannelSchema = z.enum([
  "terminal",
  "system",
]);

const canonicalBase64Schema = z
  .string()
  .min(4)
  .max(Math.ceil(MAX_TERMINAL_OUTPUT_FRAME_BYTES / 3) * 4)
  .regex(
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
  );

export const terminalOutputFrameSchema = z
  .object({
    protocolVersion: z.literal(TERMINAL_SESSION_PROTOCOL_VERSION),
    terminalSessionId: terminalIdentifierSchema,
    generation: positiveSafeIntegerSchema,
    sequence: positiveSafeIntegerSchema,
    channel: terminalOutputChannelSchema,
    dataBase64: canonicalBase64Schema,
    byteCount: z
      .number()
      .int()
      .min(1)
      .max(MAX_TERMINAL_OUTPUT_FRAME_BYTES),
    contentSha256: sha256HexSchema,
    sanitized: z.literal(true),
    occurredAt: timestampSchema,
  })
  .strict()
  .superRefine((frame, context) => {
    if (decodedBase64ByteLength(frame.dataBase64) !== frame.byteCount) {
      context.addIssue({
        code: "custom",
        path: ["byteCount"],
        message: "byteCount must match the decoded frame length.",
      });
    }
  });

export type TerminalOutputFrame = z.infer<
  typeof terminalOutputFrameSchema
>;

export const terminalSessionCreateParamsSchema = z
  .object({
    protocolVersion: z.literal(TERMINAL_SESSION_PROTOCOL_VERSION),
    terminalSessionId: terminalIdentifierSchema,
    projectId: terminalIdentifierSchema,
    workspaceBindingId: terminalIdentifierSchema,
    workspaceBindingRevision: positiveSafeIntegerSchema,
    agentSessionId: terminalIdentifierSchema.optional(),
    shellProfileId: terminalIdentifierSchema,
    relativeCwd: terminalRelativeCwdSchema,
    dimensions: terminalDimensionsSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export type TerminalSessionCreateParams = z.infer<
  typeof terminalSessionCreateParamsSchema
>;

export const terminalSessionCreateResultSchema = z
  .object({
    created: z.boolean(),
    session: terminalSessionRecordSchema,
  })
  .strict();

export const terminalSessionGetParamsSchema = z
  .object({
    protocolVersion: z.literal(TERMINAL_SESSION_PROTOCOL_VERSION),
    terminalSessionId: terminalIdentifierSchema,
  })
  .strict();

export const terminalSessionGetResultSchema = z
  .object({
    session: terminalSessionRecordSchema,
  })
  .strict();

export const terminalSessionListParamsSchema = z
  .object({
    protocolVersion: z.literal(TERMINAL_SESSION_PROTOCOL_VERSION),
    projectId: terminalIdentifierSchema,
    limit: z.number().int().min(1).max(500).default(100),
  })
  .strict();

export const terminalSessionListResultSchema = z
  .object({
    sessions: z.array(terminalSessionRecordSchema).max(500),
  })
  .strict()
  .superRefine((result, context) => {
    const projectIds = new Set(
      result.sessions.map((session) => session.projectId),
    );
    if (projectIds.size > 1) {
      context.addIssue({
        code: "custom",
        path: ["sessions"],
        message: "Listed terminal sessions must belong to one project.",
      });
    }
  });

export const terminalStatusParamsSchema = z
  .object({
    protocolVersion: z.literal(TERMINAL_SESSION_PROTOCOL_VERSION),
  })
  .strict();

export const terminalStatusResultSchema = z
  .object({
    protocolVersion: z.literal(TERMINAL_SESSION_PROTOCOL_VERSION),
    status: z.enum(["ready", "disabled"]),
    reasonCode: z
      .enum([
        "runtime_not_activated",
        "process_supervisor_unavailable",
      ])
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.status === "ready") !==
      (value.reasonCode === undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["reasonCode"],
        message:
          "Disabled terminal status requires a reason and ready status forbids one.",
      });
    }
  });

export const terminalSessionAttachParamsSchema = z
  .object({
    protocolVersion: z.literal(TERMINAL_SESSION_PROTOCOL_VERSION),
    terminalSessionId: terminalIdentifierSchema,
    afterCursor: terminalOutputCursorSchema.optional(),
    maxFrames: z
      .number()
      .int()
      .min(1)
      .max(MAX_TERMINAL_ATTACH_FRAMES)
      .default(100),
    maxBytes: z
      .number()
      .int()
      .min(1024)
      .max(MAX_TERMINAL_ATTACH_BYTES)
      .default(256 * 1024),
  })
  .strict();

const terminalSessionAttachDeltaSchema = z
  .object({
    protocolVersion: z.literal(TERMINAL_SESSION_PROTOCOL_VERSION),
    mode: z.literal("delta"),
    session: terminalSessionRecordSchema,
    frames: z.array(terminalOutputFrameSchema).max(MAX_TERMINAL_ATTACH_FRAMES),
    nextCursor: terminalOutputCursorSchema,
  })
  .strict()
  .superRefine((result, context) => {
    let expectedSequence =
      result.frames.length > 0
        ? result.frames[0].sequence
        : result.nextCursor.sequence + 1;
    let totalBytes = 0;
    for (const [index, frame] of result.frames.entries()) {
      if (
        frame.terminalSessionId !== result.session.terminalSessionId ||
        frame.generation !== result.session.generation
      ) {
        context.addIssue({
          code: "custom",
          path: ["frames", index],
          message: "Frame identity must match the attached session.",
        });
      }
      if (frame.sequence !== expectedSequence) {
        context.addIssue({
          code: "custom",
          path: ["frames", index, "sequence"],
          message: "Attach delta frames must have contiguous sequences.",
        });
      }
      expectedSequence += 1;
      totalBytes += frame.byteCount;
    }
    const lastSequence = result.frames.at(-1)?.sequence;
    if (
      result.nextCursor.generation !== result.session.generation ||
      result.nextCursor.sequence !==
        (lastSequence ?? result.nextCursor.sequence)
    ) {
      context.addIssue({
        code: "custom",
        path: ["nextCursor"],
        message: "nextCursor must match the attached generation and last frame.",
      });
    }
    if (totalBytes > MAX_TERMINAL_ATTACH_BYTES) {
      context.addIssue({
        code: "custom",
        path: ["frames"],
        message: "Attach delta exceeds the bounded byte limit.",
      });
    }
  });

const terminalSessionAttachSnapshotRequiredSchema = z
  .object({
    protocolVersion: z.literal(TERMINAL_SESSION_PROTOCOL_VERSION),
    mode: z.literal("snapshot-required"),
    session: terminalSessionRecordSchema,
    reason: z.enum([
      "stale-cursor",
      "generation-changed",
      "log-replaced",
    ]),
    earliestAvailableCursor: terminalOutputCursorSchema,
    currentCursor: terminalOutputCursorSchema,
  })
  .strict()
  .superRefine((result, context) => {
    if (
      result.earliestAvailableCursor.generation !==
        result.session.generation ||
      result.currentCursor.generation !== result.session.generation ||
      result.earliestAvailableCursor.sequence >
        result.currentCursor.sequence
    ) {
      context.addIssue({
        code: "custom",
        path: ["currentCursor"],
        message: "Snapshot cursors must be ordered in the current generation.",
      });
    }
  });

export const terminalSessionAttachResultSchema = z.discriminatedUnion(
  "mode",
  [
    terminalSessionAttachDeltaSchema,
    terminalSessionAttachSnapshotRequiredSchema,
  ],
);

export type TerminalSessionAttachResult = z.infer<
  typeof terminalSessionAttachResultSchema
>;

const terminalSessionGenerationParamsBase = {
  protocolVersion: z.literal(TERMINAL_SESSION_PROTOCOL_VERSION),
  terminalSessionId: terminalIdentifierSchema,
  generation: positiveSafeIntegerSchema,
};

export const terminalSessionDetachParamsSchema = z
  .object(terminalSessionGenerationParamsBase)
  .strict();

export const terminalSessionDetachResultSchema = z
  .object({
    detached: z.boolean(),
  })
  .strict();

/**
 * This is the only AC-03B protocol payload that may contain raw user input.
 * Callers must keep it outside durable command/outbox/log structures and must
 * not interpolate it into errors or responses.
 */
export const terminalSessionTransientInputParamsSchema = z
  .object({
    ...terminalSessionGenerationParamsBase,
    inputSequence: positiveSafeIntegerSchema,
    idempotencyKey: idempotencyKeySchema,
    data: z
      .string()
      .min(1)
      .refine(
        (value) => Buffer.byteLength(value, "utf8") <= MAX_TERMINAL_INPUT_BYTES,
        `Terminal input must be at most ${MAX_TERMINAL_INPUT_BYTES} UTF-8 bytes.`,
      ),
  })
  .strict();

export type TerminalSessionTransientInputParams = z.infer<
  typeof terminalSessionTransientInputParamsSchema
>;

export const terminalSessionInputResultSchema = z
  .object({
    accepted: z.boolean(),
    inputSequence: positiveSafeIntegerSchema,
    acceptedBytes: z
      .number()
      .int()
      .min(0)
      .max(MAX_TERMINAL_INPUT_BYTES),
  })
  .strict();

export const terminalSessionResizeParamsSchema = z
  .object({
    ...terminalSessionGenerationParamsBase,
    dimensions: terminalDimensionsSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export type TerminalSessionResizeParams = z.infer<
  typeof terminalSessionResizeParamsSchema
>;

export const terminalSessionResizeResultSchema = z
  .object({
    applied: z.boolean(),
    dimensions: terminalDimensionsSchema,
  })
  .strict();

export const terminalSignalSchema = z.enum([
  "interrupt",
  "break",
  "eof",
]);

export const terminalSessionSignalParamsSchema = z
  .object({
    ...terminalSessionGenerationParamsBase,
    signal: terminalSignalSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export type TerminalSessionSignalParams = z.infer<
  typeof terminalSessionSignalParamsSchema
>;

export const terminalSessionSignalResultSchema = z
  .object({
    accepted: z.boolean(),
  })
  .strict();

export const terminalSessionTerminateParamsSchema = z
  .object({
    ...terminalSessionGenerationParamsBase,
    reason: z.enum(["user-request", "agent-request", "host-shutdown"]),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export type TerminalSessionTerminateParams = z.infer<
  typeof terminalSessionTerminateParamsSchema
>;

export const terminalSessionTerminateResultSchema = z
  .object({
    accepted: z.boolean(),
    session: terminalSessionRecordSchema,
  })
  .strict();

export const terminalSessionMethodSchema = z.enum([
  "terminal.status",
  "terminal.session.create",
  "terminal.session.get",
  "terminal.session.list",
  "terminal.session.attach",
  "terminal.session.detach",
  "terminal.session.input",
  "terminal.session.resize",
  "terminal.session.signal",
  "terminal.session.terminate",
]);

export type TerminalSessionMethod = z.infer<
  typeof terminalSessionMethodSchema
>;

function isSafeRelativePath(value: string) {
  if (
    value.includes("\\") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      !segment.includes(":") &&
      !segment.includes("\0"),
  );
}

function decodedBase64ByteLength(value: string) {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}
