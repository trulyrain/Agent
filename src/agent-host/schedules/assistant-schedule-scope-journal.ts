import { z } from "zod";

import {
  AgentHostDatabase,
} from "../database";
import {
  AgentHostConflictError,
  AgentHostIntegrityError,
} from "../errors";
import {
  assistantScheduleScopeAbortRpcParamsSchema,
  assistantScheduleScopeAggregateId,
  assistantScheduleScopeCommitRpcParamsSchema,
  assistantScheduleScopeEntityStatusParamsSchema,
  assistantScheduleScopeOperationReadModelSchema,
  assistantScheduleScopeOperationStatusParamsSchema,
  assistantScheduleScopePendingParamsSchema,
  assistantScheduleScopeSchema,
  assistantScheduleScopeStatusParamsSchema,
  parseAssistantScheduleScopePrepareParams,
  type AssistantScheduleScope,
  type AssistantScheduleScopeAbortRpcParams,
  type AssistantScheduleScopeCommitRpcParams,
  type AssistantScheduleScopeEntityStatusParams,
  type AssistantScheduleScopePrepareParams,
  type AssistantScheduleScopeStatusParams,
} from "./assistant-schedule-scope-protocol";

const TYPE = "assistant-schedule-scope";
const timestampSchema = z.string().datetime();
const operationEventPayloadSchema = z.object({
  scopeKind: z.enum(["project", "thread"]),
  scopeId: z.string().uuid(),
  action: z.string().min(1),
  operationId: z.string().uuid(),
}).strict();

type CommitParams = AssistantScheduleScopeCommitRpcParams & {
  timestamp: string;
};
type AbortParams = AssistantScheduleScopeAbortRpcParams & {
  timestamp: string;
};

export class AssistantScheduleScopeJournal {
  constructor(private readonly database: AgentHostDatabase) {}

  get(raw: AssistantScheduleScopeEntityStatusParams) {
    const input = assistantScheduleScopeEntityStatusParamsSchema.parse(raw);
    const scopeId = scopeIdOf(input);
    const aggregate = this.database.aggregateState(
      TYPE,
      assistantScheduleScopeAggregateId(input.scopeKind, scopeId),
    );
    if (!aggregate) return undefined;
    const parsed = assistantScheduleScopeSchema.safeParse(aggregate.payload);
    if (
      !parsed.success ||
      parsed.data.scopeKind !== input.scopeKind ||
      parsed.data.scopeId !== scopeId ||
      parsed.data.version !== aggregate.version ||
      parsed.data.state !== aggregate.state
    ) {
      throw new AgentHostIntegrityError(
        "The assistant Schedule scope aggregate is invalid.",
      );
    }
    return parsed.data;
  }

  status(raw: AssistantScheduleScopeStatusParams) {
    const input = assistantScheduleScopeStatusParamsSchema.parse(raw);
    if ("operationId" in input) {
      const operation = this.operationStatus(input.operationId);
      return operation ? { operation } : {};
    }
    const scope = this.get(input);
    return scope ? { scope } : {};
  }

