import { createHash } from "node:crypto";

import {
  payloadHash,
  sha256,
} from "@/agent-host/canonical";
import {
  runtimeSessionGetResultSchema,
  runtimeSessionStartResultSchema,
  type RuntimeSessionGetParams,
  type RuntimeSessionGetResult,
  type RuntimeSessionRecordDto,
  type RuntimeSessionStartParams,
  type RuntimeSessionStartResultDto,
} from "@/agent-host/protocol";
import {
  DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES,
} from "@/agent-host/runtime/input-broker";
import {
  runtimeStageMetadataSchema,
  runtimeStageResultSchema,
  type RuntimeStageMetadata,
  type RuntimeStageResult,
} from "@/agent-host/runtime/stage-coordinator";
import type {
  RuntimeChatExecutionBinding,
} from "@/core/types";

import {
  StoreConflictError,
  StoreValidationError,
  type BeginAuthorizedRuntimeChatInput,
  type RollbackAuthorizedRuntimeChatInput,
  type RollbackAuthorizedRuntimeChatResult,
} from "../store";
import type {
  ManagedRuntimeWorkspaceClaim,
  ManagedRuntimeWorkspaceRequest,
} from "../workspaces/backend";
import { AgentHostClientError } from "./client";
import { runtimeSessionMatchesBinding } from "./runtime-session-provenance";

type AuthorizedRuntimeChatBinding = Extract<
  RuntimeChatExecutionBinding,
  { schemaVersion: 2 }
