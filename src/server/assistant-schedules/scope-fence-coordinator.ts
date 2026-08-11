import { randomUUID } from "node:crypto";

import { payloadHash } from "@/agent-host/canonical";
import type {
  AssistantScheduleScope,
  AssistantScheduleScopeAbortRpcParams,
  AssistantScheduleScopeCommitRpcParams,
  AssistantScheduleScopeOperationReadModel,
  AssistantScheduleScopePendingParams,
  AssistantScheduleScopePrepareRpcParams,
  AssistantScheduleScopeStatusParams,
} from "@/agent-host/schedules/assistant-schedule-scope-protocol";
import type { WorkspaceBinding } from "@/core/registry";
import type { AriStoreData, Project, Thread } from "@/core/types";
import type { AgentHostClient } from "@/server/agent-host/client";
import {
  StoreConflictError,
  StoreNotFoundError,
} from "@/server/store";

import {
  deletedAssistantScheduleScopeHash,
  projectAssistantScheduleEligibility,
  threadAssistantScheduleEligibility,
} from "./scope-commitment";

type ProjectAction = Extract<
  AssistantScheduleScopePrepareRpcParams,
  { scopeKind: "project" }
>["action"];
type ThreadAction = Extract<
  AssistantScheduleScopePrepareRpcParams,
  { scopeKind: "thread" }
>["action"];

type ScopeMutationResult = {
  scope: AssistantScheduleScope;
  replayed: boolean;
};

/**
 * The coordinator deliberately depends on the private Host client surface,
 * rather than exposing lifecycle commitments through a browser API.
 */
export interface AssistantScheduleScopeFenceHost {
  prepareAssistantScheduleScope(
    params: AssistantScheduleScopePrepareRpcParams,
  ): Promise<ScopeMutationResult>;
  commitAssistantScheduleScope(
    params: AssistantScheduleScopeCommitRpcParams,
  ): Promise<ScopeMutationResult>;
  abortAssistantScheduleScope(
    params: AssistantScheduleScopeAbortRpcParams,
  ): Promise<ScopeMutationResult>;
  getAssistantScheduleScopeStatus(
    params: AssistantScheduleScopeStatusParams,
  ): Promise<{
    scope?: AssistantScheduleScope;
    operation?: AssistantScheduleScopeOperationReadModel;
  }>;
  listPendingAssistantScheduleScopes(
    params?: AssistantScheduleScopePendingParams,
  ): Promise<{ scopes: AssistantScheduleScope[]; nextCursor?: string }>;
  beginAssistantScheduleScopeRecovery(params: {
    idempotencyKey: string;
    recoveryId: string;
  }): Promise<{ acquired: boolean; epoch?: number; expiresAt?: string }>;
  renewAssistantScheduleScopeRecovery(params: {
    idempotencyKey: string;
    recoveryId: string;
    epoch: number;
  }): Promise<{ acquired: boolean; epoch?: number; expiresAt?: string }>;
  endAssistantScheduleScopeRecovery(params: {
    idempotencyKey: string;
    recoveryId: string;
    epoch: number;
  }): Promise<{ acquired: boolean; epoch?: number; expiresAt?: string }>;
}

export interface AssistantScheduleScopeFenceStore {
  snapshot(): Promise<AriStoreData>;
}

export interface AssistantScheduleScopeFenceDependencies {
  store: AssistantScheduleScopeFenceStore;
  host: AssistantScheduleScopeFenceHost;
}

export type AssistantScheduleScopeFenceErrorCode =
  | "invalid_target"
  | "ambiguous_store_state"
  | "host_reconciliation_required"
  | "recovery_in_progress"
  | "recovery_fence_lost"
  | "recovery_limit_exceeded";

/** Fixed, content-free errors suitable for the server API error boundary. */
export class AssistantScheduleScopeFenceError extends Error {
  constructor(
    readonly code: AssistantScheduleScopeFenceErrorCode,
    message: string,
    readonly status: 409 | 503,
  ) {
    super(message);
    this.name = "AssistantScheduleScopeFenceError";
  }
}

export interface ProjectScopeView {
  project: Project;
  workspaceBindings: WorkspaceBinding[];
}

export type ProjectScopeTarget =
  | { project: Project; workspaceBindings: WorkspaceBinding[] }
  | { project: null; workspaceBindings?: never };

export interface ProjectScopeMutationContext {
  operationId: string;
  expectedUpdatedAt: string;
  source: ProjectScopeView;
  target: ProjectScopeTarget;
}

export type ProjectScopeResultContext = ProjectScopeTarget & {
  snapshot: AriStoreData;
};

export interface ProjectScopeMutationInput<T> {
  operationId: string;
  /** SHA-256 of the normalized server-side lifecycle request intent. */
  requestIntentHash: string;
  projectId: string;
  expectedUpdatedAt: string;
  action: ProjectAction;
  planTarget(
    source: ProjectScopeView,
  ): ProjectScopeTarget | Promise<ProjectScopeTarget>;
  /** Must call a Store method with context.expectedUpdatedAt as its CAS. */
  mutate(context: ProjectScopeMutationContext): Promise<void>;
  resultFromTarget(context: ProjectScopeResultContext): T;
}

export interface ThreadScopeView {
  thread: Thread;
  targetProject?: Project;
}

export type ThreadScopeTarget = { thread: Thread } | { thread: null };

export interface ThreadScopeMutationContext {
  operationId: string;
  expectedUpdatedAt: string;
  targetProjectExpectedUpdatedAt?: string;
  source: ThreadScopeView;
  target: ThreadScopeTarget;
}

export type ThreadScopeResultContext = ThreadScopeTarget & {
  snapshot: AriStoreData;
};

