import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";

import { z } from "zod";

import { payloadHash } from "../canonical";
import { AgentHostError } from "../errors";
import {
  runtimeSessionStartParamsSchema,
  type RuntimeSessionStartParams,
} from "../protocol";
import {
  DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES,
  RuntimeInputBroker,
  type RuntimeInputTicket,
} from "./input-broker";
import {
  RuntimeLaunchTicketRegistry,
  type RuntimeLaunchTicketClaim,
  type RuntimeLaunchTicketReceipt,
} from "./launch-ticket";
import type { SafeRuntimeLaunchSpec } from "./supervisor";

const RUNTIME_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const DEFAULT_MAX_ENTRIES = 128;
const HARD_MAX_ENTRIES = 1_024;

const runtimeIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(RUNTIME_IDENTIFIER);
const positiveSafeIntegerSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);

/**
 * Server-only metadata for an ephemeral Runtime hand-off. `workspacePath`
 * is accepted only long enough to canonicalize and issue the launch ticket;
 * neither the coordinator entry nor its receipt retains the raw path.
 */
export const runtimeStageMetadataSchema = z
  .object({
    schemaVersion: z.literal(1),
    start: runtimeSessionStartParamsSchema,
    generation: z.literal(1),
    responseId: runtimeIdentifierSchema,
    agentDefinitionId: runtimeIdentifierSchema,
    agentDefinitionRevision: positiveSafeIntegerSchema,
    workspaceBindingRevision: positiveSafeIntegerSchema,
    workspacePath: z.string().min(1).max(4_096),
  })
  .strict();

export type RuntimeStageMetadata = z.infer<
  typeof runtimeStageMetadataSchema
>;

export interface RuntimeStageReceipt {
  schemaVersion: 2;
  sessionId: string;
  responseId: string;
  generation: 1;
  agentDefinitionId: string;
  agentDefinitionRevision: number;
  workspaceBindingId: string;
  workspaceBindingRevision: number;
  metadataHash: string;
  promptHash: string;
  promptByteCount: number;
  canonicalWorkspaceHash: string;
  canonicalWorkspaceByteCount: number;
  expiresAtMs: number;
}

export interface RuntimeStageResult {
  receipt: RuntimeStageReceipt;
  replayed: boolean;
}

export const runtimeStageReceiptSchema = z
  .object({
    schemaVersion: z.literal(2),
    sessionId: runtimeIdentifierSchema,
    responseId: runtimeIdentifierSchema,
    generation: z.literal(1),
    agentDefinitionId: runtimeIdentifierSchema,
    agentDefinitionRevision: positiveSafeIntegerSchema,
    workspaceBindingId: runtimeIdentifierSchema,
    workspaceBindingRevision: positiveSafeIntegerSchema,
    metadataHash: z.string().regex(SHA256_HEX),
    promptHash: z.string().regex(SHA256_HEX),
    promptByteCount: z
      .number()
      .int()
      .nonnegative()
      .max(DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES),
    canonicalWorkspaceHash: z.string().regex(SHA256_HEX),
    canonicalWorkspaceByteCount: z
      .number()
      .int()
      .positive()
      .max(32 * 1024),
    expiresAtMs: positiveSafeIntegerSchema,
  })
  .strict();

export const runtimeStageResultSchema = z
  .object({
    receipt: runtimeStageReceiptSchema,
    replayed: z.boolean(),
  })
  .strict();

export const runtimeStageDiscardParamsSchema = z
  .object({
    schemaVersion: z.literal(1),
    sessionId: runtimeIdentifierSchema,
    metadataHash: z.string().regex(SHA256_HEX),
  })
  .strict();

export const runtimeStageDiscardResultSchema = z
  .object({
    discarded: z.boolean(),
  })
  .strict();

export type RuntimeStageDiscardParams = z.infer<
  typeof runtimeStageDiscardParamsSchema
>;
export type RuntimeStageDiscardResult = z.infer<
  typeof runtimeStageDiscardResultSchema
>;

export interface RuntimeStageCoordinatorOptions {
  inputBroker: RuntimeInputBroker;
  launchTickets: RuntimeLaunchTicketRegistry;
  clock?: () => number;
  maxEntries?: number;
}