>;
const RUNTIME_CHAT_IDENTIFIER =
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const RUNTIME_CHAT_REASONING = new Set([
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
const AUTHORIZATION_KEYS = new Set([
  "agentDefinitionId",
  "agentDefinitionRevision",
  "runtimeProfileId",
  "runtimeProfileRevision",
  "modelProfileId",
  "modelProfileRevision",
  "workspaceBindingId",
  "workspaceBindingRevision",
]);
const AUTHORIZED_RUNTIME_BINDING_KEYS = new Set([
  "schemaVersion",
  "runtimeSessionId",
  "generation",
  "runtimeKind",
  "runtimeProfileId",
  "runtimeProfileRevision",
  "modelProfileId",
  "modelProfileRevision",
  "workspaceBindingId",
  "permissionPolicyId",
  "permissionPolicyHash",
  "providerId",
  "requestedModel",
  "resolvedModel",
  "requestedReasoning",
  "resolvedReasoning",
  "promptHash",
  "promptByteCount",
  "agentSessionId",
  "executionProjectId",
  "agentDefinitionId",
  "agentDefinitionRevision",
  "workspaceBindingRevision",
]);
const RUNTIME_CHAT_MODEL =
  /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const RUNTIME_CHAT_HASH = /^[a-f0-9]{64}$/;

interface PreparedRuntimeChatStart {
  replayed: boolean;
  assistantMessage: { id: string };
  binding: AuthorizedRuntimeChatBinding;
}

export interface RuntimeChatDispatchStore {
  beginAuthorizedRuntimeChat(
    input: BeginAuthorizedRuntimeChatInput,
  ): Promise<PreparedRuntimeChatStart>;
  rollbackAuthorizedRuntimeChatStart(
    input: RollbackAuthorizedRuntimeChatInput,
  ): Promise<RollbackAuthorizedRuntimeChatResult>;
}

export interface RuntimeChatDispatchWorkspaceResolver {
  resolveManagedRuntimeWorkspace(
    input: ManagedRuntimeWorkspaceRequest,
  ): Promise<ManagedRuntimeWorkspaceClaim>;
}

export interface RuntimeChatDispatchHost {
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
}

export interface AuthorizedRuntimeChatDispatchInput {
  threadId: string;
  responseId: string;
  userContent: string;
  authorization: BeginAuthorizedRuntimeChatInput["authorization"];
  requestedReasoning: AuthorizedRuntimeChatBinding["requestedReasoning"];
  resolvedReasoning: AuthorizedRuntimeChatBinding["resolvedReasoning"];
  promptBytes: Uint8Array;
}

export type RuntimeChatPendingReason =
  | "host-session-probe-unavailable"
  | "host-provenance-mismatch"
  | "stage-outcome-unconfirmed"
  | "start-outcome-unconfirmed"
  | "store-cleanup-unconfirmed"
  | "replayed-start-rejected";

interface RuntimeChatDispatchReceiptBase {
  schemaVersion: 1;
  threadId: string;
  responseId: string;
  assistantMessageId: string;
  runtimeSessionId: string;
  generation: 1;
  storeReplayed: boolean;
}

export type AuthorizedRuntimeChatDispatchResult =
  | (RuntimeChatDispatchReceiptBase & {
      outcome: "accepted";
      hostState: RuntimeSessionRecordDto["state"];
      acceptanceSource: "start-response" | "session-probe";
      hostReplayed?: boolean;
    })
  | (RuntimeChatDispatchReceiptBase & {
      outcome: "pending-reconciliation";
      reason: RuntimeChatPendingReason;
    });

export interface AuthorizedRuntimeChatDispatcherOptions {
  store: RuntimeChatDispatchStore;
  workspaceResolver: RuntimeChatDispatchWorkspaceResolver;
  host: RuntimeChatDispatchHost;
}

interface DispatchRequestSnapshot
  extends AuthorizedRuntimeChatDispatchInput {
  promptHash: string;
  promptByteCount: number;
}

interface InFlightDispatch {
  fingerprint: string;
  operation: Promise<AuthorizedRuntimeChatDispatchResult>;
}

/**
 * Server-owned AC-03A start control-plane.
 *
 * This object is intentionally not a public route handler. It accepts only a
 * server-selected Registry authorization and an owned copy of the composed
 * prompt. A caller may serialize the returned receipt without exposing the
 * prompt, workspace path, policy hash, Registry revisions, or credentials.
 *
 * Rollback is deliberately narrow:
 * - a new Store prepare may roll back before any Host stage call;
 * - after a Host stage call begins, rollback is permanently forbidden;
 * - Store replays and all stage/start transport or protocol ambiguity remain
 *   pending for authoritative Host reconciliation.
 */
export class AuthorizedRuntimeChatDispatcher {
  readonly #store: RuntimeChatDispatchStore;
  readonly #workspaceResolver: RuntimeChatDispatchWorkspaceResolver;
  readonly #host: RuntimeChatDispatchHost;
  readonly #inFlight = new Map<string, InFlightDispatch>();

  constructor(options: AuthorizedRuntimeChatDispatcherOptions) {
    if (
      !options ||
      !options.store ||
      !options.workspaceResolver ||
      !options.host
    ) {
      throw new StoreValidationError(
        "Authorized Runtime Chat dispatch is not configured.",
      );
    }
    this.#store = options.store;
    this.#workspaceResolver = options.workspaceResolver;
    this.#host = options.host;
  }

  async dispatch(
    input: AuthorizedRuntimeChatDispatchInput,
  ): Promise<AuthorizedRuntimeChatDispatchResult> {
    const request = snapshotDispatchInput(input);
    const runtimeSessionId = runtimeChatSessionId(
      request.threadId,
      request.responseId,
    );
    const fingerprint = dispatchFingerprint(request);
    const existing = this.#inFlight.get(runtimeSessionId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new StoreConflictError(
          "Authorized Runtime Chat dispatch is already active with different provenance.",
        );
      }
      return existing.operation;
    }

    const ownedPrompt = copyVerifiedPrompt(request);
    // Defer Store/Host work until after the in-flight fence is installed.
    // This also closes a synchronous re-entry gap in injected Store
    // implementations while retaining an exact call-time prompt copy.
    const operation = Promise.resolve().then(() =>
      this.#dispatchOwned(
        request,
        runtimeSessionId,
        ownedPrompt,
      ),
    );
    const entry = { fingerprint, operation };
    this.#inFlight.set(runtimeSessionId, entry);
    try {
      return await operation;
    } finally {
      if (this.#inFlight.get(runtimeSessionId) === entry) {
        this.#inFlight.delete(runtimeSessionId);
      }
    }
  }

  async #dispatchOwned(
    request: DispatchRequestSnapshot,
    runtimeSessionId: string,
    ownedPrompt: Buffer,
  ): Promise<AuthorizedRuntimeChatDispatchResult> {
    try {
      const promptHash = request.promptHash;
      const preparedCandidate =
        await this.#store.beginAuthorizedRuntimeChat({
          threadId: request.threadId,
          responseId: request.responseId,
          userContent: request.userContent,
          authorization: request.authorization,
          execution: {
            runtimeSessionId,
            generation: 1,
            requestedReasoning: request.requestedReasoning,
            resolvedReasoning: request.resolvedReasoning,
            promptHash,
            promptByteCount: ownedPrompt.byteLength,
          },
        });
      let prepared: PreparedRuntimeChatStart;
      try {
        prepared = snapshotPreparedStart(preparedCandidate);
      } catch {
        throw new StoreConflictError(
          "Authorized Runtime Chat preparation cleanup could not be confirmed.",
        );
      }
      try {
        assertPreparedStart(
          prepared,
          request,
          runtimeSessionId,
          promptHash,
          ownedPrompt.byteLength,
        );
      } catch {
        if (
          !prepared.replayed &&
          !(await rollbackPreparedStart(
            this.#store,
            request,
            prepared.binding,
          ))
        ) {
          throw new StoreConflictError(
            "Authorized Runtime Chat preparation cleanup could not be confirmed.",
          );
        }
        throw new StoreConflictError(
          "Authorized Runtime Chat preparation provenance does not match.",
        );
      }
      const base = dispatchReceiptBase(request, prepared);
      const expectedStart = runtimeStartParams(
        request,
        prepared.binding,
      );

      if (prepared.replayed) {
        const probe = await this.#probeExisting(
          prepared.binding,
          expectedStart,
        );
        if (probe.kind === "accepted") {
          return {
            ...base,
            outcome: "accepted",
            hostState: probe.session.state,
            acceptanceSource: "session-probe",
          };
        }
        if (probe.kind === "uncertain") {
          return {
            ...base,
            outcome: "pending-reconciliation",
            reason: probe.reason,
          };
        }
      }

      let metadata: RuntimeStageMetadata;
      try {
        const workspaceClaim =
          await this.#workspaceResolver.resolveManagedRuntimeWorkspace({
            workspaceId: prepared.binding.workspaceBindingId,
            revision: prepared.binding.workspaceBindingRevision,
            projectId: prepared.binding.executionProjectId,
          });
        metadata = stageMetadata(
          request,
          prepared.binding,
          expectedStart,
          workspaceClaim.takeCanonicalRoot(),
        );
      } catch {
        if (prepared.replayed) {
          return {
            ...base,
            outcome: "pending-reconciliation",
            reason: "replayed-start-rejected",
          };
        }
        if (
          !(await rollbackPreparedStart(
            this.#store,
            request,
            prepared.binding,
          ))
        ) {
          return {
            ...base,
            outcome: "pending-reconciliation",
            reason: "store-cleanup-unconfirmed",
          };
        }
        throw new StoreConflictError(
          "The managed Runtime workspace could not be prepared.",
        );
      }

      try {
        const candidate = await this.#host.stageRuntimeSession(
          metadata,
          ownedPrompt,
        );
        const parsed = runtimeStageResultSchema.safeParse(candidate);
        if (
          !parsed.success ||
          !stageReceiptMatches(parsed.data, metadata)
        ) {
          return {
            ...base,
            outcome: "pending-reconciliation",
            reason: "stage-outcome-unconfirmed",
          };
        }
      } catch {
        // Once the Host stage method has been entered, a transport failure can
        // occur after the Host retained the exact binding. Preserve the Store
        // pair so a retry uses the same AgentSession/provenance.
        return {
          ...base,
          outcome: "pending-reconciliation",
          reason: "stage-outcome-unconfirmed",
        };
      }

      let started: RuntimeSessionStartResultDto;
      try {
        const candidate = await this.#host.startRuntimeSession(
          expectedStart,
          runtimeStartIdempotencyKey(prepared.binding),
        );
        const parsed =
          runtimeSessionStartResultSchema.safeParse(candidate);
        if (!parsed.success) {
          return {
            ...base,
            outcome: "pending-reconciliation",
            reason: "start-outcome-unconfirmed",
          };
        }
        started = parsed.data;
      } catch {
        const probe = await this.#probeExisting(
          prepared.binding,
          expectedStart,
        );
        if (probe.kind === "accepted") {
          return {
            ...base,
            outcome: "accepted",
            hostState: probe.session.state,
            acceptanceSource: "session-probe",
          };
        }
        return {
          ...base,
          outcome: "pending-reconciliation",
          reason:
            probe.kind === "uncertain"
              ? probe.reason
              : "start-outcome-unconfirmed",
        };
      }

      if (
        !runtimeSessionMatchesExpectedStart(
          started.session,
          prepared.binding,
          expectedStart,
        )
      ) {
        return {
          ...base,
          outcome: "pending-reconciliation",
          reason: "host-provenance-mismatch",
        };
      }

      return {
        ...base,
        outcome: "accepted",
        hostState: started.session.state,
        acceptanceSource: "start-response",
        hostReplayed: started.replayed,
      };
    } finally {
      ownedPrompt.fill(0);
    }
  }

  async #probeExisting(
    binding: AuthorizedRuntimeChatBinding,
    expectedStart: RuntimeSessionStartParams,
  ): Promise<
    | { kind: "absent" }
    | { kind: "accepted"; session: RuntimeSessionRecordDto }
    | {
        kind: "uncertain";
        reason:
          | "host-session-probe-unavailable"
          | "host-provenance-mismatch";
      }
  > {
    let candidate: RuntimeSessionGetResult;
    try {
      const result = await this.#host.getRuntimeSession({
        sessionId: binding.runtimeSessionId,
      });
      const parsed = runtimeSessionGetResultSchema.safeParse(result);
      if (!parsed.success) {
        return {
          kind: "uncertain",
          reason: "host-session-probe-unavailable",
        };
      }
      candidate = parsed.data;
    } catch (error) {
      if (
        error instanceof AgentHostClientError &&
        error.code === "runtime_session_not_found" &&
        error.status === 404
      ) {
        return { kind: "absent" };
      }
      return {
        kind: "uncertain",
        reason: "host-session-probe-unavailable",
      };
    }
    if (
      !runtimeSessionMatchesExpectedStart(
        candidate.session,
        binding,
        expectedStart,
      )
    ) {
      return {
        kind: "uncertain",
        reason: "host-provenance-mismatch",
      };
    }
    return { kind: "accepted", session: candidate.session };
  }

}