export interface ThreadScopeMutationInput<T> {
  operationId: string;
  /** SHA-256 of the normalized server-side lifecycle request intent. */
  requestIntentHash: string;
  threadId: string;
  expectedUpdatedAt: string;
  action: ThreadAction;
  planTarget(source: ThreadScopeView): ThreadScopeTarget;
  /** Must call a Store method with the exact CAS values from this context. */
  mutate(context: ThreadScopeMutationContext): Promise<void>;
  resultFromTarget(context: ThreadScopeResultContext): T;
}

export interface ScopeMutationOutcome<T> {
  result: T;
  recoveredStoreResponse: boolean;
  hostReplayed: boolean;
}

type ScopeDescriptor = {
  scopeKind: "project" | "thread";
  scopeId: string;
  lifecycleState: "active" | "archived" | "deleted";
  eligibilityHash: string;
  eligible: boolean;
  storeUpdatedAt?: string;
  projectId?: string;
};

type MutationPlan<T> = {
  operationId: string;
  requestIntentHash: string;
  action: ProjectAction | ThreadAction;
  source: ScopeDescriptor;
  target: ScopeDescriptor;
  mutate(): Promise<void>;
  readCurrent(snapshot: AriStoreData): ScopeDescriptor;
  resultFromTarget(snapshot: AriStoreData): T;
};

const PROJECT_ACTIONS = new Set<ProjectAction>([
  "archive",
  "restore",
  "delete",
  "eligibility-update",
  "workspace-rebind",
]);
const THREAD_ACTIONS = new Set<ThreadAction>([
  "archive",
  "restore",
  "move",
  "delete",
  "eligibility-update",
  "expiry-purge",
]);

// Recovery uses a keyset scan without a database-wide snapshot. Serializing
// every lifecycle preparation through this private module prevents a new
// preparation from being inserted behind the recovery cursor in this server.
let lifecycleGate: Promise<void> = Promise.resolve();

export function coordinateProjectAssistantScheduleScopeMutation<T>(
  input: ProjectScopeMutationInput<T>,
  dependencies: AssistantScheduleScopeFenceDependencies,
): Promise<ScopeMutationOutcome<T>> {
  return withLifecycleGate(() =>
    coordinateProjectScopeMutationInternal(input, dependencies));
}

async function coordinateProjectScopeMutationInternal<T>(
  input: ProjectScopeMutationInput<T>,
  dependencies: AssistantScheduleScopeFenceDependencies,
): Promise<ScopeMutationOutcome<T>> {
  const sourceSnapshot = await dependencies.store.snapshot();
  assertDigest(input.requestIntentHash);
  const project = sourceSnapshot.projects.find((item) =>
    item.id === input.projectId);
  const operationStatus = await dependencies.host
    .getAssistantScheduleScopeStatus({ operationId: input.operationId });
  let replayablePreparation:
    | AssistantScheduleScopeOperationReadModel
    | undefined;
  if (operationStatus.operation) {
    const replay = await resolveExistingOperation(
      operationStatus.operation,
      {
        scopeKind: "project",
        scopeId: input.projectId,
        action: input.action,
        expectedStoreUpdatedAt: input.expectedUpdatedAt,
        requestIntentHash: input.requestIntentHash,
        current: project
          ? projectDescriptor(projectView(sourceSnapshot, project))
          : deletedDescriptor("project", input.projectId),
        resultFromTarget: () => input.resultFromTarget(project
          ? { ...projectView(sourceSnapshot, project), snapshot: sourceSnapshot }
          : { project: null, snapshot: sourceSnapshot }),
      },
      dependencies.host,
    );
    if (replay) return replay;
    replayablePreparation = operationStatus.operation;
  }
  if (!project) throw new StoreNotFoundError("Project", input.projectId);
  assertExpectedUpdatedAt(project.updatedAt, input.expectedUpdatedAt, "Project");

  const sourceView = projectView(sourceSnapshot, project);
  const source = projectDescriptor(sourceView);
  let targetView: ProjectScopeTarget;
  try {
    targetView = await input.planTarget(structuredClone(sourceView));
  } catch (error) {
    if (replayablePreparation) {
      await abortReplayWhoseStoreRemainsAtSource(
        replayablePreparation,
        input.requestIntentHash,
        dependencies.host,
      );
    }
    throw error;
  }
  validateProjectTarget(input.action, input.projectId, targetView);
  const target = targetView.project
    ? projectDescriptor(targetView)
    : deletedDescriptor("project", input.projectId);
  assertCommitmentChanges(source, target);

  return coordinateScopeMutation({
    operationId: input.operationId,
    requestIntentHash: input.requestIntentHash,
    action: input.action,
    source,
    target,
    mutate: async () => input.mutate({
      operationId: input.operationId,
      expectedUpdatedAt: source.storeUpdatedAt!,
      source: structuredClone(sourceView),
      target: structuredClone(targetView),
    }),
    readCurrent: (snapshot) => {
      const current = snapshot.projects.find((item) =>
        item.id === input.projectId);
      return current
        ? projectDescriptor(projectView(snapshot, current))
        : deletedDescriptor("project", input.projectId);
    },
    resultFromTarget: (snapshot) => {
      const current = snapshot.projects.find((item) =>
        item.id === input.projectId);
      return input.resultFromTarget(current
        ? { ...projectView(snapshot, current), snapshot }
        : { project: null, snapshot });
    },
  }, dependencies);
}

/** Project workspace changes share the Project lifecycle commitment. */
export async function coordinateWorkspaceAssistantScheduleScopeMutation<T>(
  input: Omit<ProjectScopeMutationInput<T>, "action">,
  dependencies: AssistantScheduleScopeFenceDependencies,
): Promise<ScopeMutationOutcome<T>> {
  return coordinateProjectAssistantScheduleScopeMutation({
    ...input,
    action: "workspace-rebind",
  }, dependencies);
}