type RuntimeStageState =
  | "staged"
  | "consuming"
  | "consumed"
  | "discarded";

interface RuntimeStageEntry {
  state: RuntimeStageState;
  receipt: RuntimeStageReceipt;
  start: RuntimeSessionStartParams;
  launch: SafeRuntimeLaunchSpec;
}

/**
 * Composes the two Host-memory hand-offs without making either one public.
 *
 * Launch-ticket issuance intentionally happens before prompt staging. If
 * prompt validation/copying then fails, the issued launch is discarded while
 * RuntimeInputBroker zeroizes its failed copy. Exact retries return the same
 * safe receipt; any metadata or prompt drift fails closed.
 */
export class RuntimeStageCoordinator {
  readonly #inputBroker: RuntimeInputBroker;
  readonly #launchTickets: RuntimeLaunchTicketRegistry;
  readonly #clock: () => number;
  readonly #maxEntries: number;
  readonly #entries = new Map<string, RuntimeStageEntry>();
  readonly #locks = new Map<string, Promise<void>>();

  constructor(options: RuntimeStageCoordinatorOptions) {
    if (
      !options ||
      !(options.inputBroker instanceof RuntimeInputBroker) ||
      !(options.launchTickets instanceof RuntimeLaunchTicketRegistry)
    ) {
      throw stageError(
        "runtime_stage_config_invalid",
        "The Runtime stage coordinator is not configured correctly.",
        500,
      );
    }
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (
      !Number.isSafeInteger(maxEntries) ||
      maxEntries < 1 ||
      maxEntries > HARD_MAX_ENTRIES
    ) {
      throw stageError(
        "runtime_stage_config_invalid",
        "The Runtime stage coordinator is not configured correctly.",
        500,
      );
    }
    if (options.clock !== undefined && typeof options.clock !== "function") {
      throw stageError(
        "runtime_stage_config_invalid",
        "The Runtime stage coordinator is not configured correctly.",
        500,
      );
    }
    this.#inputBroker = options.inputBroker;
    this.#launchTickets = options.launchTickets;
    this.#clock = options.clock ?? Date.now;
    this.#maxEntries = maxEntries;
  }

  get size(): number {
    this.#pruneExpired(this.#now());
    return this.#entries.size;
  }