function snapshotDispatchInput(
  input: AuthorizedRuntimeChatDispatchInput,
): DispatchRequestSnapshot {
  if (!input || typeof input !== "object") {
    throw new StoreValidationError(
      "Authorized Runtime Chat dispatch input is invalid.",
    );
  }
  const promptBytes = input.promptBytes;
  const threadId = input.threadId;
  const responseId = input.responseId;
  const userContent = input.userContent;
  const requestedReasoning = input.requestedReasoning;
  const resolvedReasoning = input.resolvedReasoning;
  let authorization: BeginAuthorizedRuntimeChatInput["authorization"];
  try {
    authorization = structuredClone(input.authorization);
  } catch {
    throw new StoreValidationError(
      "Authorized Runtime Chat dispatch input is invalid.",
    );
  }
  if (
    !(promptBytes instanceof Uint8Array) ||
    promptBytes.byteLength < 1 ||
    promptBytes.byteLength >
      DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES ||
    typeof threadId !== "string" ||
    !RUNTIME_CHAT_IDENTIFIER.test(threadId) ||
    typeof responseId !== "string" ||
    !RUNTIME_CHAT_IDENTIFIER.test(responseId) ||
    typeof userContent !== "string" ||
    !userContent.trim() ||
    Buffer.byteLength(userContent, "utf8") > 4 * 1024 * 1024 ||
    typeof requestedReasoning !== "string" ||
    !RUNTIME_CHAT_REASONING.has(requestedReasoning) ||
    typeof resolvedReasoning !== "string" ||
    !RUNTIME_CHAT_REASONING.has(resolvedReasoning) ||
    !validAuthorization(authorization)
  ) {
    throw new StoreValidationError(
      "Authorized Runtime Chat dispatch input is invalid.",
    );
  }
  const promptHash = createHash("sha256")
    .update(promptBytes)
    .digest("hex");
  return Object.freeze({
    threadId,
    responseId,
    userContent,
    authorization: Object.freeze(authorization),
    requestedReasoning,
    resolvedReasoning,
    promptBytes,
    promptHash,
    promptByteCount: promptBytes.byteLength,
  });
}