  operationStatus(operationId: string) {
    const input = assistantScheduleScopeOperationStatusParamsSchema.parse({
      operationId,
    });
    const records = this.database.assistantScheduleScopeOperationRecords(
      input.operationId,
    );
    if (records.length === 0) return undefined;
    if (records.length > 2) {
      throw new AgentHostIntegrityError(
        "An assistant Schedule lifecycle operation has too many resolutions.",
      );
    }
    const preparedRecord = records[0];
    if (preparedRecord.eventType !== "assistant.schedule.scope.prepared") {
      throw new AgentHostIntegrityError(
        "An assistant Schedule lifecycle operation is missing its prepare record.",
      );
    }
    const preparedEvent = operationEventPayloadSchema.parse(
      preparedRecord.eventPayload,
    );
    const preparedScope = assistantScheduleScopeSchema.parse(
      preparedRecord.resultPayload,
    );
    if (
      preparedEvent.operationId !== input.operationId ||
      preparedScope.state !== "preparing" ||
      preparedScope.pending?.operationId !== input.operationId ||
      preparedScope.pending.operationIntentHash === undefined ||
      preparedScope.scopeKind !== preparedEvent.scopeKind ||
      preparedScope.scopeId !== preparedEvent.scopeId ||
      preparedScope.pending.action !== preparedEvent.action ||
      preparedRecord.aggregateId !== assistantScheduleScopeAggregateId(
        preparedScope.scopeKind,
        preparedScope.scopeId,
      ) ||
      preparedRecord.aggregateVersion !== preparedScope.version
    ) {
      throw new AgentHostIntegrityError(
        "An assistant Schedule lifecycle prepare record is inconsistent.",
      );
    }
    const resolutionRecord = records[1];
    if (!resolutionRecord) {
      return assistantScheduleScopeOperationReadModelSchema.parse({
        schemaVersion: 1,
        operationId: input.operationId,
        operationIntentHash: preparedScope.pending.operationIntentHash,
        scopeKind: preparedScope.scopeKind,
        scopeId: preparedScope.scopeId,
        action: preparedScope.pending.action,
        resolution: "preparing",
        preparedScope,
      });
    }
    const resolution = resolutionRecord.eventType ===
        "assistant.schedule.scope.committed"
      ? "committed" as const
      : resolutionRecord.eventType === "assistant.schedule.scope.aborted"
        ? "aborted" as const
        : undefined;
    const resolutionEvent = operationEventPayloadSchema.parse(
      resolutionRecord.eventPayload,
    );
    const resultingScope = assistantScheduleScopeSchema.parse(
      resolutionRecord.resultPayload,
    );
    if (
      !resolution ||
      resolutionEvent.operationId !== input.operationId ||
      resolutionEvent.scopeKind !== preparedEvent.scopeKind ||
      resolutionEvent.scopeId !== preparedEvent.scopeId ||
      resolutionEvent.action !== preparedEvent.action ||
      resolutionRecord.aggregateId !== preparedRecord.aggregateId ||
      resolutionRecord.aggregateVersion !== preparedScope.version + 1 ||
      resultingScope.scopeKind !== preparedScope.scopeKind ||
      resultingScope.scopeId !== preparedScope.scopeId ||
      resultingScope.version !== resolutionRecord.aggregateVersion ||
      resultingScope.state === "preparing"
    ) {
      throw new AgentHostIntegrityError(
        "An assistant Schedule lifecycle resolution record is inconsistent.",
      );
    }
    return assistantScheduleScopeOperationReadModelSchema.parse({
      schemaVersion: 1,
      operationId: input.operationId,
      operationIntentHash: preparedScope.pending.operationIntentHash,
      scopeKind: preparedScope.scopeKind,
      scopeId: preparedScope.scopeId,
      action: preparedScope.pending.action,
      resolution,
      preparedScope,
      resultingScope,
    });
  }

  pending(raw: { limit?: number; afterScopeKey?: string } = {}) {
    const input = assistantScheduleScopePendingParamsSchema.parse(raw);
    const rows = this.database.listAssistantScheduleScopeAggregateStates({
      state: "preparing",
      limit: input.limit + 1,
      ...(input.afterScopeKey
        ? { afterScopeKey: input.afterScopeKey }
        : {}),
    });
    const hasMore = rows.length > input.limit;
    const page = rows.slice(0, input.limit);
    const scopes = page.map((aggregate) => {
      const parsed = assistantScheduleScopeSchema.safeParse(aggregate.payload);
      if (
        !parsed.success ||
        parsed.data.version !== aggregate.version ||
        parsed.data.state !== aggregate.state
      ) {
        throw new AgentHostIntegrityError(
          "A pending assistant Schedule scope aggregate is invalid.",
        );
      }
      return parsed.data;
    });
    const last = page.at(-1);
    return {
      scopes,
      ...(hasMore && last ? { nextCursor: last.aggregateId } : {}),
    };
  }

