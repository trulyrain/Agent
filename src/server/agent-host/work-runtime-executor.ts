import { createHash, randomUUID } from "node:crypto";

import { z } from "zod";

import {
  runtimeSessionGetResultSchema,
  runtimeSessionOutputResultSchema,
  runtimeSessionStartResultSchema,
  type RuntimeSessionCancelParams,
  type RuntimeSessionCancelResult,
  type RuntimeSessionGetParams,
  type RuntimeSessionGetResult,
  type RuntimeSessionOutputParams,
  type RuntimeSessionOutputResult,
  type RuntimeSessionStartParams,
  type RuntimeSessionStartResultDto,
} from "@/agent-host/protocol";
import {
  artifactRelativePathSchema,
  type WorktreeMaterializeResult,
} from "@/agent-host/workspace/git-protocol";
import {
  runtimeStageResultSchema,
  type RuntimeStageMetadata,
  type RuntimeStageResult,
} from "@/agent-host/runtime/stage-coordinator";
import type { ModelEvidence, ModelResponse, ReasoningEffort } from "@/core/types";
import type { CompleteRequest } from "@/server/providers/types";
import { ProviderError } from "@/server/providers/types";
import { makeResponse } from "@/server/providers/utils";
import type {
  ManagedRuntimeWorkspaceClaim,
  ManagedRuntimeWorkspaceRequest,
} from "@/server/workspaces/backend";
import type {
  HostOwnedWorkRuntimeWorktreeProvisioner,
  ProvisionedWorkRuntimeWorktree,
  WorkRuntimeWorktreeInput,
  WorkRuntimeWorktreeSelection,
} from "./work-runtime-worktree";

const TERMINAL_STATES = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
const SAFE_RUNTIME_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const DEFAULT_POLL_INTERVAL_MS = 150;
const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT_PAGES = 1_000;
const coderOutputSchema = z
  .object({
    summary: z.string().trim().min(1).max(32_000),
    files: z
      .array(
        z
          .object({
            path: artifactRelativePathSchema,
            content: z.string().max(1024 * 1024),
          })
          .strict(),
      )
      .min(1)
      .max(32),
    verification: z
      .array(z.string().trim().min(1).max(2_000))
      .max(32)
      .default([]),
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.files.map((file) => file.path)).size !== value.files.length) {
      context.addIssue({
        code: "custom",
        message: "Coder output contains duplicate file paths.",
      });
    }
  });

interface RuntimeWorkspaceContext {
  claim: ManagedRuntimeWorkspaceClaim;
  worktree?: {
    input: WorkRuntimeWorktreeInput;
    provisioned: ProvisionedWorkRuntimeWorktree;
  };
}

export interface WorkRuntimeSelection {
  runtimeKind: "codex-cli";
  runtimeProfileId: string;
  runtimeProfileRevision: number;
  modelProfileId: string;
  modelProfileRevision: number;
  workspaceBindingId: string;
  workspaceBindingRevision: number;
  permissionPolicyId: string;
  permissionPolicyHash: string;
  agentDefinitionId: string;
  agentDefinitionRevision: number;
  providerId: string;
  requestedModel: string;
  resolvedModel: string;
  requestedReasoning: ReasoningEffort;
  resolvedReasoning: ReasoningEffort;
  toolGrant: readonly "web-search"[];
  worktree?: Omit<
    WorkRuntimeWorktreeSelection,
    "runtimeWorkspaceBindingId" | "runtimeWorkspaceBindingRevision"
  >;
  timeoutMs?: number;
}

export interface WorkRuntimeExecutionInput {
  projectId: string;
  threadId: string;
  runId: string;
  taskId: string;
  attemptId?: string;
  request: CompleteRequest;
  selection: WorkRuntimeSelection;
}

export interface WorkRuntimeHost {
  stageRuntimeSession(
    metadata: RuntimeStageMetadata,
    promptBytes: Uint8Array,
  ): Promise<RuntimeStageResult>;
  startRuntimeSession(
    params: RuntimeSessionStartParams,
    idempotencyKey: string,
  ): Promise<RuntimeSessionStartResultDto>;
  getRuntimeSession(
    params: RuntimeSessionGetParams,
  ): Promise<RuntimeSessionGetResult>;
  readRuntimeOutput(
    params: RuntimeSessionOutputParams,
  ): Promise<RuntimeSessionOutputResult>;
  cancelRuntimeSession(
    params: RuntimeSessionCancelParams,
    idempotencyKey: string,
  ): Promise<RuntimeSessionCancelResult>;
}