  async stage(
    metadataInput: unknown,
    promptBytes: Uint8Array,
  ): Promise<RuntimeStageResult> {
    const metadata = parseMetadata(metadataInput);
    const prompt = promptProof(promptBytes);
    if (
      prompt.promptHash !== metadata.start.promptHash ||
      prompt.promptByteCount !== metadata.start.promptByteCount
    ) {
      throw stageError(
        "runtime_stage_mismatch",
        "The Runtime stage prompt does not match its declared binding.",
        409,
      );
    }
    const proof = metadataProof(metadata);

    return this.#withSessionLock(metadata.start.sessionId, async () => {
      this.#pruneExpired(this.#now());
      const existing = this.#entries.get(metadata.start.sessionId);
      if (existing) {
        if (
          existing.receipt.metadataHash !== proof.metadataHash ||
          existing.receipt.promptHash !== prompt.promptHash ||
          existing.receipt.promptByteCount !== prompt.promptByteCount
        ) {
          throw stageError(
            "runtime_stage_mismatch",
            "The Runtime stage retry does not match the original request.",
            409,
          );
        }
        if (existing.state !== "staged") {
          throw stageError(
            "runtime_stage_unavailable",
            "The Runtime stage is no longer available.",
            410,
          );
        }
        return {
          receipt: cloneReceipt(existing.receipt),
          replayed: true,
        };
      }
      if (this.#entries.size >= this.#maxEntries) {
        throw stageError(
          "runtime_stage_capacity",
          "The Runtime stage coordinator is at capacity.",
          503,
        );
      }

      const launch = launchFromMetadata(metadata);
      const launchReceipt = await this.#launchTickets.issueWithReceipt({
        launch,
        projectId: metadata.start.projectId,
        workspacePath: metadata.workspacePath,
        gitWorktree:
          metadata.start.runId &&
          metadata.start.taskId &&
          metadata.start.attemptId
            ? {
                runId: metadata.start.runId,
                taskId: metadata.start.taskId,
                attemptId: metadata.start.attemptId,
              }
            : undefined,
      });
      let inputReceipt: RuntimeInputTicket | undefined;
      try {
        inputReceipt = this.#inputBroker.stage({
          ticket: metadata.start.sessionId,
          sessionId: metadata.start.sessionId,
          promptHash: metadata.start.promptHash,
          promptByteCount: metadata.start.promptByteCount,
          promptBytes,
        });
        const receipt = stageReceipt(
          metadata,
          proof,
          inputReceipt,
          launchReceipt,
        );
        if (receipt.expiresAtMs <= this.#now()) {
          throw stageError(
            "runtime_stage_expired",
            "The Runtime stage expired before it could be committed.",
            410,
          );
        }
        this.#entries.set(metadata.start.sessionId, {
          state: "staged",
          receipt,
          start: structuredClone(metadata.start),
          launch,
        });
        return {
          receipt: cloneReceipt(receipt),
          replayed: false,
        };
      } catch (error) {
        if (inputReceipt) {
          this.#inputBroker.discard(metadata.start.sessionId);
        }
        this.#launchTickets.discard(launch);
        throw error;
      }
    });
  }

  async consume<T>(
    launchInput: SafeRuntimeLaunchSpec,
    consumer: (
      prompt: Buffer,
      workspace: RuntimeLaunchTicketClaim,
    ) => T | Promise<T>,
  ): Promise<T> {
    const sessionId = launchSessionId(launchInput);
    if (typeof consumer !== "function") {
      throw stageError(
        "runtime_stage_invalid",
        "The Runtime stage consumer is invalid.",
        400,
      );
    }
    return this.#withSessionLock(sessionId, async () => {
      this.#pruneExpired(this.#now());
      const entry = this.#entries.get(sessionId);
      if (!entry || entry.state !== "staged") {
        throw stageError(
          "runtime_stage_unavailable",
          "The Runtime stage is no longer available.",
          410,
        );
      }
      if (!sameSafeLaunch(entry.launch, launchInput)) {
        throw stageError(
          "runtime_stage_mismatch",
          "The Runtime stage consume request does not match its binding.",
          409,
        );
      }

      entry.state = "consuming";
      try {
        const result = await this.#inputBroker.consume(
          entry.receipt.sessionId,
          {
            sessionId: entry.receipt.sessionId,
            promptHash: entry.receipt.promptHash,
            promptByteCount: entry.receipt.promptByteCount,
          },
          async (prompt) => {
            const workspace =
              await this.#launchTickets.consume(entry.launch);
            return consumer(prompt, workspace);
          },
        );
        entry.state = "consumed";
        return result;
      } catch (error) {
        entry.state = "consumed";
        this.#inputBroker.discard(entry.receipt.sessionId);
        this.#launchTickets.discard(entry.launch);
        throw error;
      }
    });
  }

  /**
   * Authorizes AgentHostService start/replay without exposing the retained
   * start snapshot. Discarded/expired stages and any provenance drift fail
   * closed; a consumed exact stage remains valid for Host idempotent replay.
   */
  assertStartAuthorized(startInput: unknown): RuntimeStageReceipt {
    const start = parseStart(startInput);
    this.#pruneExpired(this.#now());
    const entry = this.#entries.get(start.sessionId);
    if (
      !entry ||
      (entry.state !== "staged" && entry.state !== "consumed")
    ) {
      throw stageError(
        "runtime_stage_unavailable",
        "The Runtime stage is not authorized for start.",
        410,
      );
    }
    if (!sameRuntimeStart(entry.start, start)) {
      throw stageError(
        "runtime_stage_mismatch",
        "The Runtime start request does not match its staged binding.",
        409,
      );
    }
    return cloneReceipt(entry.receipt);
  }

  async discard(metadataInput: unknown): Promise<boolean> {
    const metadata = parseMetadata(metadataInput);
    const proof = metadataProof(metadata);
    return (
      await this.discardByReceipt({
        schemaVersion: 1,
        sessionId: metadata.start.sessionId,
        metadataHash: proof.metadataHash,
      })
    ).discarded;
  }

  async discardByReceipt(
    input: RuntimeStageDiscardParams,
  ): Promise<RuntimeStageDiscardResult> {
    const parsed = runtimeStageDiscardParamsSchema.safeParse(input);
    if (!parsed.success) {
      throw stageError(
        "runtime_stage_invalid",
        "The Runtime stage discard binding is invalid.",
        400,
      );
    }
    return this.#withSessionLock(parsed.data.sessionId, async () => {
      this.#pruneExpired(this.#now());
      const entry = this.#entries.get(parsed.data.sessionId);
      if (!entry) return { discarded: false };
      if (entry.receipt.metadataHash !== parsed.data.metadataHash) {
        throw stageError(
          "runtime_stage_mismatch",
          "The Runtime stage discard request does not match its binding.",
          409,
        );
      }
      if (entry.state !== "staged") return { discarded: false };

      entry.state = "discarded";
      const promptDiscarded = this.#inputBroker.discard(
        parsed.data.sessionId,
      );
      const launchDiscarded = this.#launchTickets.discard(entry.launch);
      return {
        discarded: promptDiscarded || launchDiscarded,
      };
    });
  }

  clear(): void {
    if (this.#locks.size) {
      throw stageError(
        "runtime_stage_busy",
        "The Runtime stage coordinator is busy.",
        409,
      );
    }
    for (const entry of this.#entries.values()) {
      if (entry.state !== "staged") continue;
      this.#inputBroker.discard(entry.receipt.sessionId);
      this.#launchTickets.discard(entry.launch);
      entry.state = "discarded";
    }
    this.#entries.clear();
    this.#locks.clear();
  }

  toJSON(): { kind: "runtime-stage-coordinator"; size: number } {
    return {
      kind: "runtime-stage-coordinator",
      size: this.size,
    };
  }

  async #withSessionLock<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.#locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    this.#locks.set(sessionId, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.#locks.get(sessionId) === queued) {
        this.#locks.delete(sessionId);
      }
    }
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw stageError(
        "runtime_stage_clock_invalid",
        "The Runtime stage coordinator clock is invalid.",
        500,
      );
    }
    return now;
  }

  #pruneExpired(now: number): void {
    for (const [sessionId, entry] of this.#entries) {
      if (entry.receipt.expiresAtMs > now) continue;
      if (entry.state === "staged") {
        this.#inputBroker.discard(entry.receipt.sessionId);
        this.#launchTickets.discard(entry.launch);
        entry.state = "discarded";
      }
      if (entry.state !== "consuming") this.#entries.delete(sessionId);
    }
  }
}