export function coordinateThreadAssistantScheduleScopeMutation<T>(
  input: ThreadScopeMutationInput<T>,
  dependencies: AssistantScheduleScopeFenceDependencies,
): Promise<ScopeMutationOutcome<T>> {
  return withLifecycleGate(() =>
    coordinateThreadScopeMutationInternal(input, dependencies));
}

async function coordinateThreadScopeMutationInternal<T>(
  input: ThreadScopeMutationInput<T>,
  dependencies: AssistantScheduleScopeFenceDependencies,
): Promise<ScopeMutationOutcome<T>> {
  const sourceSnapshot = await dependencies.store.snapshot();
  assertDigest(input.requestIntentHash);
  const thread = sourceSnapshot.threads.find((item) =>
    item.id === input.threadId);
  const operationStatus = await dependencies.host
    .getAssistantScheduleScopeStatus({ operationId: input.operationId });
  if (operationStatus.operation) {
    const replay = await resolveExistingOperation(
      operationStatus.operation,
      {
        scopeKind: "thread",
        scopeId: input.threadId,
        action: input.action,
        expectedStoreUpdatedAt: input.expectedUpdatedAt,
        requestIntentHash: input.requestIntentHash,
        current: thread
          ? threadDescriptor(thread)
          : descriptorFromSnapshot(
              sourceSnapshot,
              operationStatus.operation.preparedScope,
            ),
        resultFromTarget: () => input.resultFromTarget({
          thread: thread ?? null,
          snapshot: sourceSnapshot,
        }),
      },
      dependencies.host,
    );
    if (replay) return replay;
  }
  if (!thread) throw new StoreNotFoundError("Thread", input.threadId);
  assertExpectedUpdatedAt(thread.updatedAt, input.expectedUpdatedAt, "Thread");

  const sourceProject = sourceSnapshot.projects.find((item) =>
    item.id === thread.projectId);
  if (!sourceProject) {
    throw new AssistantScheduleScopeFenceError(
      "invalid_target",
      "The Schedule lifecycle source is not internally consistent.",
      409,
    );
  }
  const initialView: ThreadScopeView = { thread };
  const targetView = input.planTarget(structuredClone(initialView));
  validateThreadTarget(input.action, thread, targetView);
  const targetProject = targetView.thread &&
    targetView.thread.projectId !== thread.projectId
    ? sourceSnapshot.projects.find((item) =>
        item.id === targetView.thread!.projectId)
    : undefined;
  if (targetView.thread && input.action === "move" && !targetProject) {
    throw new StoreNotFoundError("Project", targetView.thread.projectId);
  }
  const sourceView: ThreadScopeView = {
    thread,
    ...(targetProject ? { targetProject } : {}),
  };
  const source = threadDescriptor(thread);
  const target = targetView.thread
    ? threadDescriptor(targetView.thread)
    : deletedDescriptor("thread", thread.id, thread.projectId);
  assertCommitmentChanges(source, target);

  return coordinateScopeMutation({
    operationId: input.operationId,
    requestIntentHash: input.requestIntentHash,
    action: input.action,
    source,
    target,
    mutate: async () => input.mutate({
      operationId: input.operationId,
      expectedUpdatedAt: source.storeUpdatedAt!,
      ...(targetProject
        ? { targetProjectExpectedUpdatedAt: targetProject.updatedAt }
        : {}),
      source: structuredClone(sourceView),
      target: structuredClone(targetView),
    }),
    readCurrent: (snapshot) => {
      const current = snapshot.threads.find((item) =>
        item.id === input.threadId);
      return current
        ? threadDescriptor(current)
        : deletedDescriptor("thread", input.threadId, thread.projectId);
    },
    resultFromTarget: (snapshot) => input.resultFromTarget({
      thread: snapshot.threads.find((item) => item.id === input.threadId) ?? null,
      snapshot,
    }),
  }, dependencies);
}

async function coordinateScopeMutation<T>(
  plan: MutationPlan<T>,
  dependencies: AssistantScheduleScopeFenceDependencies,
): Promise<ScopeMutationOutcome<T>> {
  const operationIntentHash = scopeOperationIntentHash(plan);
  const prepareParams = prepareParamsFor(plan, operationIntentHash);

  // No Store mutation may run before this durable Host fence succeeds.
  const prepared = await dependencies.host.prepareAssistantScheduleScope(
    prepareParams,
  );
  assertPreparedReceipt(prepared.scope, plan, operationIntentHash);

  let mutationError: unknown;
  try {
    await plan.mutate();
  } catch (error) {
    mutationError = error;
  }

  let targetSnapshot: AriStoreData;
  try {
    targetSnapshot = await dependencies.store.snapshot();
  } catch {
    throw reconciliationRequired();
  }
  const current = plan.readCurrent(targetSnapshot);
  const matchesSource = sameCommitment(current, plan.source);
  const matchesTarget = sameCommitment(current, plan.target);

  if (matchesSource && !matchesTarget) {
    try {
      await settleAbort(
        dependencies.host,
        prepared.scope,
        plan,
        operationIntentHash,
      );
    } catch {
      throw reconciliationRequired();
    }
    if (mutationError !== undefined) throw mutationError;
    throw new AssistantScheduleScopeFenceError(
      "invalid_target",
      "The Store mutation did not produce its committed target.",
      409,
    );
  }

  if (!matchesTarget || matchesSource) {
    // Never guess after an unrecognized Store state. The Host preparation is
    // intentionally retained so Schedule mutations remain fenced.
    throw new AssistantScheduleScopeFenceError(
      "ambiguous_store_state",
      "The Schedule lifecycle Store state is ambiguous; the fence remains pending.",
      503,
    );
  }

  let committed: ScopeMutationResult;
  try {
    committed = await settleCommit(
      dependencies.host,
      prepared.scope,
      plan,
      current,
      operationIntentHash,
    );
  } catch {
    throw reconciliationRequired();
  }
  return {
    result: plan.resultFromTarget(targetSnapshot),
    recoveredStoreResponse: mutationError !== undefined,
    hostReplayed: prepared.replayed || committed.replayed,
  };
}