function validAuthorization(
  value: BeginAuthorizedRuntimeChatInput["authorization"],
): boolean {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== AUTHORIZATION_KEYS.size ||
    Object.keys(value).some(
      (key) => !AUTHORIZATION_KEYS.has(key),
    )
  ) {
    return false;
  }
  return (
    [
      value.agentDefinitionId,
      value.runtimeProfileId,
      value.modelProfileId,
      value.workspaceBindingId,
    ].every(
      (item) =>
        typeof item === "string" &&
        RUNTIME_CHAT_IDENTIFIER.test(item),
    ) &&
    [
      value.agentDefinitionRevision,
      value.runtimeProfileRevision,
      value.modelProfileRevision,
      value.workspaceBindingRevision,
    ].every(
      (item) =>
        Number.isSafeInteger(item) &&
        item > 0,
    )
  );
}

function snapshotPreparedStart(
  value: PreparedRuntimeChatStart,
): PreparedRuntimeChatStart {
  let candidate: unknown;
  try {
    candidate = structuredClone(value);
  } catch {
    throw new StoreValidationError(
      "Authorized Runtime Chat preparation is invalid.",
    );
  }
  if (
    !candidate ||
    typeof candidate !== "object" ||
    typeof (candidate as { replayed?: unknown }).replayed !==
      "boolean"
  ) {
    throw new StoreValidationError(
      "Authorized Runtime Chat preparation is invalid.",
    );
  }
  const assistantMessage = (
    candidate as {
      assistantMessage?: { id?: unknown };
    }
  ).assistantMessage;
  const binding = (
    candidate as {
      binding?: unknown;
    }
  ).binding;
  if (
    !assistantMessage ||
    typeof assistantMessage !== "object" ||
    typeof assistantMessage.id !== "string" ||
    !RUNTIME_CHAT_IDENTIFIER.test(assistantMessage.id) ||
    !validAuthorizedRuntimeBinding(binding)
  ) {
    throw new StoreValidationError(
      "Authorized Runtime Chat preparation is invalid.",
    );
  }
  Object.freeze(binding);
  const snapshot: PreparedRuntimeChatStart = {
    replayed: (
      candidate as { replayed: boolean }
    ).replayed,
    assistantMessage: {
      id: assistantMessage.id,
    },
    binding,
  };
  Object.freeze(snapshot.assistantMessage);
  Object.freeze(snapshot);
  return snapshot;
}