export interface WorkRuntimeWorkspaceResolver {
  resolveManagedRuntimeWorkspace(
    input: ManagedRuntimeWorkspaceRequest,
  ): Promise<ManagedRuntimeWorkspaceClaim>;
}

export interface HostOwnedWorkRuntimeExecutorOptions {
  host: WorkRuntimeHost;
  workspaceResolver: WorkRuntimeWorkspaceResolver;
  pollIntervalMs?: number;
  delay?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  worktreeProvisioner?: HostOwnedWorkRuntimeWorktreeProvisioner;
}

/**
 * Executes one already-authorized Work child task through Agent Host.
 * Prompt bytes cross only the private stage channel and are zeroized locally
 * after stage/start; durable state receives only their hash and byte count.
 */
export class HostOwnedWorkRuntimeExecutor {
  readonly #host: WorkRuntimeHost;
  readonly #workspaceResolver: WorkRuntimeWorkspaceResolver;
  readonly #pollIntervalMs: number;
  readonly #delay: (milliseconds: number) => Promise<void>;
  readonly #now: () => number;
  readonly #worktreeProvisioner?: HostOwnedWorkRuntimeWorktreeProvisioner;

  constructor(options: HostOwnedWorkRuntimeExecutorOptions) {
    this.#host = options.host;
    this.#workspaceResolver = options.workspaceResolver;
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#delay = options.delay ?? ((milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.#now = options.now ?? Date.now;
    this.#worktreeProvisioner = options.worktreeProvisioner;
  }