async function resolveExistingOperation<T>(
  operation: AssistantScheduleScopeOperationReadModel,
  expected: {
    scopeKind: "project" | "thread";
    scopeId: string;
    action: ProjectAction | ThreadAction;
    expectedStoreUpdatedAt: string;
    requestIntentHash: string;
    current: ScopeDescriptor;
    resultFromTarget(): T;
  },
  host: AssistantScheduleScopeFenceHost,
): Promise<ScopeMutationOutcome<T> | undefined> {
  const prepared = operation.preparedScope;
  const pending = prepared.pending;
  if (
    operation.scopeKind !== expected.scopeKind ||
    operation.scopeId !== expected.scopeId ||
    operation.action !== expected.action ||
    operation.operationId !== pending?.operationId ||
    operation.operationIntentHash !== pending.operationIntentHash ||
    pending.expectedStoreUpdatedAt !== expected.expectedStoreUpdatedAt ||
    prepared.scopeKind !== expected.scopeKind ||
    prepared.scopeId !== expected.scopeId
  ) {
    invalidTarget();
  }

  const source = sourceDescriptorFromPending(prepared);
  const target = targetDescriptorFromPending(prepared);
  const plan = recoveryPlan(
    prepared,
    source,
    target,
    expected.requestIntentHash,
  );
  if (scopeOperationIntentHash(plan) !== operation.operationIntentHash) {
    invalidTarget();
  }
  const matchesSource = sameCommitment(expected.current, source);
  const matchesTarget = sameCommitment(expected.current, target);

  if (operation.resolution === "preparing") {
    if (matchesSource && !matchesTarget) return undefined;
    if (matchesTarget && !matchesSource) {
      const committed = await settleCommit(
        host,
        prepared,
        plan,
        expected.current,
        operation.operationIntentHash,
      );
      return {
        result: expected.resultFromTarget(),
        recoveredStoreResponse: true,
        hostReplayed: committed.replayed,
      };
    }
    throw new AssistantScheduleScopeFenceError(
      "ambiguous_store_state",
      "The Schedule lifecycle Store state is ambiguous; the fence remains pending.",
      503,
    );
  }

  const resulting = operation.resultingScope;
  if (!resulting) throw reconciliationRequired();
  if (operation.resolution === "committed") {
    if (
      !matchesTarget ||
      matchesSource ||
      !isCommittedReceipt(resulting, plan, expected.current)
    ) {
      throw new AssistantScheduleScopeFenceError(
        "ambiguous_store_state",
        "The completed Schedule lifecycle operation no longer matches the Store.",
        409,
      );
    }
    return {
      result: expected.resultFromTarget(),
      recoveredStoreResponse: true,
      hostReplayed: true,
    };
  }

  if (!matchesSource || matchesTarget || !isAbortedReceipt(resulting, plan)) {
    throw new AssistantScheduleScopeFenceError(
      "ambiguous_store_state",
      "The aborted Schedule lifecycle operation no longer matches the Store.",
      409,
    );
  }
  throw new AssistantScheduleScopeFenceError(
    "invalid_target",
    "The Schedule lifecycle operation was already aborted; use a new operation ID.",
    409,
  );
}

/**
 * A replayed prepare may be discovered before a server-only target can be
 * reconstructed (for example, a linked folder disappeared after the Host
 * durably prepared but before the Store mutation). If the Store still matched
 * the exact source, release only that exact operation before surfacing the
 * target preparation error.
 */
async function abortReplayWhoseStoreRemainsAtSource(
  operation: AssistantScheduleScopeOperationReadModel,
  requestIntentHash: string,
  host: AssistantScheduleScopeFenceHost,
) {
  if (operation.resolution !== "preparing") {
    throw reconciliationRequired();
  }
  const prepared = operation.preparedScope;
  const source = sourceDescriptorFromPending(prepared);
  const target = targetDescriptorFromPending(prepared);
  const plan = recoveryPlan(
    prepared,
    source,
    target,
    requestIntentHash,
  );
  if (scopeOperationIntentHash(plan) !== operation.operationIntentHash) {
    invalidTarget();
  }
  try {
    await settleAbort(
      host,
      prepared,
      plan,
      operation.operationIntentHash,
    );
  } catch {
    throw reconciliationRequired();
  }
}

export type PendingScopeRecoveryDisposition = "committed" | "aborted";

export interface PendingScopeRecoveryResult {
  resolved: Array<{
    scopeKind: "project" | "thread";
    scopeId: string;
    disposition: PendingScopeRecoveryDisposition;
  }>;
  unresolved: Array<{
    scopeKind: "project" | "thread";
    scopeId: string;
    reason: "ambiguous_store_state" | "invalid_pending_intent";
  }>;
  pages: number;
}

/**
 * Reconciles crash-left preparations without TTL release. Only an exact
 * source or target commitment is actionable; every other state stays fenced.
 */
export function recoverPendingAssistantScheduleScopes(
  dependencies: AssistantScheduleScopeFenceDependencies,
  options: { pageSize?: number; maxPages?: number } = {},
): Promise<PendingScopeRecoveryResult> {
  return withLifecycleGate(() =>
    recoverPendingAssistantScheduleScopesWithHostFence(dependencies, options));
}