function validAuthorizedRuntimeBinding(
  value: unknown,
): value is AuthorizedRuntimeChatBinding {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !==
      AUTHORIZED_RUNTIME_BINDING_KEYS.size ||
    Object.keys(value).some(
      (key) => !AUTHORIZED_RUNTIME_BINDING_KEYS.has(key),
    )
  ) {
    return false;
  }
  const binding =
    value as Partial<AuthorizedRuntimeChatBinding>;
  return (
    binding.schemaVersion === 2 &&
    binding.runtimeKind === "codex-cli" &&
    [
      binding.runtimeSessionId,
      binding.runtimeProfileId,
      binding.modelProfileId,
      binding.workspaceBindingId,
      binding.permissionPolicyId,
      binding.providerId,
      binding.agentSessionId,
      binding.executionProjectId,
      binding.agentDefinitionId,
    ].every(
      (item) =>
        typeof item === "string" &&
        RUNTIME_CHAT_IDENTIFIER.test(item),
    ) &&
    [
      binding.runtimeProfileRevision,
      binding.modelProfileRevision,
      binding.agentDefinitionRevision,
      binding.workspaceBindingRevision,
    ].every(
      (item) =>
        typeof item === "number" &&
        Number.isSafeInteger(item) &&
        item > 0,
    ) &&
    binding.generation === 1 &&
    typeof binding.permissionPolicyHash === "string" &&
    RUNTIME_CHAT_HASH.test(binding.permissionPolicyHash) &&
    typeof binding.promptHash === "string" &&
    RUNTIME_CHAT_HASH.test(binding.promptHash) &&
    typeof binding.requestedModel === "string" &&
    RUNTIME_CHAT_MODEL.test(binding.requestedModel) &&
    typeof binding.resolvedModel === "string" &&
    RUNTIME_CHAT_MODEL.test(binding.resolvedModel) &&
    typeof binding.requestedReasoning === "string" &&
    RUNTIME_CHAT_REASONING.has(
      binding.requestedReasoning,
    ) &&
    typeof binding.resolvedReasoning === "string" &&
    RUNTIME_CHAT_REASONING.has(
      binding.resolvedReasoning,
    ) &&
    typeof binding.promptByteCount === "number" &&
    Number.isSafeInteger(binding.promptByteCount) &&
    binding.promptByteCount >= 1 &&
    binding.promptByteCount <=
      DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES
  );
}