  prepare(raw: AssistantScheduleScopePrepareParams) {
    const input = parseAssistantScheduleScopePrepareParams(raw);
    const commandPayload = scopeCommandPayload("prepare", input);
    const replay = this.database.replayCompletedStateTransition(
      input.idempotencyKey,
      commandPayload,
    );
    if (replay) return mutationResult(replay);
    const scopeId = scopeIdOf(input);
    const current = this.get(statusParamsOf(input));
    if (current?.state === "preparing") {
      throw new AgentHostConflictError(
        "The assistant Schedule scope already has a pending lifecycle operation.",
      );
    }
    const previous = previousScope(input, current);
    assertPrepareState(input.action, previous.state);
    if (
      current &&
      (
        current.eligibilityHash !== input.sourceEligibilityHash ||
        current.eligible !== input.sourceEligible ||
        current.state !== input.sourceState ||
        (
          input.scopeKind === "thread" &&
          current.projectId !== input.sourceProjectId
        )
      )
    ) {
      throw new AgentHostConflictError(
        "The assistant Schedule scope source commitment changed.",
      );
    }
    const expectedVersion = current?.version ?? 0;
    const scope = assistantScheduleScopeSchema.parse({
      schemaVersion: 1,
      scopeKind: input.scopeKind,
      scopeId,
      version: expectedVersion + 1,
      state: "preparing",
      ...(input.scopeKind === "thread"
        ? { projectId: input.sourceProjectId }
        : {}),
      eligibilityHash: input.sourceEligibilityHash,
      eligible: input.sourceEligible,
      storeUpdatedAt: input.expectedStoreUpdatedAt,
      pending: {
        operationId: input.operationId,
        operationIntentHash: input.operationIntentHash,
        action: input.action,
        expectedStoreUpdatedAt: input.expectedStoreUpdatedAt,
        ...(input.scopeKind === "thread"
          ? { sourceProjectId: input.sourceProjectId }
          : {}),
        ...(input.scopeKind === "thread" && input.targetProjectId
          ? { targetProjectId: input.targetProjectId }
          : {}),
        targetEligibilityHash: input.targetEligibilityHash,
        targetEligible: input.targetEligible,
        preparedAt: input.timestamp,
        previous,
      },
      createdAt: current?.createdAt ?? input.timestamp,
      updatedAt: input.timestamp,
    });
    const result = this.database.prepareAssistantScheduleScopeState({
      aggregateType: TYPE,
      aggregateId: assistantScheduleScopeAggregateId(
        input.scopeKind,
        scopeId,
      ),
      expectedVersion,
      nextState: "preparing",
      statePayload: scope,
      eventType: "assistant.schedule.scope.prepared",
      eventPayload: {
        scopeKind: input.scopeKind,
        scopeId,
        action: input.action,
        operationId: input.operationId,
      },
      idempotencyKey: input.idempotencyKey,
      commandPayload,
      resultPayload: scope,
    }, {
      scopeKind: input.scopeKind,
      scopeId,
      operationId: input.operationId,
      nowMs: Date.parse(input.timestamp),
      ...(input.scopeKind === "thread"
        ? { sourceProjectId: input.sourceProjectId }
        : {}),
      ...(input.scopeKind === "thread" && input.targetProjectId
        ? { targetProjectId: input.targetProjectId }
        : {}),
      allowDependencies: input.action === "restore",
    });
    return mutationResult(result);
  }