async function recoverPendingAssistantScheduleScopesWithHostFence(
  dependencies: AssistantScheduleScopeFenceDependencies,
  options: { pageSize?: number; maxPages?: number },
): Promise<PendingScopeRecoveryResult> {
  const recoveryId = randomUUID();
  const begin = await dependencies.host.beginAssistantScheduleScopeRecovery({
    idempotencyKey: `scope-recovery:begin:${recoveryId}`,
    recoveryId,
  });
  if (!begin.acquired || begin.epoch === undefined) {
    throw new AssistantScheduleScopeFenceError(
      "recovery_in_progress",
      "Another Schedule lifecycle recovery is already active.",
      503,
    );
  }
  const epoch = begin.epoch;
  let completed = false;
  try {
    const result = await recoverPendingAssistantScheduleScopesInternal(
      dependencies,
      options,
      async (checkpoint) => {
        const renewed = await dependencies.host
          .renewAssistantScheduleScopeRecovery({
            idempotencyKey:
              `scope-recovery:renew:${recoveryId}:${epoch}:${checkpoint}`,
            recoveryId,
            epoch,
          });
        if (!renewed.acquired || renewed.epoch !== epoch) {
          throw recoveryFenceLost();
        }
      },
    );
    completed = true;
    return result;
  } finally {
    try {
      await dependencies.host.endAssistantScheduleScopeRecovery({
        idempotencyKey: `scope-recovery:end:${recoveryId}:${epoch}`,
        recoveryId,
        epoch,
      });
    } catch (error) {
      if (completed) throw error;
    }
  }
}

async function recoverPendingAssistantScheduleScopesInternal(
  dependencies: AssistantScheduleScopeFenceDependencies,
  options: { pageSize?: number; maxPages?: number } = {},
  renewFence: (checkpoint: number) => Promise<void>,
): Promise<PendingScopeRecoveryResult> {
  const pageSize = Math.max(1, Math.min(500, options.pageSize ?? 100));
  const maxPages = Math.max(1, Math.min(1_000, options.maxPages ?? 100));
  const result: PendingScopeRecoveryResult = {
    resolved: [],
    unresolved: [],
    pages: 0,
  };
  const seenCursors = new Set<string>();
  let afterScopeKey: string | undefined;
  let checkpoint = 0;

  while (result.pages < maxPages) {
    await renewFence(checkpoint++);
    const page = await dependencies.host.listPendingAssistantScheduleScopes({
      limit: pageSize,
      ...(afterScopeKey ? { afterScopeKey } : {}),
    });
    result.pages += 1;
    for (const scope of page.scopes) {
      const pending = scope.pending;
      if (
        scope.state !== "preparing" ||
        !pending ||
        !pendingMatchesScopeKind(scope)
      ) {
        result.unresolved.push({
          scopeKind: scope.scopeKind,
          scopeId: scope.scopeId,
          reason: "invalid_pending_intent",
        });
        continue;
      }
      const snapshot = await dependencies.store.snapshot();
      const current = descriptorFromSnapshot(snapshot, scope);
      const source = sourceDescriptorFromPending(scope);
      const target = targetDescriptorFromPending(scope);
      const matchesSource = sameCommitment(current, source);
      const matchesTarget = sameCommitment(current, target);

      if (matchesSource && !matchesTarget) {
        await settleAbort(
          dependencies.host,
          scope,
          recoveryPlan(scope, source, target),
          pending.operationIntentHash,
        );
        result.resolved.push({
          scopeKind: scope.scopeKind,
          scopeId: scope.scopeId,
          disposition: "aborted",
        });
      } else if (matchesTarget && !matchesSource) {
        await settleCommit(
          dependencies.host,
          scope,
          recoveryPlan(scope, source, target),
          current,
          pending.operationIntentHash,
        );
        result.resolved.push({
          scopeKind: scope.scopeKind,
          scopeId: scope.scopeId,
          disposition: "committed",
        });
      } else {
        result.unresolved.push({
          scopeKind: scope.scopeKind,
          scopeId: scope.scopeId,
          reason: "ambiguous_store_state",
        });
      }
    }

    if (!page.nextCursor) {
      await renewFence(checkpoint);
      return result;
    }
    if (seenCursors.has(page.nextCursor)) {
      throw new AssistantScheduleScopeFenceError(
        "recovery_limit_exceeded",
        "Schedule lifecycle recovery returned a repeated cursor.",
        503,
      );
    }
    seenCursors.add(page.nextCursor);
    afterScopeKey = page.nextCursor;
  }

  throw new AssistantScheduleScopeFenceError(
    "recovery_limit_exceeded",
    "Schedule lifecycle recovery exceeded its bounded page limit.",
    503,
  );
}

export function assistantScheduleScopeFenceIdempotencyKey(
  phase: "prepare" | "commit" | "abort",
  operationId: string,
  scopeKind: "project" | "thread",
  scopeId: string,
) {
  return `assistant-scope-${phase}:web:${operationId}:${scopeKind}:${scopeId}`;
}

function prepareParamsFor(
  plan: MutationPlan<unknown>,
  operationIntentHash: string,
): AssistantScheduleScopePrepareRpcParams {
  if (plan.source.lifecycleState === "deleted") invalidTarget();
  const common = {
    idempotencyKey: assistantScheduleScopeFenceIdempotencyKey(
      "prepare",
      plan.operationId,
      plan.source.scopeKind,
      plan.source.scopeId,
    ),
    operationId: plan.operationId,
    operationIntentHash,
    expectedStoreUpdatedAt: plan.source.storeUpdatedAt!,
    sourceEligibilityHash: plan.source.eligibilityHash,
    sourceEligible: plan.source.eligible,
    sourceState: plan.source.lifecycleState,
    targetEligibilityHash: plan.target.eligibilityHash,
    targetEligible: plan.target.eligible,
  };
  return plan.source.scopeKind === "project"
    ? {
        ...common,
        scopeKind: "project",
        projectId: plan.source.scopeId,
        action: plan.action as ProjectAction,
      }
    : {
        ...common,
        scopeKind: "thread",
        threadId: plan.source.scopeId,
        sourceProjectId: plan.source.projectId!,
        ...(plan.action === "move"
          ? { targetProjectId: plan.target.projectId }
          : {}),
        action: plan.action as ThreadAction,
      };
}