function dispatchFingerprint(
  request: DispatchRequestSnapshot,
): string {
  return payloadHash({
    threadId: request.threadId,
    responseId: request.responseId,
    userContent: request.userContent,
    authorization: request.authorization,
    requestedReasoning: request.requestedReasoning,
    resolvedReasoning: request.resolvedReasoning,
    promptHash: request.promptHash,
    promptByteCount: request.promptByteCount,
  });
}

function copyPrompt(promptBytes: Uint8Array): Buffer {
  try {
    return Buffer.from(promptBytes);
  } catch {
    throw new StoreValidationError(
      "Authorized Runtime Chat prompt is invalid.",
    );
  }
}

function copyVerifiedPrompt(
  request: DispatchRequestSnapshot,
): Buffer {
  const ownedPrompt = copyPrompt(request.promptBytes);
  const promptHash = createHash("sha256")
    .update(ownedPrompt)
    .digest("hex");
  if (
    promptHash === request.promptHash &&
    ownedPrompt.byteLength === request.promptByteCount
  ) {
    return ownedPrompt;
  }
  ownedPrompt.fill(0);
  throw new StoreValidationError(
    "Authorized Runtime Chat prompt changed during dispatch.",
  );
}

function runtimeChatSessionId(
  threadId: string,
  responseId: string,
): string {
  return `runtime:chat:${sha256(
    `ari-runtime-chat-session-v1\0${threadId}\0${responseId}`,
  )}`;
}

function runtimeStartIdempotencyKey(
  binding: AuthorizedRuntimeChatBinding,
): string {
  return `runtime.start.${sha256(
    `ari-runtime-chat-start-v1\0${binding.runtimeSessionId}`,
  )}`;
}

function stageMetadata(
  request: AuthorizedRuntimeChatDispatchInput,
  binding: AuthorizedRuntimeChatBinding,
  start: RuntimeSessionStartParams,
  workspacePath: string,
): RuntimeStageMetadata {
  const metadata = runtimeStageMetadataSchema.parse({
    schemaVersion: 1,
    start,
    generation: 1,
    responseId: request.responseId,
    agentDefinitionId: binding.agentDefinitionId,
    agentDefinitionRevision: binding.agentDefinitionRevision,
    workspaceBindingRevision: binding.workspaceBindingRevision,
    workspacePath,
  });
  Object.freeze(metadata.start);
  return Object.freeze(metadata);
}

function runtimeStartParams(
  request: AuthorizedRuntimeChatDispatchInput,
  binding: AuthorizedRuntimeChatBinding,
): RuntimeSessionStartParams {
  return Object.freeze({
    sessionId: binding.runtimeSessionId,
    runtimeKind: binding.runtimeKind,
    // Only this server-owned, already-authorized Chat dispatch path may bind
    // a Runtime result to Ari's assistant/Usage terminal consumer. Generic
    // canaries and direct Host callers must opt into `none` explicitly.
    resultConsumer: "ari-runtime-chat-v1",
    projectId: binding.executionProjectId,
    threadId: request.threadId,
    attemptId: request.responseId,
    agentSessionId: binding.agentSessionId,
    runtimeProfileId: binding.runtimeProfileId,
    runtimeProfileRevision: binding.runtimeProfileRevision,
    modelProfileId: binding.modelProfileId,
    modelProfileRevision: binding.modelProfileRevision,
    requestedModel: binding.requestedModel,
    resolvedModel: binding.resolvedModel,
    requestedReasoning: binding.requestedReasoning,
    resolvedReasoning: binding.resolvedReasoning,
    workspaceBindingId: binding.workspaceBindingId,
    permissionPolicyId: binding.permissionPolicyId,
    permissionPolicyHash: binding.permissionPolicyHash,
    effectiveSandbox: "read-only",
    promptHash: binding.promptHash,
    promptByteCount: binding.promptByteCount,
  });
}