function parseMetadata(value: unknown): RuntimeStageMetadata {
  const parsed = runtimeStageMetadataSchema.safeParse(value);
  if (!parsed.success) {
    throw stageError(
      "runtime_stage_invalid",
      "The Runtime stage metadata is invalid.",
      400,
    );
  }
  // Canonical JSON omits object properties whose value is `undefined`.
  // Normalize to that exact wire shape before hashing so direct in-process
  // callers and the binary ingress derive the same metadata proof.
  const wireShape = JSON.parse(
    JSON.stringify(parsed.data),
  ) as unknown;
  const normalized = runtimeStageMetadataSchema.safeParse(wireShape);
  if (!normalized.success) {
    throw stageError(
      "runtime_stage_invalid",
      "The Runtime stage metadata is invalid.",
      400,
    );
  }
  return normalized.data;
}

function parseStart(value: unknown): RuntimeSessionStartParams {
  const parsed = runtimeSessionStartParamsSchema.safeParse(value);
  if (!parsed.success) {
    throw stageError(
      "runtime_stage_invalid",
      "The Runtime start binding is invalid.",
      400,
    );
  }
  return parsed.data;
}

function promptProof(promptBytes: unknown): {
  promptHash: string;
  promptByteCount: number;
} {
  if (!(promptBytes instanceof Uint8Array)) {
    throw stageError(
      "runtime_stage_invalid",
      "The Runtime stage prompt must be binary input.",
      400,
    );
  }
  if (
    promptBytes.byteLength < 1 ||
    promptBytes.byteLength > DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES
  ) {
    throw stageError(
      "runtime_stage_prompt_invalid",
      "The Runtime stage prompt is invalid.",
      400,
    );
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(promptBytes);
  } catch {
    throw stageError(
      "runtime_stage_prompt_invalid",
      "The Runtime stage prompt is not valid UTF-8.",
      400,
    );
  }
  return {
    promptHash: createHash("sha256").update(promptBytes).digest("hex"),
    promptByteCount: promptBytes.byteLength,
  };
}