  async execute(input: WorkRuntimeExecutionInput): Promise<ModelResponse> {
    validateExecutionInput(input);
    throwIfAborted(input.request.signal);

    const sessionId = `work:${randomUUID()}`;
    const responseId = `response:${randomUUID()}`;
    const promptBytes = Buffer.from(
      composePrompt(
        input.request,
        Boolean(input.selection.worktree),
      ),
      "utf8",
    );
    const promptHash = createHash("sha256").update(promptBytes).digest("hex");
    const start = startParams(input, sessionId, promptHash, promptBytes.byteLength);
    let started = false;
    let workspaceContext: RuntimeWorkspaceContext | undefined;
    try {
      workspaceContext = await this.#runtimeWorkspace(input);
      const metadata: RuntimeStageMetadata = {
        schemaVersion: 1,
        start,
        generation: 1,
        responseId,
        agentDefinitionId: input.selection.agentDefinitionId,
        agentDefinitionRevision: input.selection.agentDefinitionRevision,
        workspaceBindingRevision: input.selection.workspaceBindingRevision,
        workspacePath: workspaceContext.claim.takeCanonicalRoot(),
      };
      const staged = runtimeStageResultSchema.parse(
        await this.#host.stageRuntimeSession(metadata, promptBytes),
      );
      if (
        staged.receipt.sessionId !== sessionId ||
        staged.receipt.responseId !== responseId
      ) {
        throw runtimeError(input, "runtime_stage_mismatch", "Agent Host returned a mismatched stage receipt.");
      }
      const result = runtimeSessionStartResultSchema.parse(
        await this.#host.startRuntimeSession(start, `work-start:${sessionId}`),
      );
      if (!sessionMatches(result.session, start)) {
        throw runtimeError(input, "runtime_start_mismatch", "Agent Host returned mismatched Runtime provenance.");
      }
      started = true;
    } finally {
      promptBytes.fill(0);
    }

    if (!started) {
      throw runtimeError(input, "runtime_not_started", "Agent Host did not accept the Work Runtime.");
    }
    const response = await this.#waitForTerminal(input, start, sessionId);
    if (!workspaceContext?.worktree) return response;
    return this.#materializeCoderResult(
      input,
      response,
      workspaceContext.worktree,
    );
  }

  async #runtimeWorkspace(
    input: WorkRuntimeExecutionInput,
  ): Promise<RuntimeWorkspaceContext> {
    if (!input.selection.worktree) {
      return {
        claim:
          await this.#workspaceResolver.resolveManagedRuntimeWorkspace({
            workspaceId: input.selection.workspaceBindingId,
            revision: input.selection.workspaceBindingRevision,
            projectId: input.projectId,
          }),
      };
    }
    if (
      input.request.role !== "coder" ||
      !input.attemptId ||
      !this.#worktreeProvisioner
    ) {
      throw runtimeError(
        input,
        "runtime_worktree_unavailable",
        "The Coder Runtime worktree is not available.",
      );
    }
    const worktreeInput: WorkRuntimeWorktreeInput = {
      projectId: input.projectId,
      runId: input.runId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      selection: {
        ...input.selection.worktree,
        runtimeWorkspaceBindingId:
          input.selection.workspaceBindingId,
        runtimeWorkspaceBindingRevision:
          input.selection.workspaceBindingRevision,
      },
    };
    const provisioned =
      await this.#worktreeProvisioner.provision(worktreeInput);
    return {
      claim: provisioned.workspace,
      worktree: { input: worktreeInput, provisioned },
    };
  }

  async #materializeCoderResult(
    input: WorkRuntimeExecutionInput,
    response: ModelResponse,
    worktree: NonNullable<RuntimeWorkspaceContext["worktree"]>,
  ): Promise<ModelResponse> {
    let candidate: unknown;
    try {
      candidate = JSON.parse(response.text.trim());
    } catch {
      throw runtimeError(
        input,
        "runtime_coder_output_invalid",
        "The Coder Runtime did not return the required JSON edit set.",
      );
    }
    const parsed = coderOutputSchema.safeParse(candidate);
    if (!parsed.success) {
      throw runtimeError(
        input,
        "runtime_coder_output_invalid",
        "The Coder Runtime returned an invalid or unsafe edit set.",
      );
    }
    const materialized =
      await this.#worktreeProvisioner!.materialize(
        worktree.input,
        worktree.provisioned,
        parsed.data.files,
      );
    if (
      materialized.attempt.attemptId !==
        worktree.input.attemptId ||
      materialized.attempt.branchName !==
        worktree.provisioned.branchName
    ) {
      throw runtimeError(
        input,
        "runtime_coder_materialization_mismatch",
        "The Host returned mismatched Coder worktree provenance.",
      );
    }
    return {
      ...response,
      text: formatCoderResult(
        parsed.data.summary,
        parsed.data.verification,
        materialized,
      ),
      worktreeResult: {
        attemptId: materialized.attempt.attemptId,
        branchName: materialized.attempt.branchName,
        baseSha: materialized.attempt.baseSha,
        commitSha: materialized.commitSha,
        artifacts: materialized.artifacts.map((artifact) => ({
          artifactId: artifact.artifactId,
          path: artifact.relativePath,
          contentSha256: artifact.contentSha256,
          byteCount: artifact.byteCount,
          mediaType: artifact.mediaType,
        })),
      },
    };
  }

  async #waitForTerminal(
    input: WorkRuntimeExecutionInput,
    start: RuntimeSessionStartParams,
    sessionId: string,
  ): Promise<ModelResponse> {
    const deadline = this.#now() + Math.min(
      Math.max(input.selection.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000),
      DEFAULT_TIMEOUT_MS,
    );
    let afterSequence = 0;
    const sources = new Map<string, { url: string; domain: string }>();
    let pages = 0;

    while (this.#now() <= deadline) {
      if (input.request.signal?.aborted) {
        await this.#cancelBestEffort(input, start, sessionId);
        throw abortError();
      }

      const output = runtimeSessionOutputResultSchema.parse(
        await this.#host.readRuntimeOutput({
          sessionId,
          generation: 1,
          afterSequence,
          limit: 100,
        }),
      );
      if (output.gap) {
        throw runtimeError(input, "runtime_output_integrity", "Agent Host reported an output integrity gap.");
      }
      collectEvidence(output, sources);
      afterSequence = output.cursor.sequence;
      pages += 1;
      if (pages > MAX_OUTPUT_PAGES) {
        throw runtimeError(input, "runtime_output_limit", "Agent Host output exceeded the bounded page limit.");
      }

      const current = runtimeSessionGetResultSchema.parse(
        await this.#host.getRuntimeSession({ sessionId }),
      ).session;
      if (!sessionMatches(current, start)) {
        throw runtimeError(input, "runtime_provenance_mismatch", "Agent Host Runtime provenance changed during execution.");
      }
      if (TERMINAL_STATES.has(current.state)) {
        if (afterSequence < current.lastOutputSequence || output.hasMore) continue;
        if (current.state !== "completed" || !current.sanitizedFinalResponse) {
          throw runtimeError(
            input,
            current.failureCode ?? `runtime_${current.state}`,
            current.sanitizedFailureDetail ?? `The Work Runtime ended in '${current.state}'.`,
          );
        }
        const reported = current.sanitizedReportedUsage;
        const measured = reported?.source === "cli_reported" &&
          reported.inputTokens !== undefined &&
          reported.outputTokens !== undefined &&
          reported.totalTokens !== undefined;
        const evidence: ModelEvidence[] = sources.size
          ? [{ kind: "web-search", status: "completed", sources: [...sources.values()] }]
          : [];
        return makeResponse({
          id: sessionId,
          provider: input.selection.providerId,
          model: input.selection.resolvedModel,
          text: current.sanitizedFinalResponse.text,
          finishReason: current.sanitizedFinalResponse.finishReason,
          usage: measured
            ? {
                inputTokens: reported.inputTokens!,
                outputTokens: reported.outputTokens!,
                totalTokens: reported.totalTokens!,
                estimatedCostUsd: 0,
              }
            : undefined,
          usageSource: measured ? "cli_reported" : "unavailable",
          costSource: "unavailable",
          evidence,
          runtimeSession: {
            sessionId,
            generation: 1,
            state: "completed",
          },
        });
      }
      await this.#delay(this.#pollIntervalMs);
    }

    await this.#cancelBestEffort(input, start, sessionId);
    throw runtimeError(input, "runtime_timeout", "The Work Runtime exceeded its configured timeout.");
  }

  async #cancelBestEffort(
    input: WorkRuntimeExecutionInput,
    start: RuntimeSessionStartParams,
    sessionId: string,
  ): Promise<void> {
    try {
      const current = runtimeSessionGetResultSchema.parse(
        await this.#host.getRuntimeSession({ sessionId }),
      ).session;
      if (TERMINAL_STATES.has(current.state) || !sessionMatches(current, start)) return;
      await this.#host.cancelRuntimeSession(
        {
          sessionId,
          generation: 1,
          expectedVersion: current.version,
          expectedPermissionPolicyHash: input.selection.permissionPolicyHash,
          expectedWorkspaceBindingId: input.selection.workspaceBindingId,
        },
        `work-cancel:${sessionId}:${current.version}`,
      );
    } catch {
      // The caller is already aborting/timing out. Recovery will reconcile a
      // possibly accepted cancellation from durable Host state.
    }
  }
}