async function settleCommit(
  host: AssistantScheduleScopeFenceHost,
  prepared: AssistantScheduleScope,
  plan: MutationPlan<unknown>,
  target: ScopeDescriptor,
  operationIntentHash: string,
): Promise<ScopeMutationResult> {
  const params = commitParamsFor(
    prepared,
    plan,
    target,
    operationIntentHash,
  );
  try {
    const committed = await host.commitAssistantScheduleScope(params);
    assertCommittedReceipt(committed.scope, plan, target);
    return committed;
  } catch {
    const status = await host.getAssistantScheduleScopeStatus(
      { operationId: plan.operationId },
    );
    const operation = status.operation;
    if (
      !operation ||
      !operationMatchesPlan(operation, plan, operationIntentHash)
    ) {
      throw reconciliationRequired();
    }
    if (
      operation.resolution === "committed" &&
      operation.resultingScope &&
      isCommittedReceipt(operation.resultingScope, plan, target)
    ) {
      return { scope: operation.resultingScope, replayed: true };
    }
    if (operation.resolution === "preparing") {
      const replay = await host.commitAssistantScheduleScope({
        ...params,
        expectedVersion: operation.preparedScope.version,
      });
      assertCommittedReceipt(replay.scope, plan, target);
      return replay;
    }
    throw reconciliationRequired();
  }
}

async function settleAbort(
  host: AssistantScheduleScopeFenceHost,
  prepared: AssistantScheduleScope,
  plan: MutationPlan<unknown>,
  operationIntentHash: string,
): Promise<ScopeMutationResult> {
  const params = abortParamsFor(prepared, plan, operationIntentHash);
  try {
    const aborted = await host.abortAssistantScheduleScope(params);
    assertAbortedReceipt(aborted.scope, plan);
    return aborted;
  } catch {
    const status = await host.getAssistantScheduleScopeStatus(
      { operationId: plan.operationId },
    );
    const operation = status.operation;
    if (
      !operation ||
      !operationMatchesPlan(operation, plan, operationIntentHash)
    ) {
      throw reconciliationRequired();
    }
    if (
      operation.resolution === "aborted" &&
      operation.resultingScope &&
      isAbortedReceipt(operation.resultingScope, plan)
    ) {
      return { scope: operation.resultingScope, replayed: true };
    }
    if (operation.resolution === "preparing") {
      const replay = await host.abortAssistantScheduleScope({
        ...params,
        expectedVersion: operation.preparedScope.version,
      });
      assertAbortedReceipt(replay.scope, plan);
      return replay;
    }
    throw reconciliationRequired();
  }
}

function commitParamsFor(
  prepared: AssistantScheduleScope,
  plan: MutationPlan<unknown>,
  target: ScopeDescriptor,
  operationIntentHash: string,
): AssistantScheduleScopeCommitRpcParams {
  const common = {
    idempotencyKey: assistantScheduleScopeFenceIdempotencyKey(
      "commit",
      plan.operationId,
      target.scopeKind,
      target.scopeId,
    ),
    operationId: plan.operationId,
    operationIntentHash,
    expectedVersion: prepared.version,
    ...(target.storeUpdatedAt
      ? { committedStoreUpdatedAt: target.storeUpdatedAt }
      : {}),
    committedEligibilityHash: target.eligibilityHash,
    committedEligible: target.eligible,
  };
  return target.scopeKind === "project"
    ? {
        ...common,
        scopeKind: "project",
        projectId: target.scopeId,
      }
    : {
        ...common,
        scopeKind: "thread",
        threadId: target.scopeId,
        committedProjectId: target.projectId!,
      };
}

function abortParamsFor(
  prepared: AssistantScheduleScope,
  plan: MutationPlan<unknown>,
  operationIntentHash: string,
): AssistantScheduleScopeAbortRpcParams {
  const common = {
    idempotencyKey: assistantScheduleScopeFenceIdempotencyKey(
      "abort",
      plan.operationId,
      plan.source.scopeKind,
      plan.source.scopeId,
    ),
    operationId: plan.operationId,
    operationIntentHash,
    expectedVersion: prepared.version,
  };
  return plan.source.scopeKind === "project"
    ? {
        ...common,
        scopeKind: "project",
        projectId: plan.source.scopeId,
      }
    : {
        ...common,
        scopeKind: "thread",
        threadId: plan.source.scopeId,
      };
}

function scopeOperationIntentHash(plan: MutationPlan<unknown>) {
  return payloadHash({
    schemaVersion: 1,
    operation: "assistant-schedule-scope-lifecycle",
    operationId: plan.operationId,
    scopeKind: plan.source.scopeKind,
    scopeId: plan.source.scopeId,
    action: plan.action,
    requestIntentHash: plan.requestIntentHash,
    expectedStoreUpdatedAt: plan.source.storeUpdatedAt,
    source: safeDescriptorCommitment(plan.source),
    target: safeDescriptorCommitment(plan.target),
  });
}

function safeDescriptorCommitment(descriptor: ScopeDescriptor) {
  return {
    lifecycleState: descriptor.lifecycleState,
    eligibilityHash: descriptor.eligibilityHash,
    eligible: descriptor.eligible,
    ...(descriptor.projectId ? { projectId: descriptor.projectId } : {}),
  };
}

function projectView(snapshot: AriStoreData, project: Project): ProjectScopeView {
  return {
    project: structuredClone(project),
    workspaceBindings: snapshot.workspaceBindings
      .filter((binding) => binding.projectId === project.id)
      .map((binding) => structuredClone(binding)),
  };
}