  commit(raw: CommitParams) {
    const { timestamp, ...candidate } = raw;
    const input = assistantScheduleScopeCommitRpcParamsSchema.parse(candidate);
    const now = timestampSchema.parse(timestamp);
    const commandPayload = scopeCommandPayload("commit", input);
    const replay = this.database.replayCompletedStateTransition(
      input.idempotencyKey,
      commandPayload,
    );
    if (replay) return mutationResult(replay);
    const current = this.requirePending(input);
    const pending = current.pending!;
    if (
      pending.targetEligibilityHash !== input.committedEligibilityHash ||
      pending.targetEligible !== input.committedEligible
    ) {
      throw new AgentHostConflictError(
        "The assistant Schedule scope target commitment changed.",
      );
    }
    const nextState = committedState(pending.action);
    if (
      (nextState === "archived" || nextState === "deleted") &&
      input.committedEligible
    ) {
      throw new AgentHostConflictError(
        "An archived or deleted Schedule scope cannot remain eligible.",
      );
    }
    if (nextState !== "deleted" && !input.committedStoreUpdatedAt) {
      throw new AgentHostConflictError(
        "A retained Schedule scope requires its committed Store revision.",
      );
    }
    const projectId = input.scopeKind === "thread"
      ? input.committedProjectId
      : undefined;
    const expectedThreadProjectId = input.scopeKind === "thread"
      ? pending.action === "move"
        ? pending.targetProjectId
        : pending.sourceProjectId
      : undefined;
    if (
      input.scopeKind === "thread" &&
      projectId !== expectedThreadProjectId
    ) {
      throw new AgentHostConflictError(
        "The committed Thread Project does not match the prepared relationship.",
      );
    }
    const scope = assistantScheduleScopeSchema.parse({
      schemaVersion: 1,
      scopeKind: current.scopeKind,
      scopeId: current.scopeId,
      version: current.version + 1,
      state: nextState,
      ...(projectId ? { projectId } : {}),
      eligibilityHash: input.committedEligibilityHash,
      eligible: input.committedEligible,
      ...(input.committedStoreUpdatedAt
        ? { storeUpdatedAt: input.committedStoreUpdatedAt }
        : {}),
      createdAt: current.createdAt,
      updatedAt: now,
    });
    const result = this.database.transitionAssistantScheduleScopeState({
      aggregateType: TYPE,
      aggregateId: assistantScheduleScopeAggregateId(
        current.scopeKind,
        current.scopeId,
      ),
      expectedVersion: input.expectedVersion,
      nextState,
      statePayload: scope,
      eventType: "assistant.schedule.scope.committed",
      eventPayload: {
        scopeKind: current.scopeKind,
        scopeId: current.scopeId,
        action: pending.action,
        operationId: pending.operationId,
      },
      idempotencyKey: input.idempotencyKey,
      commandPayload,
      resultPayload: scope,
    });
    return mutationResult(result);
  }

  abort(raw: AbortParams) {
    const { timestamp, ...candidate } = raw;
    const input = assistantScheduleScopeAbortRpcParamsSchema.parse(candidate);
    const now = timestampSchema.parse(timestamp);
    const commandPayload = scopeCommandPayload("abort", input);
    const replay = this.database.replayCompletedStateTransition(
      input.idempotencyKey,
      commandPayload,
    );
    if (replay) return mutationResult(replay);
    const current = this.requirePending(input);
    const pending = current.pending!;
    const previous = pending.previous;
    const scope = assistantScheduleScopeSchema.parse({
      schemaVersion: 1,
      scopeKind: current.scopeKind,
      scopeId: current.scopeId,
      version: current.version + 1,
      state: previous.state,
      ...(current.scopeKind === "thread" && previous.projectId
        ? { projectId: previous.projectId }
        : {}),
      eligibilityHash: previous.eligibilityHash,
      eligible: previous.eligible,
      ...(previous.storeUpdatedAt
        ? { storeUpdatedAt: previous.storeUpdatedAt }
        : {}),
      createdAt: current.createdAt,
      updatedAt: now,
    });
    const result = this.database.transitionAssistantScheduleScopeState({
      aggregateType: TYPE,
      aggregateId: assistantScheduleScopeAggregateId(
        current.scopeKind,
        current.scopeId,
      ),
      expectedVersion: input.expectedVersion,
      nextState: previous.state,
      statePayload: scope,
      eventType: "assistant.schedule.scope.aborted",
      eventPayload: {
        scopeKind: current.scopeKind,
        scopeId: current.scopeId,
        action: pending.action,
        operationId: pending.operationId,
      },
      idempotencyKey: input.idempotencyKey,
      commandPayload,
      resultPayload: scope,
    });
    return mutationResult(result);
  }

  private requirePending(input:
    | AssistantScheduleScopeCommitRpcParams
    | AssistantScheduleScopeAbortRpcParams
  ) {
    const current = this.get(statusParamsOf(input));
    if (
      !current ||
      current.state !== "preparing" ||
      current.version !== input.expectedVersion ||
      current.pending?.operationId !== input.operationId ||
      current.pending.operationIntentHash !== input.operationIntentHash
    ) {
      throw new AgentHostConflictError(
        "The assistant Schedule lifecycle fence changed.",
      );
    }
    return current;
  }
}