function startParams(
  input: WorkRuntimeExecutionInput,
  sessionId: string,
  promptHash: string,
  promptByteCount: number,
): RuntimeSessionStartParams {
  return {
    sessionId,
    runtimeKind: "codex-cli",
    projectId: input.projectId,
    threadId: input.threadId,
    runId: input.runId,
    taskId: input.taskId,
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    runtimeProfileId: input.selection.runtimeProfileId,
    runtimeProfileRevision: input.selection.runtimeProfileRevision,
    modelProfileId: input.selection.modelProfileId,
    modelProfileRevision: input.selection.modelProfileRevision,
    requestedModel: input.selection.requestedModel,
    resolvedModel: input.selection.resolvedModel,
    requestedReasoning: input.selection.requestedReasoning,
    resolvedReasoning: input.selection.resolvedReasoning,
    workspaceBindingId: input.selection.workspaceBindingId,
    permissionPolicyId: input.selection.permissionPolicyId,
    permissionPolicyHash: input.selection.permissionPolicyHash,
    effectiveSandbox: "read-only",
    promptHash,
    promptByteCount,
    resultConsumer: "none",
    ...(input.selection.toolGrant.length
      ? { toolGrant: [...input.selection.toolGrant] }
      : {}),
  };
}

function composePrompt(
  request: CompleteRequest,
  coderMaterialization: boolean,
): string {
  const transcript = request.messages
    .map((message) => `[${message.role}]\n${message.content}`)
    .join("\n\n");
  return [
    `You are Ari's ${request.role} specialist working inside a managed workspace.`,
    "Complete only the assigned task and never seek or reveal secrets.",
    "This Runtime is read-only. Do not modify files or claim side effects.",
    request.toolAllowlist?.includes("web-search")
      ? "Live web search is authorized. Cite the safe public sources actually used."
      : "No external tools are authorized.",
    request.role === "coder" && coderMaterialization
      ? [
          "Return valid JSON only with this exact shape:",
          '{"summary":"what was implemented","files":[{"path":"workspace/relative/path","content":"complete UTF-8 file content"}],"verification":["checks performed or still required"]}',
          "Return 1-32 complete text files, no patches, no deletion requests, no absolute paths, no .git paths, and no Markdown fences.",
          "You are proposing an edit set only. The Host will validate, commit, and capture artifacts after this read-only Runtime exits.",
        ].join("\n")
      : request.responseFormat === "json"
      ? "Return the final answer as valid JSON only."
      : "Return a concise final answer with completed work and verification.",
    "Conversation:",
    transcript,
  ].join("\n\n");
}