function projectDescriptor(view: ProjectScopeView): ScopeDescriptor {
  const commitment = projectAssistantScheduleEligibility(
    view.project,
    view.workspaceBindings,
  );
  return {
    scopeKind: "project",
    scopeId: view.project.id,
    lifecycleState: view.project.status,
    eligibilityHash: commitment.eligibilityHash,
    eligible: commitment.eligible,
    storeUpdatedAt: commitment.storeUpdatedAt,
  };
}

function threadDescriptor(thread: Thread): ScopeDescriptor {
  const commitment = threadAssistantScheduleEligibility(thread);
  return {
    scopeKind: "thread",
    scopeId: thread.id,
    lifecycleState: thread.status,
    eligibilityHash: commitment.eligibilityHash,
    eligible: commitment.eligible,
    storeUpdatedAt: commitment.storeUpdatedAt,
    projectId: commitment.projectId,
  };
}

function deletedDescriptor(
  scopeKind: "project" | "thread",
  scopeId: string,
  projectId?: string,
): ScopeDescriptor {
  return {
    scopeKind,
    scopeId,
    lifecycleState: "deleted",
    eligibilityHash: deletedAssistantScheduleScopeHash(scopeKind, scopeId),
    eligible: false,
    ...(projectId ? { projectId } : {}),
  };
}

function descriptorFromSnapshot(
  snapshot: AriStoreData,
  scope: AssistantScheduleScope,
): ScopeDescriptor {
  if (scope.scopeKind === "project") {
    const project = snapshot.projects.find((item) => item.id === scope.scopeId);
    return project
      ? projectDescriptor(projectView(snapshot, project))
      : deletedDescriptor("project", scope.scopeId);
  }
  const thread = snapshot.threads.find((item) => item.id === scope.scopeId);
  return thread
    ? threadDescriptor(thread)
    : deletedDescriptor(
        "thread",
        scope.scopeId,
        scope.pending?.targetProjectId ??
          scope.pending?.sourceProjectId ??
          scope.projectId,
      );
}

function sourceDescriptorFromPending(
  scope: AssistantScheduleScope,
): ScopeDescriptor {
  const previous = scope.pending!.previous;
  return {
    scopeKind: scope.scopeKind,
    scopeId: scope.scopeId,
    lifecycleState: previous.state,
    eligibilityHash: previous.eligibilityHash,
    eligible: previous.eligible,
    ...(previous.storeUpdatedAt
      ? { storeUpdatedAt: previous.storeUpdatedAt }
      : {}),
    ...(scope.scopeKind === "thread"
      ? {
          projectId: scope.pending!.sourceProjectId ?? previous.projectId,
        }
      : {}),
  };
}

function targetDescriptorFromPending(
  scope: AssistantScheduleScope,
): ScopeDescriptor {
  const pending = scope.pending!;
  return {
    scopeKind: scope.scopeKind,
    scopeId: scope.scopeId,
    lifecycleState: committedState(pending.action),
    eligibilityHash: pending.targetEligibilityHash,
    eligible: pending.targetEligible,
    ...(scope.scopeKind === "thread"
      ? {
          projectId: pending.targetProjectId ?? pending.sourceProjectId,
        }
      : {}),
  };
}

function recoveryPlan(
  scope: AssistantScheduleScope,
  source: ScopeDescriptor,
  target: ScopeDescriptor,
  requestIntentHash = "0".repeat(64),
): MutationPlan<void> {
  return {
    operationId: scope.pending!.operationId,
    requestIntentHash,
    action: scope.pending!.action,
    source,
    target,
    mutate: async () => undefined,
    readCurrent: () => target,
    resultFromTarget: () => undefined,
  };
}

function validateProjectTarget(
  action: ProjectAction,
  projectId: string,
  target: ProjectScopeTarget,
) {
  if (action === "delete") {
    if (target.project !== null) invalidTarget();
    return;
  }
  if (!target.project || target.project.id !== projectId) invalidTarget();
  if (target.workspaceBindings.some((binding) =>
    binding.projectId !== projectId)) invalidTarget();
  if (action === "archive" && target.project.status !== "archived") {
    invalidTarget();
  }
  if (action === "restore" && target.project.status !== "active") {
    invalidTarget();
  }
  if (
    (action === "eligibility-update" || action === "workspace-rebind") &&
    target.project.status !== "active"
  ) {
    invalidTarget();
  }
}

function validateThreadTarget(
  action: ThreadAction,
  source: Thread,
  target: ThreadScopeTarget,
) {
  if (action === "delete" || action === "expiry-purge") {
    if (target.thread !== null) invalidTarget();
    return;
  }
  if (!target.thread || target.thread.id !== source.id) invalidTarget();
  if (action === "archive" && target.thread.status !== "archived") {
    invalidTarget();
  }
  if (action === "restore" && target.thread.status !== "active") {
    invalidTarget();
  }
  if (action === "move") {
    if (target.thread.projectId === source.projectId) invalidTarget();
  } else if (target.thread.projectId !== source.projectId) {
    invalidTarget();
  }
}

function pendingMatchesScopeKind(scope: AssistantScheduleScope) {
  const pending = scope.pending;
  if (!pending) return false;
  if (scope.scopeKind === "project") {
    return PROJECT_ACTIONS.has(pending.action as ProjectAction) &&
      !pending.sourceProjectId &&
      !pending.targetProjectId;
  }
  return THREAD_ACTIONS.has(pending.action as ThreadAction) &&
    Boolean(pending.sourceProjectId) &&
    ((pending.action === "move") === Boolean(pending.targetProjectId));
}

function assertExpectedUpdatedAt(
  current: string,
  expected: string,
  label: "Project" | "Thread",
) {
  if (current !== expected) {
    throw new StoreConflictError(`${label} changed after it was read.`);
  }
}

function assertCommitmentChanges(
  source: ScopeDescriptor,
  target: ScopeDescriptor,
) {
  if (sameCommitment(source, target)) invalidTarget();
}