function scopeIdOf(input: AssistantScheduleScopeEntityStatusParams) {
  return input.scopeKind === "project" ? input.projectId : input.threadId;
}

function statusParamsOf(input: {
  scopeKind: "project" | "thread";
  projectId?: string;
  threadId?: string;
}): AssistantScheduleScopeEntityStatusParams {
  return input.scopeKind === "project"
    ? { scopeKind: "project", projectId: input.projectId! }
    : { scopeKind: "thread", threadId: input.threadId! };
}

function previousScope(
  input: ReturnType<typeof parseAssistantScheduleScopePrepareParams>,
  current: AssistantScheduleScope | undefined,
) {
  if (current) {
    if (current.state === "preparing") {
      throw new AgentHostConflictError(
        "The assistant Schedule lifecycle fence is already pending.",
      );
    }
    return {
      state: current.state,
      eligibilityHash: current.eligibilityHash,
      eligible: current.eligible,
      storeUpdatedAt: input.expectedStoreUpdatedAt,
      ...(current.projectId ? { projectId: current.projectId } : {}),
    };
  }
  return {
    state: input.sourceState,
    eligibilityHash: input.sourceEligibilityHash,
    eligible: input.sourceEligible,
    storeUpdatedAt: input.expectedStoreUpdatedAt,
    ...(input.scopeKind === "thread"
      ? { projectId: input.sourceProjectId }
      : {}),
  };
}

function assertPrepareState(
  action: string,
  state: "active" | "archived" | "deleted",
) {
  const valid = action === "restore"
    ? state === "archived"
    : action === "delete"
      ? state !== "deleted"
      : state === "active";
  if (!valid) {
    throw new AgentHostConflictError(
      "The assistant Schedule scope is not in the required lifecycle state.",
    );
  }
}

function committedState(action: string) {
  if (action === "archive") return "archived" as const;
  if (action === "delete" || action === "expiry-purge") {
    return "deleted" as const;
  }
  return "active" as const;
}

function scopeCommandPayload(
  phase: "prepare" | "commit" | "abort",
  input: {
    scopeKind: "project" | "thread";
    projectId?: string;
    threadId?: string;
    operationId: string;
    operationIntentHash: string;
    expectedVersion?: number;
  } & Record<string, unknown>,
) {
  return {
    phase,
    scopeKind: input.scopeKind,
    scopeId: input.scopeKind === "project"
      ? input.projectId
      : input.threadId,
    operationId: input.operationId,
    operationIntentHash: input.operationIntentHash,
    ...(input.expectedVersion === undefined
      ? {}
      : { expectedVersion: input.expectedVersion }),
    ...(phase === "prepare"
      ? {
          action: input.action,
          expectedStoreUpdatedAt: input.expectedStoreUpdatedAt,
          sourceEligibilityHash: input.sourceEligibilityHash,
          sourceEligible: input.sourceEligible,
          sourceState: input.sourceState,
          targetEligibilityHash: input.targetEligibilityHash,
          targetEligible: input.targetEligible,
          ...(input.scopeKind === "thread"
            ? {
                sourceProjectId: input.sourceProjectId,
                ...(input.targetProjectId
                  ? { targetProjectId: input.targetProjectId }
                  : {}),
              }
            : {}),
        }
      : {}),
    ...(phase === "commit"
      ? {
          committedEligibilityHash: input.committedEligibilityHash,
          committedEligible: input.committedEligible,
          ...(input.committedStoreUpdatedAt
            ? { committedStoreUpdatedAt: input.committedStoreUpdatedAt }
            : {}),
          ...(input.scopeKind === "thread"
            ? { committedProjectId: input.committedProjectId }
            : {}),
        }
      : {}),
  };
}

function mutationResult(result: {
  resultPayload?: unknown;
  replayed: boolean;
}) {
  return {
    scope: assistantScheduleScopeSchema.parse(result.resultPayload),
    replayed: result.replayed,
  };
}