function stageReceiptMatches(
  staged: RuntimeStageResult,
  metadata: RuntimeStageMetadata,
): boolean {
  const receipt = staged.receipt;
  return (
    receipt.sessionId === metadata.start.sessionId &&
    receipt.responseId === metadata.responseId &&
    receipt.generation === metadata.generation &&
    receipt.agentDefinitionId === metadata.agentDefinitionId &&
    receipt.agentDefinitionRevision ===
      metadata.agentDefinitionRevision &&
    receipt.workspaceBindingId ===
      metadata.start.workspaceBindingId &&
    receipt.workspaceBindingRevision ===
      metadata.workspaceBindingRevision &&
    receipt.metadataHash === payloadHash(metadata) &&
    receipt.promptHash === metadata.start.promptHash &&
    receipt.promptByteCount === metadata.start.promptByteCount &&
    receipt.canonicalWorkspaceHash === sha256(metadata.workspacePath) &&
    receipt.canonicalWorkspaceByteCount ===
      Buffer.byteLength(metadata.workspacePath, "utf8")
  );
}

function assertPreparedStart(
  prepared: PreparedRuntimeChatStart,
  request: AuthorizedRuntimeChatDispatchInput,
  runtimeSessionId: string,
  promptHash: string,
  promptByteCount: number,
): void {
  if (
    !prepared ||
    typeof prepared.replayed !== "boolean" ||
    typeof prepared.assistantMessage?.id !== "string" ||
    !prepared.binding ||
    prepared.binding.schemaVersion !== 2 ||
    prepared.binding.runtimeSessionId !== runtimeSessionId ||
    prepared.binding.generation !== 1 ||
    typeof prepared.binding.executionProjectId !== "string" ||
    prepared.binding.executionProjectId.length < 1 ||
    prepared.binding.promptHash !== promptHash ||
    prepared.binding.promptByteCount !== promptByteCount ||
    prepared.binding.agentDefinitionId !==
      request.authorization.agentDefinitionId ||
    prepared.binding.agentDefinitionRevision !==
      request.authorization.agentDefinitionRevision ||
    prepared.binding.runtimeProfileId !==
      request.authorization.runtimeProfileId ||
    prepared.binding.runtimeProfileRevision !==
      request.authorization.runtimeProfileRevision ||
    prepared.binding.modelProfileId !==
      request.authorization.modelProfileId ||
    prepared.binding.modelProfileRevision !==
      request.authorization.modelProfileRevision ||
    prepared.binding.workspaceBindingId !==
      request.authorization.workspaceBindingId ||
    prepared.binding.workspaceBindingRevision !==
      request.authorization.workspaceBindingRevision ||
    prepared.binding.requestedReasoning !==
      request.requestedReasoning ||
    prepared.binding.resolvedReasoning !==
      request.resolvedReasoning
  ) {
    throw new StoreConflictError(
      "Authorized Runtime Chat preparation provenance does not match.",
    );
  }
}

function dispatchReceiptBase(
  request: AuthorizedRuntimeChatDispatchInput,
  prepared: PreparedRuntimeChatStart,
): RuntimeChatDispatchReceiptBase {
  return {
    schemaVersion: 1,
    threadId: request.threadId,
    responseId: request.responseId,
    assistantMessageId: prepared.assistantMessage.id,
    runtimeSessionId: prepared.binding.runtimeSessionId,
    generation: 1,
    storeReplayed: prepared.replayed,
  };
}

async function rollbackPreparedStart(
  store: RuntimeChatDispatchStore,
  request: AuthorizedRuntimeChatDispatchInput,
  binding: AuthorizedRuntimeChatBinding,
): Promise<boolean> {
  try {
    const result = await store.rollbackAuthorizedRuntimeChatStart({
      threadId: request.threadId,
      responseId: request.responseId,
      binding,
    });
    return result.rolledBack;
  } catch {
    return false;
  }
}

function runtimeSessionMatchesExpectedStart(
  session: RuntimeSessionRecordDto,
  binding: AuthorizedRuntimeChatBinding,
  expected: RuntimeSessionStartParams,
): boolean {
  return (
    runtimeSessionMatchesBinding(session, binding, {
      projectId: expected.projectId,
      threadId: expected.threadId,
    }) &&
    session.projectId === expected.projectId &&
    session.threadId === expected.threadId &&
    session.runId === expected.runId &&
    session.taskId === expected.taskId &&
    session.attemptId === expected.attemptId &&
    session.agentSessionId === expected.agentSessionId &&
    session.effectiveSandbox === "read-only"
  );
}