function sameCommitment(left: ScopeDescriptor, right: ScopeDescriptor) {
  return left.scopeKind === right.scopeKind &&
    left.scopeId === right.scopeId &&
    left.lifecycleState === right.lifecycleState &&
    left.eligibilityHash === right.eligibilityHash &&
    left.eligible === right.eligible &&
    left.projectId === right.projectId;
}

function assertPreparedReceipt(
  scope: AssistantScheduleScope,
  plan: MutationPlan<unknown>,
  operationIntentHash: string,
) {
  if (!isSamePendingOperation(scope, plan, operationIntentHash)) {
    throw reconciliationRequired();
  }
}

function isSamePendingOperation(
  scope: AssistantScheduleScope,
  plan: MutationPlan<unknown>,
  operationIntentHash: string,
) {
  const pending = scope.pending;
  const previous = pending?.previous;
  return scope.scopeKind === plan.source.scopeKind &&
    scope.scopeId === plan.source.scopeId &&
    scope.state === "preparing" &&
    scope.eligibilityHash === plan.source.eligibilityHash &&
    scope.eligible === plan.source.eligible &&
    scope.storeUpdatedAt === plan.source.storeUpdatedAt &&
    (scope.scopeKind === "project" ||
      scope.projectId === plan.source.projectId) &&
    pending?.operationId === plan.operationId &&
    pending.operationIntentHash === operationIntentHash &&
    pending.action === plan.action &&
    pending.expectedStoreUpdatedAt === plan.source.storeUpdatedAt &&
    pending.targetEligibilityHash === plan.target.eligibilityHash &&
    pending.targetEligible === plan.target.eligible &&
    previous?.eligibilityHash === plan.source.eligibilityHash &&
    previous.eligible === plan.source.eligible &&
    previous.state === plan.source.lifecycleState &&
    previous.storeUpdatedAt === plan.source.storeUpdatedAt &&
    (scope.scopeKind === "project"
      ? pending.sourceProjectId === undefined &&
        pending.targetProjectId === undefined &&
        previous.projectId === undefined
      : (
        pending.sourceProjectId === plan.source.projectId &&
        previous.projectId === plan.source.projectId &&
        (plan.action === "move"
          ? pending.targetProjectId === plan.target.projectId
          : pending.targetProjectId === undefined)
      ));
}

function operationMatchesPlan(
  operation: AssistantScheduleScopeOperationReadModel | undefined,
  plan: MutationPlan<unknown>,
  operationIntentHash: string,
) {
  return operation?.operationId === plan.operationId &&
    operation.operationIntentHash === operationIntentHash &&
    operation.scopeKind === plan.source.scopeKind &&
    operation.scopeId === plan.source.scopeId &&
    operation.action === plan.action &&
    isSamePendingOperation(
      operation.preparedScope,
      plan,
      operationIntentHash,
    );
}

function assertCommittedReceipt(
  scope: AssistantScheduleScope,
  plan: MutationPlan<unknown>,
  target: ScopeDescriptor,
) {
  if (!isCommittedReceipt(scope, plan, target)) {
    throw reconciliationRequired();
  }
}

function isCommittedReceipt(
  scope: AssistantScheduleScope,
  plan: MutationPlan<unknown>,
  target: ScopeDescriptor,
) {
  return scope.scopeKind === target.scopeKind &&
    scope.scopeId === target.scopeId &&
    scope.state === committedState(plan.action) &&
    scope.pending === undefined &&
    scope.eligibilityHash === target.eligibilityHash &&
    scope.eligible === target.eligible &&
    scope.storeUpdatedAt === target.storeUpdatedAt &&
    (scope.scopeKind === "project" || scope.projectId === target.projectId);
}

function assertAbortedReceipt(
  scope: AssistantScheduleScope,
  plan: MutationPlan<unknown>,
) {
  if (!isAbortedReceipt(scope, plan)) throw reconciliationRequired();
}

function isAbortedReceipt(
  scope: AssistantScheduleScope,
  plan: MutationPlan<unknown>,
) {
  return scope.scopeKind === plan.source.scopeKind &&
    scope.scopeId === plan.source.scopeId &&
    scope.state === plan.source.lifecycleState &&
    scope.eligibilityHash === plan.source.eligibilityHash &&
    scope.eligible === plan.source.eligible &&
    scope.storeUpdatedAt === plan.source.storeUpdatedAt &&
    (scope.scopeKind === "project" ||
      scope.projectId === plan.source.projectId);
}

function committedState(action: ProjectAction | ThreadAction) {
  if (action === "archive") return "archived" as const;
  if (action === "delete" || action === "expiry-purge") {
    return "deleted" as const;
  }
  return "active" as const;
}

function invalidTarget(): never {
  throw new AssistantScheduleScopeFenceError(
    "invalid_target",
    "The Schedule lifecycle target is invalid.",
    409,
  );
}

function assertDigest(value: string) {
  if (!/^[a-f0-9]{64}$/u.test(value)) invalidTarget();
}

function reconciliationRequired() {
  return new AssistantScheduleScopeFenceError(
    "host_reconciliation_required",
    "The Schedule lifecycle fence requires private Host reconciliation.",
    503,
  );
}

function recoveryFenceLost() {
  return new AssistantScheduleScopeFenceError(
    "recovery_fence_lost",
    "The Schedule lifecycle recovery fence expired or changed.",
    503,
  );
}

async function withLifecycleGate<T>(operation: () => Promise<T>): Promise<T> {
  const previous = lifecycleGate;
  let release!: () => void;
  lifecycleGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

/** Structural assertion used by route integrations without coupling tests. */
const _agentHostClientContract: AssistantScheduleScopeFenceHost | undefined =
  undefined as AgentHostClient | undefined;
void _agentHostClientContract;