function formatCoderResult(
  summary: string,
  verification: readonly string[],
  materialized: WorktreeMaterializeResult,
): string {
  const lines = [
    summary,
    "",
    "Host materialization receipt (produced after the read-only model Runtime exited):",
    `Host commit: \`${materialized.commitSha}\``,
    `Worktree branch: \`${materialized.attempt.branchName}\``,
    "Artifacts:",
    ...materialized.artifacts.map(
      (artifact) =>
        `- \`${artifact.relativePath}\` (${artifact.byteCount} bytes, SHA-256 \`${artifact.contentSha256}\`)`,
    ),
  ];
  if (verification.length) {
    lines.push(
      "",
      "Model-provided pre-materialization verification notes " +
        "(untrusted; they cannot override the Host receipt):",
      ...verification.map((item) => `- ${item}`),
    );
  }
  return lines.join("\n");
}

function collectEvidence(
  output: RuntimeSessionOutputResult,
  target: Map<string, { url: string; domain: string }>,
): void {
  for (const frame of output.frames) {
    if (frame.kind !== "web-search") continue;
    let value: unknown;
    try {
      value = JSON.parse(frame.payload);
    } catch {
      continue;
    }
    if (!isRecord(value) || value.state !== "completed" || !Array.isArray(value.sources)) continue;
    for (const candidate of value.sources) {
      if (!isRecord(candidate) || typeof candidate.url !== "string") continue;
      const source = safeSource(candidate.url);
      if (source) target.set(source.url, source);
    }
  }
}

function safeSource(value: string): { url: string; domain: string } | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
    const host = url.hostname.toLowerCase();
    if (!host.includes(".") || host === "localhost" || /^[\d.:]+$/.test(host)) return undefined;
    url.hash = "";
    url.search = "";
    return { url: url.toString(), domain: host };
  } catch {
    return undefined;
  }
}

function sessionMatches(
  session: RuntimeSessionGetResult["session"],
  start: RuntimeSessionStartParams,
): boolean {
  return session.sessionId === start.sessionId &&
    session.generation === 1 &&
    session.runtimeKind === start.runtimeKind &&
    session.projectId === start.projectId &&
    session.threadId === start.threadId &&
    session.runId === start.runId &&
    session.taskId === start.taskId &&
    session.attemptId === start.attemptId &&
    session.runtimeProfileId === start.runtimeProfileId &&
    session.runtimeProfileRevision === start.runtimeProfileRevision &&
    session.modelProfileId === start.modelProfileId &&
    session.modelProfileRevision === start.modelProfileRevision &&
    session.workspaceBindingId === start.workspaceBindingId &&
    session.permissionPolicyId === start.permissionPolicyId &&
    session.permissionPolicyHash === start.permissionPolicyHash &&
    session.promptHash === start.promptHash &&
    session.promptByteCount === start.promptByteCount &&
    session.resultConsumer === start.resultConsumer;
}

function validateExecutionInput(input: WorkRuntimeExecutionInput): void {
  const ids = [
    input.projectId,
    input.threadId,
    input.runId,
    input.taskId,
    input.selection.agentDefinitionId,
    input.selection.runtimeProfileId,
    input.selection.modelProfileId,
    input.selection.workspaceBindingId,
    ...(input.attemptId ? [input.attemptId] : []),
  ];
  if (
    ids.some((value) => !SAFE_RUNTIME_ID.test(value)) ||
    input.request.mode !== "work" ||
    input.selection.runtimeKind !== "codex-cli" ||
    input.request.model && input.request.model !== input.selection.resolvedModel ||
    input.selection.toolGrant.some((tool) => tool !== "web-search") ||
    input.selection.toolGrant.length > 1
  ) {
    throw new TypeError("The Host-owned Work Runtime input is invalid.");
  }
}

function runtimeError(
  input: WorkRuntimeExecutionInput,
  code: string,
  message: string,
): ProviderError {
  return new ProviderError({
    provider: input.selection.providerId,
    code,
    message,
    retryable: false,
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function abortError(): Error {
  const error = new Error("The Work Runtime was cancelled.");
  error.name = "AbortError";
  return error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