function metadataProof(metadata: RuntimeStageMetadata): {
  metadataHash: string;
} {
  return {
    metadataHash: payloadHash(metadata),
  };
}

function launchFromMetadata(
  metadata: RuntimeStageMetadata,
): SafeRuntimeLaunchSpec {
  const start: RuntimeSessionStartParams = metadata.start;
  return {
    sessionId: start.sessionId,
    generation: metadata.generation,
    runtimeKind: start.runtimeKind,
    runtimeProfileId: start.runtimeProfileId,
    runtimeProfileRevision: start.runtimeProfileRevision,
    modelProfileId: start.modelProfileId,
    modelProfileRevision: start.modelProfileRevision,
    workspaceBindingId: start.workspaceBindingId,
    permissionPolicyId: start.permissionPolicyId,
    permissionPolicyHash: start.permissionPolicyHash,
    ...(start.toolGrant?.length
      ? { toolGrant: Object.freeze([...start.toolGrant]) }
      : {}),
    effectiveSandbox: start.effectiveSandbox,
    requestedModel: start.requestedModel,
    resolvedModel: start.resolvedModel,
    requestedReasoning: start.requestedReasoning,
    resolvedReasoning: start.resolvedReasoning,
    promptHash: start.promptHash,
    promptByteCount: start.promptByteCount,
  };
}

function stageReceipt(
  metadata: RuntimeStageMetadata,
  proof: ReturnType<typeof metadataProof>,
  input: RuntimeInputTicket,
  launch: RuntimeLaunchTicketReceipt,
): RuntimeStageReceipt {
  const expiresAtMs = Math.min(input.expiresAtMs, launch.expiresAtMs);
  if (
    input.ticket !== metadata.start.sessionId ||
    launch.sessionId !== metadata.start.sessionId ||
    launch.generation !== metadata.generation ||
    !Number.isSafeInteger(expiresAtMs)
  ) {
    throw stageError(
      "runtime_stage_integrity_error",
      "The Runtime stage receipt is inconsistent.",
      500,
    );
  }
  return Object.freeze({
    schemaVersion: 2,
    sessionId: metadata.start.sessionId,
    responseId: metadata.responseId,
    generation: metadata.generation,
    agentDefinitionId: metadata.agentDefinitionId,
    agentDefinitionRevision: metadata.agentDefinitionRevision,
    workspaceBindingId: metadata.start.workspaceBindingId,
    workspaceBindingRevision: metadata.workspaceBindingRevision,
    metadataHash: proof.metadataHash,
    promptHash: metadata.start.promptHash,
    promptByteCount: metadata.start.promptByteCount,
    canonicalWorkspaceHash: launch.canonicalWorkspaceHash,
    canonicalWorkspaceByteCount:
      launch.canonicalWorkspaceByteCount,
    expiresAtMs,
  });
}

function cloneReceipt(receipt: RuntimeStageReceipt): RuntimeStageReceipt {
  return { ...receipt };
}

function sameSafeLaunch(
  expected: SafeRuntimeLaunchSpec,
  actual: unknown,
): actual is SafeRuntimeLaunchSpec {
  if (
    !actual ||
    typeof actual !== "object" ||
    Array.isArray(actual) ||
    Object.keys(actual).length !==
      SAFE_LAUNCH_KEYS.size - (Object.hasOwn(actual, "toolGrant") ? 0 : 1) ||
    Object.keys(actual).some((key) => !SAFE_LAUNCH_KEYS.has(key))
  ) {
    return false;
  }
  const candidate = actual as SafeRuntimeLaunchSpec;
  return (
    candidate.sessionId === expected.sessionId &&
    candidate.generation === expected.generation &&
    candidate.runtimeKind === expected.runtimeKind &&
    candidate.runtimeProfileId === expected.runtimeProfileId &&
    candidate.runtimeProfileRevision === expected.runtimeProfileRevision &&
    candidate.modelProfileId === expected.modelProfileId &&
    candidate.modelProfileRevision === expected.modelProfileRevision &&
    candidate.workspaceBindingId === expected.workspaceBindingId &&
    candidate.permissionPolicyId === expected.permissionPolicyId &&
    candidate.permissionPolicyHash === expected.permissionPolicyHash &&
    sameToolGrant(candidate.toolGrant, expected.toolGrant) &&
    candidate.effectiveSandbox === expected.effectiveSandbox &&
    candidate.requestedModel === expected.requestedModel &&
    candidate.resolvedModel === expected.resolvedModel &&
    candidate.requestedReasoning === expected.requestedReasoning &&
    candidate.resolvedReasoning === expected.resolvedReasoning &&
    candidate.promptHash === expected.promptHash &&
    candidate.promptByteCount === expected.promptByteCount
  );
}

function launchSessionId(value: unknown): string {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof (value as { sessionId?: unknown }).sessionId !== "string" ||
    !RUNTIME_IDENTIFIER.test(
      (value as { sessionId: string }).sessionId,
    )
  ) {
    throw stageError(
      "runtime_stage_invalid",
      "The Runtime stage launch binding is invalid.",
      400,
    );
  }
  return (value as { sessionId: string }).sessionId;
}

function sameRuntimeStart(
  expected: RuntimeSessionStartParams,
  actual: RuntimeSessionStartParams,
): boolean {
  return (
    payloadHash(startSnapshot(expected)) ===
    payloadHash(startSnapshot(actual))
  );
}

function startSnapshot(
  start: RuntimeSessionStartParams,
): Record<string, unknown> {
  return {
    sessionId: start.sessionId,
    runtimeKind: start.runtimeKind,
    projectId: start.projectId,
    threadId: start.threadId,
    ...(start.runId ? { runId: start.runId } : {}),
    ...(start.taskId ? { taskId: start.taskId } : {}),
    ...(start.attemptId ? { attemptId: start.attemptId } : {}),
    ...(start.agentSessionId
      ? { agentSessionId: start.agentSessionId }
      : {}),
    runtimeProfileId: start.runtimeProfileId,
    runtimeProfileRevision: start.runtimeProfileRevision,
    modelProfileId: start.modelProfileId,
    modelProfileRevision: start.modelProfileRevision,
    requestedModel: start.requestedModel,
    resolvedModel: start.resolvedModel,
    requestedReasoning: start.requestedReasoning,
    resolvedReasoning: start.resolvedReasoning,
    workspaceBindingId: start.workspaceBindingId,
    permissionPolicyId: start.permissionPolicyId,
    permissionPolicyHash: start.permissionPolicyHash,
    ...(start.toolGrant?.length ? { toolGrant: [...start.toolGrant] } : {}),
    effectiveSandbox: start.effectiveSandbox,
    promptHash: start.promptHash,
    promptByteCount: start.promptByteCount,
  };
}

const SAFE_LAUNCH_KEYS = new Set([
  "sessionId",
  "generation",
  "runtimeKind",
  "runtimeProfileId",
  "runtimeProfileRevision",
  "modelProfileId",
  "modelProfileRevision",
  "workspaceBindingId",
  "permissionPolicyId",
  "permissionPolicyHash",
  "toolGrant",
  "effectiveSandbox",
  "requestedModel",
  "resolvedModel",
  "requestedReasoning",
  "resolvedReasoning",
  "promptHash",
  "promptByteCount",
]);

function sameToolGrant(
  left: unknown,
  right: unknown,
): boolean {
  const normalizedLeft = left ?? [];
  const normalizedRight = right ?? [];
  if (!Array.isArray(normalizedLeft) || !Array.isArray(normalizedRight)) {
    return false;
  }
  return normalizedLeft.length <= 1 &&
    normalizedRight.length <= 1 &&
    normalizedLeft.every((item) => item === "web-search") &&
    normalizedRight.every((item) => item === "web-search") &&
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((item, index) => item === normalizedRight[index]);
}

function stageError(
  code: string,
  message: string,
  status: number,
): AgentHostError {
  return new AgentHostError(code, message, status);
}
