import { createHash } from "node:crypto";
import path from "node:path";

import {
  AgentHostDatabase,
  type RuntimeFinalResponse,
  type RuntimeReportedUsage,
  type RuntimeSessionRecord,
  type RuntimeSessionStartInput,
  type RuntimeSessionStartResult,
  type RuntimeTerminationReceipt,
  type RuntimeTerminalCommitRecord,
} from "../database";
import { sha256 } from "../canonical";
import {
  AgentHostConflictError,
  AgentHostError,
  AgentHostIntegrityError,
} from "../errors";
import {
  CodexJsonlParser,
  type CodexJsonlEvent,
  type CodexUsage,
} from "./codex-jsonl";
import {
  FramedAppendLog,
  readFramedLog,
  redactRuntimeText,
  type FramedLogPage,
} from "./framed-log";
import {
  DisabledRuntimeProcessSupervisor,
  safeRuntimeLaunchSpec,
  type RuntimeOutputSink,
  type RuntimeOutputSensitiveInput,
  type RuntimeProcessExit,
  type RuntimeProcessHandle,
  type RuntimeProcessSupervisor,
  RuntimePreSpawnError,
} from "./supervisor";
import { RuntimeTerminationReceiptAuthority } from "./termination-receipt";

const RUNTIME_JOB_LEASE_MS = 24 * 60 * 60 * 1_000;
const SUSPEND_SETTLE_TIMEOUT_MS = 1_000;
const TERMINAL_COMMIT_RETRY_MS = 100;
const PROCESS_TERMINATION_RETRY_MS = 250;
const MAX_TERMINAL_RECOVERY_COMMITS = 1_000;
const MAX_REDACTION_PROMPT_BYTES = 1024 * 1024;
const MAX_REDACTION_WORKSPACE_BYTES = 32 * 1024;
const MAX_REDACTION_VALUES = 64;
const MAX_REDACTION_VALUE_BYTES = 1024 * 1024;
const MAX_REDACTION_TOTAL_BYTES = 2 * 1024 * 1024;

export type RuntimeStartRequest = Omit<
  RuntimeSessionStartInput,
  | "schedulerLeaseName"
  | "ownerId"
  | "schedulerEpoch"
  | "idempotencyKey"
  | "nowMs"
>;

export interface RuntimeSessionRuntimeOptions {
  database: AgentHostDatabase;
  hostId: string;
  hostCreationTime?: string;
  schedulerLeaseName: string;
  runtimeDirectory?: string;
  supervisor?: RuntimeProcessSupervisor;
  now?: () => number;
  leaseEpoch: () => number | undefined;
}

export interface RuntimeCancelResult {
  session: RuntimeSessionRecord;
  cancellationRequested: boolean;
}

export interface RuntimeCancelRequest {
  sessionId: string;
  generation: number;
  expectedVersion: number;
  expectedAgentSessionId?: string;
  expectedPermissionPolicyHash: string;
  expectedWorkspaceBindingId: string;
  idempotencyKey: string;
}

export interface RuntimeExpectedWorkspaceProof {
  sessionId: string;
  generation: number;
  canonicalWorkspaceHash: string;
  canonicalWorkspaceByteCount: number;
}

interface ActiveRuntime {
  sessionId: string;
  generation: number;
  ownerId: string;
  schedulerEpoch: number;
  cancelRequested: boolean;
  cancelConfirmed: boolean;
  handle: RuntimeProcessHandle;
  stream: RuntimeStream;
  bootstrapFailure?: {
    code: string;
    detail: string;
  };
  bootstrapTerminationAttempt?: Promise<void>;
  bootstrapTerminationRetryTimer?: NodeJS.Timeout;
  fenceLost?: boolean;
  terminalExit?: RuntimeProcessExit;
  terminalCommit?: PendingRuntimeTerminalCommit;
  terminalCommitAttempt?: Promise<void>;
  terminalRetryTimer?: NodeJS.Timeout;
  terminalOutputPoisoned?: boolean;
}

interface PendingRuntimeLaunch {
  sessionId: string;
  generation: number;
  ownerId: string;
  schedulerEpoch: number;
  fenceLost: boolean;
  settled: Promise<void>;
  settle(): void;
}

interface UnsafeRuntimeLaunch {
  sessionId: string;
  generation: number;
  ownerId: string;
  schedulerEpoch: number;
}

interface PendingRuntimeTerminalCommit {
  expectedState: "starting" | "running" | "cancelling";
  expectedVersion: number;
  nextState: "completed" | "failed" | "cancelled";
  exitCode: number;
  failureCode?: string;
  failureDetail?: string;
  checkpoint: { sequence: number; hash?: string };
  terminalFrame?: { sequence: number; hash: string };
  finalResponse?: RuntimeFinalResponse;
  reportedUsage: RuntimeReportedUsage;
}

export interface RuntimeLeaseQuiesceResult {
  complete: boolean;
  remaining: number;
  receipts: RuntimeTerminationReceipt[];
}

export class RuntimeSessionRuntime {
  private readonly database: AgentHostDatabase;
  private readonly hostId: string;
  private readonly hostCreationTime: string;
  private readonly leaseName: string;
  private readonly runtimeDirectory: string;
  private readonly supervisor: RuntimeProcessSupervisor;
  private readonly now: () => number;
  private readonly leaseEpoch: () => number | undefined;
  private readonly active = new Map<string, ActiveRuntime>();
  private readonly terminationReceipts = new Map<
    string,
    RuntimeTerminationReceipt
  >();
  private readonly terminationReceiptAuthority =
    new RuntimeTerminationReceiptAuthority();
  private readonly pendingLaunches = new Map<
    string,
    PendingRuntimeLaunch
  >();
  private readonly unsafeLaunches = new Map<
    string,
    UnsafeRuntimeLaunch
  >();
  private readonly completions = new Set<Promise<void>>();
  private readonly locks = new Map<string, Promise<void>>();
  private drainGeneration = 0;
  private draining = false;
  private stopped = false;

  constructor(options: RuntimeSessionRuntimeOptions) {
    this.database = options.database;
    this.database.bindRuntimeTerminationReceiptAuthority(
      this.terminationReceiptAuthority,
    );
    this.hostId = options.hostId;
    this.hostCreationTime =
      options.hostCreationTime ?? new Date(0).toISOString();
    this.leaseName = options.schedulerLeaseName;
    this.runtimeDirectory = path.resolve(
      options.runtimeDirectory ??
        path.join(path.dirname(options.database.filePath), "runtime"),
    );
    this.supervisor =
      options.supervisor ?? new DisabledRuntimeProcessSupervisor();
    this.now = options.now ?? Date.now;
    this.leaseEpoch = options.leaseEpoch;
  }

  available(): boolean {
    return !this.stopped && !this.draining && this.supervisor.available();
  }

  ownershipRecoveryPending(): boolean {
    return (
      this.draining ||
      [...this.pendingLaunches.values()].some(
        (launch) => launch.fenceLost,
      ) ||
      [...this.active.values()].some(
        (active) =>
          active.fenceLost ||
          active.terminalOutputPoisoned ||
          active.bootstrapFailure !== undefined ||
          active.terminalExit !== undefined,
      ) ||
      this.unsafeLaunches.size > 0 ||
      this.terminationReceipts.size > 0
    );
  }

  async start(
    request: RuntimeStartRequest,
    idempotencyKey: string,
    expectedWorkspaceProof?: RuntimeExpectedWorkspaceProof,
  ): Promise<RuntimeSessionStartResult> {
    if (!this.available()) {
      throw new AgentHostError(
        "runtime_unavailable",
        "The Agent Host runtime supervisor is not available.",
        503,
      );
    }
    return this.withSessionLock(request.sessionId, async () => {
      if (!this.available()) {
        throw new AgentHostError(
          "runtime_unavailable",
          "The Agent Host runtime supervisor is draining.",
          503,
        );
      }
      const existing = this.database.getRuntimeSession(
        request.sessionId,
      );
      if (
        !existing &&
        this.supervisor.runtimeStaging &&
        !expectedWorkspaceProof
      ) {
        throw new AgentHostError(
          "runtime_stage_integrity_error",
          "The Runtime stage workspace proof is unavailable.",
          503,
        );
      }
      const epoch = this.requiredLeaseEpoch();
      const created = this.database.createRuntimeSession({
        ...request,
        schedulerLeaseName: this.leaseName,
        ownerId: this.hostId,
        schedulerEpoch: epoch,
        idempotencyKey,
        nowMs: this.now(),
      });
      if (created.replayed) {
        const replayedSession =
          this.database.getRuntimeSession(request.sessionId) ??
          created.session;
        if (replayedSession.state !== "queued") {
          return {
            ...created,
            session: replayedSession,
          };
        }
        if (
          replayedSession.ownerId !== this.hostId ||
          replayedSession.schedulerEpoch !== epoch ||
          replayedSession.generation !== created.session.generation
        ) {
          throw new AgentHostConflictError(
            "The queued runtime replay no longer belongs to the current scheduler fence.",
          );
        }
      }

      const claimed = this.database.claimJob({
        jobId: created.jobId,
        schedulerLeaseName: this.leaseName,
        ownerId: this.hostId,
        epoch,
        jobLeaseMs: RUNTIME_JOB_LEASE_MS,
        nowMs: this.now(),
      });
      if (!claimed) {
        const existingClaim = this.database.getJob(created.jobId);
        if (
          !existingClaim ||
          existingClaim.jobType !== "runtime.session.start" ||
          existingClaim.state !== "running" ||
          existingClaim.recoveryPolicy !== "interrupt" ||
          existingClaim.leaseOwnerId !== this.hostId ||
          existingClaim.leaseEpoch !== epoch
        ) {
          throw new AgentHostConflictError(
            "The runtime start job could not be claimed.",
          );
        }
        if (
          !this.database.renewRuntimeJobClaim({
            jobId: created.jobId,
            schedulerLeaseName: this.leaseName,
            ownerId: this.hostId,
            epoch,
            jobLeaseMs: RUNTIME_JOB_LEASE_MS,
            nowMs: this.now(),
          })
        ) {
          throw new AgentHostConflictError(
            "The runtime start job claim could not be renewed.",
          );
        }
      }

      const starting = this.database.transitionRuntimeSession({
        sessionId: request.sessionId,
        expectedState: "queued",
        nextState: "starting",
        schedulerLeaseName: this.leaseName,
        ownerId: this.hostId,
        schedulerEpoch: epoch,
        generation: created.session.generation,
        idempotencyKey: transitionKey(
          request.sessionId,
          created.session.generation,
          "starting",
        ),
        nowMs: this.now(),
      }).session;

      const pending = this.trackPendingLaunch(starting);
      try {
        let workspaceExpectation: Pick<
          RuntimeRedactionExpectation,
          "canonicalWorkspaceHash" | "canonicalWorkspaceByteCount"
        > = {};
        try {
          workspaceExpectation = expectedWorkspaceProof
            ? validatedExpectedWorkspaceProof(
                expectedWorkspaceProof,
                starting,
              )
            : {};
        } catch (error) {
          this.recordEmptyTreeReceipt(starting, pending);
          if (pending.fenceLost) throw lostLaunchFenceError(error);
          await this.failBootstrapWithoutLog(starting, error);
          this.terminationReceipts.delete(starting.sessionId);
          throw new AgentHostError(
            "runtime_start_failed",
            "The runtime workspace proof could not be validated.",
            503,
            { cause: error },
          );
        }
        let stream: RuntimeStream;
        try {
          const log = await FramedAppendLog.open({
            filePath: this.logPath(starting.sessionId),
            sessionId: starting.sessionId,
            generation: starting.generation,
          });
          stream = new RuntimeStream(log, {
            sessionId: starting.sessionId,
            generation: starting.generation,
            promptHash: starting.promptHash,
            promptByteCount: starting.promptByteCount,
            ...workspaceExpectation,
          });
        } catch (error) {
          this.recordEmptyTreeReceipt(starting, pending);
          if (pending.fenceLost) throw lostLaunchFenceError(error);
          await this.failBootstrapWithoutLog(starting, error);
          this.terminationReceipts.delete(starting.sessionId);
          throw new AgentHostError(
            "runtime_output_failed",
            "The runtime output journal could not be opened before process creation.",
            503,
            { cause: error },
          );
        }

        let handle: RuntimeProcessHandle;
        if (pending.fenceLost || this.draining) {
          this.recordEmptyTreeReceipt(starting, pending);
          if (pending.fenceLost) {
            stream.dispose();
            throw lostLaunchFenceError();
          }
          const error = new RuntimePreSpawnError(
            "runtime_unavailable",
            "The Agent Host runtime supervisor began draining before process creation.",
            503,
          );
          await this.failBootstrap(starting, stream, error);
          this.terminationReceipts.delete(starting.sessionId);
          throw error;
        }
        try {
          handle = await this.supervisor.start(
            safeRuntimeLaunchSpec(starting, request.toolGrant ?? []),
            stream.sink,
            {
              hostId: this.hostId,
              hostCreationTime: this.hostCreationTime,
              schedulerLeaseName: this.leaseName,
              schedulerEpoch: epoch,
              nowMs: this.now(),
            },
          );
        } catch (error) {
          if (!(error instanceof RuntimePreSpawnError)) {
            this.retainUnsafeLaunch(starting, stream);
            throw new AgentHostError(
              "runtime_process_ownership_unknown",
              "The runtime supervisor crossed an unverifiable process ownership boundary.",
              503,
              { cause: error },
            );
          }
          // The RuntimeProcessSupervisor rejection contract guarantees that
          // process creation was never crossed. Retain that proof until the
          // current fence terminalizes the bootstrap failure or a later
          // fence consumes it during recovery.
          this.recordEmptyTreeReceipt(starting, pending);
          if (pending.fenceLost) {
            stream.dispose();
            throw lostLaunchFenceError(error);
          }
          await this.failBootstrap(starting, stream, error);
          this.terminationReceipts.delete(starting.sessionId);
          if (
            error instanceof AgentHostError &&
            error.code === "runtime_unavailable"
          ) {
            throw error;
          }
          throw new AgentHostError(
            "runtime_start_failed",
            "The Agent Host runtime process could not be started.",
            503,
            { cause: error },
          );
        }

        const active = this.trackActiveRuntime(
          starting,
          handle,
          stream,
        );
        active.fenceLost = pending.fenceLost;
        if (active.fenceLost || this.draining) {
          if (!active.fenceLost) {
            active.bootstrapFailure = {
              code: "runtime_start_drained",
              detail:
                "The Agent Host began draining while the runtime process was starting.",
            };
          }
          this.ensureBootstrapTermination(active);
          throw active.fenceLost
            ? lostLaunchFenceError()
            : new AgentHostError(
                active.bootstrapFailure!.code,
                active.bootstrapFailure!.detail,
                503,
              );
        }
        if (handle.startupFailure) {
          const failure = sanitizedRuntimeExit(handle.startupFailure);
          active.bootstrapFailure = {
            code: safeFailureCode(failure.failureCode),
            detail: safeFailureDetail(
              failure.sanitizedFailureDetail ??
                "The runtime process failed during startup.",
            ),
          };
          this.ensureBootstrapTermination(active);
          throw new AgentHostError(
            active.bootstrapFailure.code,
            active.bootstrapFailure.detail,
            503,
          );
        }
        try {
          if (!stream.redactionConfigured) {
            throw outputRedactionError();
          }
          if (
            !Number.isSafeInteger(handle.processId) ||
            handle.processId < 1
          ) {
            throw new AgentHostError(
              "runtime_process_invalid",
              "The runtime supervisor returned an invalid process identity.",
              500,
            );
          }
          await stream.status("running");
          if (active.fenceLost) throw lostLaunchFenceError();
          const checkpoint = await stream.checkpoint();
          if (active.fenceLost) throw lostLaunchFenceError();
          const running = this.database.transitionRuntimeSession({
            sessionId: starting.sessionId,
            expectedState: "starting",
            nextState: "running",
            schedulerLeaseName: this.leaseName,
            ownerId: this.hostId,
            schedulerEpoch: epoch,
            generation: starting.generation,
            idempotencyKey: transitionKey(
              starting.sessionId,
              starting.generation,
              "running",
            ),
            processId: handle.processId,
            lastOutputSequence: checkpoint.sequence,
            outputCheckpoint: checkpoint,
            nowMs: this.now(),
          }).session;
          return { ...created, session: running };
        } catch (error) {
          active.bootstrapFailure = {
            code: "runtime_start_failed",
            detail: safeFailureDetail(error),
          };
          this.ensureBootstrapTermination(active);
          throw new AgentHostError(
            "runtime_start_failed",
            "The Agent Host runtime process could not be started.",
            503,
            { cause: error },
          );
        }
      } finally {
        this.releasePendingLaunch(pending);
      }
    });
  }

  get(sessionId: string): RuntimeSessionRecord {
    const session = this.database.getRuntimeSession(sessionId);
    if (!session) {
      throw new AgentHostError(
        "runtime_session_not_found",
        "The runtime session does not exist.",
        404,
      );
    }
    return session;
  }

  async output(input: {
    sessionId: string;
    generation: number;
    afterSequence: number;
    limit: number;
  }): Promise<FramedLogPage> {
    const session = this.get(input.sessionId);
    if (input.generation !== session.generation) {
      return generationMismatchPage(session, input.generation);
    }
    return readFramedLog(this.logPath(input.sessionId), {
      ...input,
      expectedCheckpoint: session.outputCheckpoint,
    });
  }

  async cancel(
    request: RuntimeCancelRequest,
  ): Promise<RuntimeCancelResult> {
    const { sessionId, generation } = request;
    return this.withSessionLock(sessionId, async () => {
      const session = this.get(sessionId);
      if (session.generation !== generation) {
        throw new AgentHostConflictError(
          "The runtime session generation changed before cancellation.",
        );
      }
      if (isTerminal(session)) {
        return { session, cancellationRequested: false };
      }
      const replayInput = {
        sessionId,
        generation,
        expectedVersion: request.expectedVersion,
        ...(request.expectedAgentSessionId
          ? {
              expectedAgentSessionId:
                request.expectedAgentSessionId,
            }
          : {}),
        expectedPermissionPolicyHash:
          request.expectedPermissionPolicyHash,
        expectedWorkspaceBindingId:
          request.expectedWorkspaceBindingId,
        schedulerLeaseName: this.leaseName,
        ownerId: this.hostId,
        schedulerEpoch:
          this.leaseEpoch() ?? session.schedulerEpoch,
        idempotencyKey: request.idempotencyKey,
        lastOutputSequence: session.lastOutputSequence,
        outputCheckpoint: session.outputCheckpoint,
        nowMs: this.now(),
      };
      const replay =
        this.database.replayRuntimeCancellation(replayInput);
      if (replay) {
        const active = this.active.get(sessionId);
        if (
          replay.session.state === "cancelling" &&
          active &&
          !active.terminalExit &&
          !active.cancelConfirmed
        ) {
          if (
            active.generation !== generation ||
            active.ownerId !== this.hostId ||
            this.requiredLeaseEpoch() !== active.schedulerEpoch
          ) {
            throw new AgentHostConflictError(
              "The runtime process is not owned by the current scheduler fence.",
            );
          }
          active.cancelRequested = true;
          await active.stream.status("cancelling").catch(
            () => undefined,
          );
          try {
            await active.handle.cancel();
            active.cancelConfirmed = true;
          } catch (error) {
            throw new AgentHostError(
              "runtime_cancel_failed",
              "The runtime supervisor could not confirm cancellation.",
              503,
              { cause: error },
            );
          }
        }
        return {
          session: replay.session,
          cancellationRequested:
            replay.intentAccepted ||
            replay.session.state === "cancelling",
        };
      }
      const active = this.active.get(sessionId);
      if (
        active &&
        (active.generation !== generation ||
          active.ownerId !== this.hostId)
      ) {
        throw new AgentHostConflictError(
          "The runtime process is not owned by this Agent Host.",
        );
      }
      if (active?.terminalExit) {
        throw new AgentHostConflictError(
          "The runtime process has exited and its terminal commit is pending.",
        );
      }
      const epoch = this.requiredLeaseEpoch();
      if (active && epoch !== active.schedulerEpoch) {
        throw new AgentHostConflictError(
          "The runtime scheduler fence is stale.",
        );
      }
      const intent = this.database.requestRuntimeCancellation({
        ...replayInput,
        schedulerEpoch: epoch,
      });
      if (!active) {
        return {
          session: intent.session,
          cancellationRequested:
            intent.session.state === "cancelling",
        };
      }
      active.cancelRequested = true;
      await active.stream.status("cancelling").catch(() => undefined);
      try {
        await active.handle.cancel();
        active.cancelConfirmed = true;
      } catch (error) {
        throw new AgentHostError(
          "runtime_cancel_failed",
          "The runtime supervisor could not confirm cancellation.",
          503,
          { cause: error },
        );
      }
      return {
        session: intent.session,
        cancellationRequested: true,
      };
    });
  }

  async reconcile(
    epoch: number,
    receipts: readonly RuntimeTerminationReceipt[] = [],
    resumeAfterRecovery = true,
  ): Promise<RuntimeSessionRecord[]> {
    const controllerRecoveryBarrier =
      this.supervisor.recoverStaleControllers
        ? await this.supervisor.recoverStaleControllers({
        hostId: this.hostId,
        hostCreationTime: this.hostCreationTime,
        schedulerLeaseName: this.leaseName,
        schedulerEpoch: epoch,
        nowMs: this.now(),
          })
        : undefined;
    const receiptSessions = new Set<string>();
    for (const receipt of receipts) {
      if (
        !this.terminationReceiptAuthority.verify(receipt) ||
        receiptSessions.has(receipt.sessionId)
      ) {
        throw new AgentHostConflictError(
          "Runtime termination receipts are not unique issued capabilities.",
        );
      }
      receiptSessions.add(receipt.sessionId);
    }
    const brokerReplacementReceipts: RuntimeTerminationReceipt[] = [];
    if (controllerRecoveryBarrier) {
      const candidates =
        this.database.stalePreSpawnRuntimeSessionsAfterBrokerReplacement({
          schedulerLeaseName: this.leaseName,
          ownerId: this.hostId,
          schedulerEpoch: epoch,
          brokerStartedAtMs:
            controllerRecoveryBarrier.brokerStartedAtMs,
          observedAtMs:
            controllerRecoveryBarrier.observedAtMs,
        });
      for (const candidate of candidates) {
        if (receiptSessions.has(candidate.sessionId)) continue;
        const receipt = this.terminationReceiptAuthority.issue(
          {
            sessionId: candidate.sessionId,
            generation: candidate.generation,
            schedulerLeaseName: this.leaseName,
            ownerId: candidate.ownerId,
            schedulerEpoch: candidate.schedulerEpoch,
          },
          controllerRecoveryBarrier,
        );
        brokerReplacementReceipts.push(receipt);
        receiptSessions.add(receipt.sessionId);
      }
    }
    const recoveryReceipts = [
      ...receipts,
      ...brokerReplacementReceipts,
    ];
    const resumeGeneration = this.drainGeneration;
    let recovered = 0;
    const terminalizedReceipts =
      new Set<RuntimeTerminationReceipt>();
    while (true) {
      const pending =
        this.database.listPendingRuntimeTerminalCommits(
          this.leaseName,
          100,
        );
      if (!pending.length) break;
      for (const commit of pending) {
        if (recovered >= MAX_TERMINAL_RECOVERY_COMMITS) {
          throw new AgentHostIntegrityError(
            "The runtime terminal recovery limit was exceeded.",
          );
        }
        await this.verifySealedTerminalLog(commit);
        if (
          commit.schedulerEpoch === epoch &&
          commit.ownerId === this.hostId &&
          commit.schedulerLeaseName === this.leaseName
        ) {
          this.commitSealedTerminalSameFence(commit);
        } else {
          this.database.recoverSealedRuntimeTerminalCommit({
            sessionId: commit.sessionId,
            generation: commit.generation,
            payloadHash: commit.payloadHash,
            schedulerLeaseName: this.leaseName,
            ownerId: this.hostId,
            schedulerEpoch: epoch,
            nowMs: this.now(),
          });
        }
        this.terminationReceipts.delete(commit.sessionId);
        for (const receipt of recoveryReceipts) {
          if (
            receipt.sessionId === commit.sessionId &&
            receipt.generation === commit.generation &&
            receipt.schedulerLeaseName ===
              commit.schedulerLeaseName &&
            receipt.ownerId === commit.ownerId &&
            receipt.schedulerEpoch === commit.schedulerEpoch
          ) {
            terminalizedReceipts.add(receipt);
          }
        }
        recovered += 1;
      }
    }
    const currentReceipts = [...this.terminationReceipts.values()]
      .filter(
        (receipt) =>
          receipt.schedulerLeaseName === this.leaseName &&
          receipt.ownerId === this.hostId &&
          receipt.schedulerEpoch === epoch &&
          !this.pendingLaunches.has(receipt.sessionId),
      );
    const currentRecovery =
      this.database.reconcileOwnedTerminatedRuntimeSessions({
        schedulerLeaseName: this.leaseName,
        ownerId: this.hostId,
        schedulerEpoch: epoch,
        receipts: currentReceipts,
        nowMs: this.now(),
      });
    for (const sessionId of currentRecovery.consumedSessionIds) {
      this.terminationReceipts.delete(sessionId);
    }
    const staleReceipts = recoveryReceipts.filter(
      (receipt) => !terminalizedReceipts.has(receipt),
    );
    const recovery = this.database.reconcileStaleRuntimeSessions({
      schedulerLeaseName: this.leaseName,
      ownerId: this.hostId,
      schedulerEpoch: epoch,
      receipts: staleReceipts,
      nowMs: this.now(),
    });
    for (const sessionId of recovery.consumedSessionIds) {
      this.terminationReceipts.delete(sessionId);
    }
    if (
      !this.stopped &&
      resumeAfterRecovery &&
      this.drainGeneration === resumeGeneration &&
      this.unsafeLaunches.size === 0
    ) {
      this.draining = false;
    }
    return [
      ...currentRecovery.interrupted,
      ...recovery.interrupted,
    ];
  }

  private commitSealedTerminalSameFence(
    commit: RuntimeTerminalCommitRecord,
  ): void {
    this.database.transitionRuntimeSession({
      sessionId: commit.sessionId,
      expectedState: commit.expectedState,
      nextState: commit.nextState,
      schedulerLeaseName: commit.schedulerLeaseName,
      ownerId: commit.ownerId,
      schedulerEpoch: commit.schedulerEpoch,
      generation: commit.generation,
      expectedVersion: commit.expectedVersion,
      idempotencyKey: transitionKey(
        commit.sessionId,
        commit.generation,
        commit.nextState,
      ),
      exitCode: commit.exitCode,
      ...(commit.failureCode
        ? { failureCode: commit.failureCode }
        : {}),
      ...(commit.sanitizedFailureDetail
        ? {
            sanitizedFailureDetail:
              commit.sanitizedFailureDetail,
          }
        : {}),
      lastOutputSequence: commit.lastOutputSequence,
      outputCheckpoint: commit.outputCheckpoint,
      ...(commit.terminalFrameSequence !== undefined
        ? {
            terminalFrameSequence:
              commit.terminalFrameSequence,
          }
        : {}),
      ...(commit.terminalFrameHash !== undefined
        ? { terminalFrameHash: commit.terminalFrameHash }
        : {}),
      ...(commit.sanitizedFinalResponse
        ? {
            sanitizedFinalResponse:
              commit.sanitizedFinalResponse,
          }
        : {}),
      sanitizedReportedUsage: commit.sanitizedReportedUsage,
      terminalJobState: commit.nextState,
      terminalCommitHash: commit.payloadHash,
      nowMs: this.now(),
    });
  }

  async quiesceLostLease(
    schedulerEpoch: number,
  ): Promise<RuntimeLeaseQuiesceResult> {
    this.beginDrain();
    const pending = [...this.pendingLaunches.values()].filter(
      (launch) =>
        launch.ownerId === this.hostId &&
        launch.schedulerEpoch === schedulerEpoch,
    );
    for (const launch of pending) {
      launch.fenceLost = true;
    }
    const initiallyOwned = [...this.active.values()].filter(
      (active) =>
        active.ownerId === this.hostId &&
        active.schedulerEpoch === schedulerEpoch,
    );
    for (const active of initiallyOwned) {
      active.fenceLost = true;
      if (active.terminalRetryTimer) {
        clearTimeout(active.terminalRetryTimer);
        active.terminalRetryTimer = undefined;
      }
    }
    await Promise.allSettled(
      initiallyOwned.map(async (active) => {
        if (active.terminalExit) return;
        await active.handle.cancel();
      }),
    );
    await settleWithin(
      pending.map((launch) => launch.settled),
      SUSPEND_SETTLE_TIMEOUT_MS,
    );
    const owned = [...this.active.values()].filter(
      (active) =>
        active.ownerId === this.hostId &&
        active.schedulerEpoch === schedulerEpoch,
    );
    for (const active of owned) {
      active.fenceLost = true;
      if (active.terminalRetryTimer) {
        clearTimeout(active.terminalRetryTimer);
        active.terminalRetryTimer = undefined;
      }
    }
    await Promise.allSettled(
      owned.map(async (active) => {
        if (active.terminalExit) return;
        await active.handle.cancel();
      }),
    );
    await settleWithin(
      [...this.completions],
      SUSPEND_SETTLE_TIMEOUT_MS,
    );
    for (const active of owned) {
      if (active.terminalExit && !active.terminalCommitAttempt) {
        this.recordTerminationReceipt(active);
      }
    }
    const remaining = [...this.active.values()].filter(
      (active) =>
        active.ownerId === this.hostId &&
        active.schedulerEpoch === schedulerEpoch,
    ).length +
      [...this.pendingLaunches.values()].filter(
        (launch) =>
          launch.ownerId === this.hostId &&
          launch.schedulerEpoch === schedulerEpoch,
      ).length +
      [...this.unsafeLaunches.values()].filter(
        (launch) =>
          launch.ownerId === this.hostId &&
          launch.schedulerEpoch === schedulerEpoch,
      ).length;
    const receipts = [...this.terminationReceipts.values()]
      .filter(
        (receipt) =>
          receipt.ownerId === this.hostId &&
          receipt.schedulerEpoch === schedulerEpoch,
      )
      .sort((left, right) =>
        left.sessionId.localeCompare(right.sessionId),
      );
    return {
      complete: remaining === 0,
      remaining,
      receipts,
    };
  }

  async shutdown(): Promise<void> {
    await this.suspend();
    const epoch = this.leaseEpoch();
    if (epoch !== undefined) {
      await this.reconcile(epoch);
    }
    if (
      this.active.size > 0 ||
      this.pendingLaunches.size > 0 ||
      this.unsafeLaunches.size > 0 ||
      this.terminationReceipts.size > 0
    ) {
      throw new AgentHostError(
        "runtime_shutdown_incomplete",
        "One or more runtime launches, processes, recovery proofs, or terminal commits remain owned.",
        503,
      );
    }
    this.stopped = true;
  }

  async suspend(): Promise<void> {
    this.beginDrain();
    await settleWithin(
      [...this.pendingLaunches.values()].map(
        (launch) => launch.settled,
      ),
      SUSPEND_SETTLE_TIMEOUT_MS,
    );
    const active = [...this.active.values()];
    const cancellation = await Promise.allSettled(
      active.map((runtime) => runtime.handle.cancel()),
    );
    if (cancellation.some((result) => result.status === "rejected")) {
      throw new AgentHostError(
        "runtime_suspend_failed",
        "One or more runtime processes did not confirm termination.",
        503,
      );
    }
    await settleWithin(
      [...this.completions],
      SUSPEND_SETTLE_TIMEOUT_MS,
    );
    const pendingCommits = [...this.active.values()]
      .map((runtime) => runtime.terminalCommitAttempt)
      .filter(
        (operation): operation is Promise<void> =>
          operation !== undefined,
      );
    await settleWithin(pendingCommits, SUSPEND_SETTLE_TIMEOUT_MS);
    if (
      this.active.size > 0 ||
      this.pendingLaunches.size > 0 ||
      this.unsafeLaunches.size > 0
    ) {
      throw new AgentHostError(
        "runtime_suspend_incomplete",
        "One or more runtime launches, processes, or terminal commits remain owned.",
        503,
      );
    }
  }

  private trackPendingLaunch(
    session: RuntimeSessionRecord,
  ): PendingRuntimeLaunch {
    if (
      this.pendingLaunches.has(session.sessionId) ||
      this.active.has(session.sessionId)
    ) {
      throw new AgentHostConflictError(
        "The runtime launch is already owned by this Agent Host.",
      );
    }
    let resolveSettled!: () => void;
    let settled = false;
    const launch: PendingRuntimeLaunch = {
      sessionId: session.sessionId,
      generation: session.generation,
      ownerId: session.ownerId,
      schedulerEpoch: session.schedulerEpoch,
      fenceLost: false,
      settled: new Promise<void>((resolve) => {
        resolveSettled = resolve;
      }),
      settle: () => {
        if (settled) return;
        settled = true;
        resolveSettled();
      },
    };
    this.pendingLaunches.set(session.sessionId, launch);
    return launch;
  }

  private retainUnsafeLaunch(
    session: RuntimeSessionRecord,
    stream: RuntimeStream,
  ): void {
    if (this.unsafeLaunches.has(session.sessionId)) {
      throw new AgentHostIntegrityError(
        "The Agent Host already retained an unverifiable runtime launch.",
      );
    }
    stream.dispose();
    this.unsafeLaunches.set(
      session.sessionId,
      Object.freeze({
        sessionId: session.sessionId,
        generation: session.generation,
        ownerId: session.ownerId,
        schedulerEpoch: session.schedulerEpoch,
      }),
    );
    this.beginDrain();
  }

  private beginDrain(): number {
    this.draining = true;
    this.drainGeneration += 1;
    return this.drainGeneration;
  }

  private releasePendingLaunch(
    launch: PendingRuntimeLaunch,
  ): void {
    if (this.pendingLaunches.get(launch.sessionId) === launch) {
      this.pendingLaunches.delete(launch.sessionId);
    }
    launch.settle();
  }

  private recordEmptyTreeReceipt(
    session: RuntimeSessionRecord,
    launch: PendingRuntimeLaunch,
  ): void {
    const receipt = this.terminationReceiptAuthority.issue(
      {
        sessionId: session.sessionId,
        generation: session.generation,
        schedulerLeaseName: this.leaseName,
        ownerId: session.ownerId,
        schedulerEpoch: session.schedulerEpoch,
      },
      launch,
    );
    const existing = this.terminationReceipts.get(
      session.sessionId,
    );
    if (
      existing &&
      (
        existing.generation !== receipt.generation ||
        existing.schedulerLeaseName !==
          receipt.schedulerLeaseName ||
        existing.ownerId !== receipt.ownerId ||
        existing.schedulerEpoch !== receipt.schedulerEpoch ||
        existing.treeControllerIdentity !==
          receipt.treeControllerIdentity
      )
    ) {
      throw new AgentHostIntegrityError(
        "Conflicting runtime process-tree proofs were retained.",
      );
    }
    this.terminationReceipts.set(session.sessionId, receipt);
  }

  private trackActiveRuntime(
    session: RuntimeSessionRecord,
    handle: RuntimeProcessHandle,
    stream: RuntimeStream,
  ): ActiveRuntime {
    if (this.active.has(session.sessionId)) {
      throw new AgentHostConflictError(
        "The runtime process is already owned by this Agent Host.",
      );
    }
    const active: ActiveRuntime = {
      sessionId: session.sessionId,
      generation: session.generation,
      ownerId: session.ownerId,
      schedulerEpoch: session.schedulerEpoch,
      cancelRequested: false,
      cancelConfirmed: false,
      handle,
      stream,
    };
    this.active.set(session.sessionId, active);
    let completion: Promise<void>;
    try {
      const processCompletion = handle.completion;
      if (
        !processCompletion ||
        typeof processCompletion.then !== "function"
      ) {
        throw new AgentHostIntegrityError(
          "The runtime supervisor returned an invalid completion boundary.",
        );
      }
      completion = Promise.resolve(processCompletion).then(
        (exit) => this.observeCompletion(active, exit),
        (error) =>
          this.observeCompletion(active, {
            exitCode: -1,
            failureCode: "runtime_process_error",
            sanitizedFailureDetail: safeFailureDetail(error),
          }),
      ).catch(() => undefined);
    } catch (error) {
      active.bootstrapFailure = {
        code: "runtime_start_failed",
        detail: safeFailureDetail(error),
      };
      this.ensureBootstrapTermination(active);
      throw new AgentHostError(
        "runtime_start_failed",
        "The runtime supervisor did not provide a safe completion boundary.",
        503,
        { cause: error },
      );
    }
    this.completions.add(completion);
    void completion.then(() => {
      this.completions.delete(completion);
    });
    return active;
  }

  private ensureBootstrapTermination(active: ActiveRuntime): void {
    if (
      this.active.get(active.sessionId) !== active ||
      active.terminalExit ||
      active.bootstrapTerminationAttempt
    ) {
      return;
    }
    const operation = Promise.resolve()
      .then(() => active.handle.cancel())
      .catch(() => {
        this.scheduleBootstrapTerminationRetry(active);
      })
      .finally(() => {
        if (active.bootstrapTerminationAttempt === operation) {
          active.bootstrapTerminationAttempt = undefined;
        }
      });
    active.bootstrapTerminationAttempt = operation;
  }

  private scheduleBootstrapTerminationRetry(active: ActiveRuntime): void {
    if (
      this.active.get(active.sessionId) !== active ||
      active.terminalExit ||
      active.bootstrapTerminationRetryTimer
    ) {
      return;
    }
    active.bootstrapTerminationRetryTimer = setTimeout(() => {
      active.bootstrapTerminationRetryTimer = undefined;
      this.ensureBootstrapTermination(active);
    }, PROCESS_TERMINATION_RETRY_MS);
    active.bootstrapTerminationRetryTimer.unref();
  }

  private async observeCompletion(
    active: ActiveRuntime,
    exit: RuntimeProcessExit,
  ): Promise<void> {
    active.terminalExit ??= sanitizedRuntimeExit(exit);
    if (active.fenceLost) {
      await active.stream.finish().catch(() => undefined);
      this.recordTerminationReceipt(active);
      return;
    }
    await this.attemptTerminalCommit(active);
  }

  private attemptTerminalCommit(
    active: ActiveRuntime,
  ): Promise<void> {
    if (active.fenceLost) return Promise.resolve();
    if (active.terminalCommitAttempt) {
      return active.terminalCommitAttempt;
    }
    const exit = active.terminalExit;
    if (!exit) return Promise.resolve();

    const operation = this.finish(active, exit)
      .catch((error) => {
        this.scheduleTerminalCommitRetry(active);
        throw error;
      })
      .finally(() => {
        if (active.terminalCommitAttempt === operation) {
          active.terminalCommitAttempt = undefined;
        }
        if (
          active.terminalOutputPoisoned &&
          !active.fenceLost
        ) {
          this.recordCurrentFenceTerminationReceipt(active);
        }
      });
    active.terminalCommitAttempt = operation;
    return operation;
  }

  private scheduleTerminalCommitRetry(active: ActiveRuntime): void {
    if (
      this.active.get(active.sessionId) !== active ||
      active.fenceLost ||
      active.terminalOutputPoisoned ||
      active.terminalRetryTimer
    ) {
      return;
    }
    active.terminalRetryTimer = setTimeout(() => {
      active.terminalRetryTimer = undefined;
      void this.attemptTerminalCommit(active).catch(() => undefined);
    }, TERMINAL_COMMIT_RETRY_MS);
    active.terminalRetryTimer.unref();
  }

  private async finish(
    active: ActiveRuntime,
    exit: RuntimeProcessExit,
  ): Promise<void> {
    let committed = false;
    try {
      await this.withSessionLock(active.sessionId, async () => {
        if (active.fenceLost) return;
        const current = this.database.getRuntimeSession(active.sessionId);
        if (
          !current ||
          current.generation !== active.generation ||
          current.ownerId !== active.ownerId ||
          current.schedulerEpoch !== active.schedulerEpoch
        ) {
          throw new AgentHostConflictError(
            "The runtime terminal commit fence is stale.",
          );
        }
        if (isTerminal(current)) {
          const pending = active.terminalCommit;
          if (
            pending &&
            current.state === pending.nextState &&
            current.exitCode === pending.exitCode
          ) {
            committed = true;
            return;
          }
          throw new AgentHostConflictError(
            "The runtime terminal state changed before commit.",
          );
        }
        const epoch = this.leaseEpoch();
        if (epoch !== active.schedulerEpoch) {
          throw new AgentHostConflictError(
            "The runtime terminal commit scheduler fence is stale.",
          );
        }

        const pending =
          active.terminalCommit ??
          (await this.prepareTerminalCommit(active, current, exit));
        if (active.fenceLost) return;
        active.terminalCommit = pending;
        if (current.state !== pending.expectedState) {
          throw new AgentHostConflictError(
            "The runtime state changed before terminal commit.",
          );
        }
        const sealed = this.database.sealRuntimeTerminalCommit({
          sessionId: active.sessionId,
          expectedState: pending.expectedState,
          nextState: pending.nextState,
          schedulerLeaseName: this.leaseName,
          ownerId: active.ownerId,
          schedulerEpoch: active.schedulerEpoch,
          generation: active.generation,
          expectedVersion: pending.expectedVersion,
          exitCode: pending.exitCode,
          ...(pending.failureCode
            ? { failureCode: pending.failureCode }
            : {}),
          ...(pending.failureDetail
            ? {
                sanitizedFailureDetail:
                  pending.failureDetail,
              }
            : {}),
          lastOutputSequence: pending.checkpoint.sequence,
          outputCheckpoint: pending.checkpoint,
          ...(pending.terminalFrame
            ? {
                terminalFrameSequence:
                  pending.terminalFrame.sequence,
                terminalFrameHash:
                  pending.terminalFrame.hash,
              }
            : {}),
          ...(pending.finalResponse
            ? { sanitizedFinalResponse: pending.finalResponse }
            : {}),
          sanitizedReportedUsage: pending.reportedUsage,
          nowMs: this.now(),
        });
        if (active.fenceLost) return;
        if (active.handle.finalizeTerminalController) {
          const nowMs = this.now();
          await active.handle.finalizeTerminalController({
            timestamp: new Date(nowMs).toISOString(),
            nowMs,
          });
          const terminal =
            this.database.getRuntimeSession(active.sessionId);
          if (
            !terminal ||
            terminal.generation !== active.generation ||
            terminal.state !== pending.nextState ||
            terminal.exitCode !== pending.exitCode
          ) {
            throw new AgentHostConflictError(
              "The native controller terminal settlement diverged.",
            );
          }
          committed = true;
          return;
        }
        this.database.transitionRuntimeSession({
          sessionId: active.sessionId,
          expectedState: pending.expectedState,
          nextState: pending.nextState,
          schedulerLeaseName: this.leaseName,
          ownerId: active.ownerId,
          schedulerEpoch: active.schedulerEpoch,
          generation: active.generation,
          expectedVersion: pending.expectedVersion,
          idempotencyKey: transitionKey(
            active.sessionId,
            active.generation,
            pending.nextState,
          ),
          exitCode: pending.exitCode,
          ...(pending.failureCode
            ? { failureCode: pending.failureCode }
            : {}),
          ...(pending.failureDetail
            ? {
                sanitizedFailureDetail:
                  pending.failureDetail,
              }
            : {}),
          lastOutputSequence: pending.checkpoint.sequence,
          outputCheckpoint: pending.checkpoint,
          ...(pending.terminalFrame
            ? {
                terminalFrameSequence:
                  pending.terminalFrame.sequence,
                terminalFrameHash:
                  pending.terminalFrame.hash,
              }
            : {}),
          ...(pending.finalResponse
            ? { sanitizedFinalResponse: pending.finalResponse }
            : {}),
          sanitizedReportedUsage: pending.reportedUsage,
          terminalJobState: pending.nextState,
          terminalCommitHash: sealed.commit.payloadHash,
          nowMs: this.now(),
        });
        committed = true;
      });
    } finally {
      if (committed) this.releaseActiveRuntime(active);
    }
  }

  private async prepareTerminalCommit(
    active: ActiveRuntime,
    current: RuntimeSessionRecord,
    exit: RuntimeProcessExit,
  ): Promise<PendingRuntimeTerminalCommit> {
    if (
      current.state !== "starting" &&
      current.state !== "running" &&
      current.state !== "cancelling"
    ) {
      throw new AgentHostConflictError(
        "The runtime cannot seal a terminal result from its current state.",
      );
    }
    let streamFailure: unknown;
    try {
      await active.stream.finish();
    } catch (error) {
      streamFailure = error;
    }

    let nextState: "completed" | "failed" | "cancelled";
    let failureCode: string | undefined;
    let failureDetail: string | undefined;
    if (active.bootstrapFailure) {
      nextState = "failed";
      failureCode = active.bootstrapFailure.code;
      failureDetail = active.bootstrapFailure.detail;
    } else if (active.stream.authoritativeFailure) {
      nextState = "failed";
      failureCode = safeFailureCode(
        active.stream.authoritativeFailure.code,
      );
      failureDetail = safeFailureDetail(
        active.stream.authoritativeFailure.detail,
      );
    } else if (streamFailure) {
      nextState = "failed";
      failureCode = "runtime_output_failed";
      failureDetail = safeFailureDetail(streamFailure);
    } else if (current.state === "cancelling") {
      if (
        active.cancelRequested &&
        active.cancelConfirmed &&
        isCancellationExit(exit)
      ) {
        nextState = "cancelled";
      } else {
        nextState = "failed";
        failureCode = "cancel_not_confirmed";
        failureDetail =
          "The runtime exited without an authoritative cancellation result.";
      }
    } else if (exit.exitCode !== 0) {
      nextState = "failed";
      failureCode = safeFailureCode(exit.failureCode);
      failureDetail = safeFailureDetail(
        exit.sanitizedFailureDetail ?? "The runtime process failed.",
      );
    } else if (!active.stream.finalResponse) {
      nextState = "failed";
      failureCode = "empty_response";
      failureDetail =
        "The runtime process completed without a completed turn and final agent message.";
    } else {
      nextState = "completed";
    }

    let checkpoint: { sequence: number; hash?: string };
    let terminalFrame:
      | { sequence: number; hash: string }
      | undefined;
    try {
      terminalFrame = await active.stream.terminal(
        nextState,
        exit.exitCode,
      );
      checkpoint = await active.stream.checkpoint();
      if (
        checkpoint.sequence !== terminalFrame.sequence ||
        checkpoint.hash !== terminalFrame.hash
      ) {
        throw new AgentHostIntegrityError(
          "The runtime terminal frame did not become the durable checkpoint.",
        );
      }
    } catch (error) {
      active.terminalOutputPoisoned = true;
      throw new AgentHostIntegrityError(
        "The runtime terminal output is quarantined because its durable tail could not be proven.",
        { cause: error },
      );
    }
    return Object.freeze({
      expectedState: current.state,
      expectedVersion: current.version,
      nextState,
      exitCode: exit.exitCode,
      ...(failureCode ? { failureCode } : {}),
      ...(failureDetail ? { failureDetail } : {}),
      checkpoint: Object.freeze({ ...checkpoint }),
      ...(terminalFrame
        ? {
            terminalFrame: Object.freeze({
              ...terminalFrame,
            }),
          }
        : {}),
      ...(nextState === "completed" && active.stream.finalResponse
        ? {
            finalResponse: Object.freeze({
              ...active.stream.finalResponse,
            }),
          }
        : {}),
      reportedUsage: Object.freeze({
        ...(active.stream.reportedUsage ?? {
          source: "unavailable" as const,
        }),
      }),
    });
  }

  private releaseActiveRuntime(active: ActiveRuntime): void {
    if (this.active.get(active.sessionId) !== active) return;
    if (active.terminalRetryTimer) {
      clearTimeout(active.terminalRetryTimer);
      active.terminalRetryTimer = undefined;
    }
    if (active.bootstrapTerminationRetryTimer) {
      clearTimeout(active.bootstrapTerminationRetryTimer);
      active.bootstrapTerminationRetryTimer = undefined;
    }
    this.active.delete(active.sessionId);
    active.stream.dispose();
  }

  private recordTerminationReceipt(active: ActiveRuntime): void {
    if (
      this.active.get(active.sessionId) !== active ||
      !active.fenceLost ||
      !active.terminalExit ||
      active.terminalCommitAttempt
    ) {
      return;
    }
    this.terminationReceipts.set(
      active.sessionId,
      this.terminationReceiptAuthority.issue(
        {
        sessionId: active.sessionId,
        generation: active.generation,
        schedulerLeaseName: this.leaseName,
        ownerId: active.ownerId,
        schedulerEpoch: active.schedulerEpoch,
        },
        active.handle,
      ),
    );
    this.releaseActiveRuntime(active);
  }

  private recordCurrentFenceTerminationReceipt(
    active: ActiveRuntime,
  ): void {
    if (
      this.active.get(active.sessionId) !== active ||
      active.fenceLost ||
      !active.terminalExit ||
      active.terminalCommitAttempt
    ) {
      return;
    }
    this.terminationReceipts.set(
      active.sessionId,
      this.terminationReceiptAuthority.issue(
        {
          sessionId: active.sessionId,
          generation: active.generation,
          schedulerLeaseName: this.leaseName,
          ownerId: active.ownerId,
          schedulerEpoch: active.schedulerEpoch,
        },
        active.handle,
      ),
    );
    this.releaseActiveRuntime(active);
  }

  private async failBootstrapWithoutLog(
    session: RuntimeSessionRecord,
    error: unknown,
  ): Promise<void> {
    const current = this.database.getRuntimeSession(session.sessionId);
    if (
      !current ||
      current.state !== "starting" ||
      current.generation !== session.generation ||
      current.ownerId !== session.ownerId ||
      current.schedulerEpoch !== session.schedulerEpoch ||
      current.lastOutputSequence !== 0 ||
      current.outputCheckpoint.sequence !== 0 ||
      current.outputCheckpoint.hash !== undefined
    ) {
      throw new AgentHostIntegrityError(
        "A pre-spawn runtime failure no longer has an empty durable output boundary.",
      );
    }
    const failureCode = "runtime_output_failed";
    const failureDetail = safeFailureDetail(error);
    const sealed = this.database.sealRuntimeTerminalCommit({
      sessionId: session.sessionId,
      expectedState: "starting",
      nextState: "failed",
      schedulerLeaseName: this.leaseName,
      ownerId: session.ownerId,
      schedulerEpoch: session.schedulerEpoch,
      generation: session.generation,
      expectedVersion: current.version,
      exitCode: -1,
      failureCode,
      sanitizedFailureDetail: failureDetail,
      lastOutputSequence: 0,
      outputCheckpoint: { sequence: 0 },
      sanitizedReportedUsage: { source: "unavailable" },
      nowMs: this.now(),
    });
    this.database.transitionRuntimeSession({
      sessionId: session.sessionId,
      expectedState: "starting",
      nextState: "failed",
      schedulerLeaseName: this.leaseName,
      ownerId: session.ownerId,
      schedulerEpoch: session.schedulerEpoch,
      generation: session.generation,
      expectedVersion: current.version,
      idempotencyKey: transitionKey(
        session.sessionId,
        session.generation,
        "failed",
      ),
      exitCode: -1,
      failureCode,
      sanitizedFailureDetail: failureDetail,
      lastOutputSequence: 0,
      outputCheckpoint: { sequence: 0 },
      sanitizedReportedUsage: { source: "unavailable" },
      terminalJobState: "failed",
      terminalCommitHash: sealed.commit.payloadHash,
      nowMs: this.now(),
    });
  }

  private async failBootstrap(
    session: RuntimeSessionRecord,
    stream: RuntimeStream,
    error: unknown,
  ): Promise<void> {
    try {
      const current = this.database.getRuntimeSession(session.sessionId);
      if (!current || current.state !== "starting") return;
      let failureCode = "runtime_start_failed";
      let failureDetail = safeFailureDetail(error);
      let terminalFrame:
        | { sequence: number; hash: string }
        | undefined;
      let checkpoint: { sequence: number; hash?: string };
      try {
        terminalFrame = await stream.terminal("failed", -1);
        checkpoint = await stream.checkpoint();
        if (
          checkpoint.sequence !== terminalFrame.sequence ||
          checkpoint.hash !== terminalFrame.hash
        ) {
          throw new AgentHostIntegrityError(
            "The bootstrap terminal frame was not durable.",
          );
        }
      } catch (terminalError) {
        throw new AgentHostIntegrityError(
          "The runtime bootstrap failure is quarantined because its durable log tail could not be proven.",
          { cause: terminalError },
        );
      }
      const sealed = this.database.sealRuntimeTerminalCommit({
        sessionId: session.sessionId,
        expectedState: "starting",
        nextState: "failed",
        schedulerLeaseName: this.leaseName,
        ownerId: session.ownerId,
        schedulerEpoch: session.schedulerEpoch,
        generation: session.generation,
        expectedVersion: current.version,
        exitCode: -1,
        failureCode,
        sanitizedFailureDetail: failureDetail,
        lastOutputSequence: checkpoint.sequence,
        outputCheckpoint: checkpoint,
        ...(terminalFrame
          ? {
              terminalFrameSequence:
                terminalFrame.sequence,
              terminalFrameHash: terminalFrame.hash,
            }
          : {}),
        sanitizedReportedUsage: { source: "unavailable" },
        nowMs: this.now(),
      });
      this.database.transitionRuntimeSession({
        sessionId: session.sessionId,
        expectedState: "starting",
        nextState: "failed",
        schedulerLeaseName: this.leaseName,
        ownerId: session.ownerId,
        schedulerEpoch: session.schedulerEpoch,
        generation: session.generation,
        expectedVersion: current.version,
        idempotencyKey: transitionKey(
          session.sessionId,
          session.generation,
          "failed",
        ),
        exitCode: -1,
        failureCode,
        sanitizedFailureDetail: failureDetail,
        lastOutputSequence: checkpoint.sequence,
        outputCheckpoint: checkpoint,
        ...(terminalFrame
          ? {
              terminalFrameSequence:
                terminalFrame.sequence,
              terminalFrameHash: terminalFrame.hash,
            }
          : {}),
        sanitizedReportedUsage: { source: "unavailable" },
        terminalJobState: "failed",
        terminalCommitHash: sealed.commit.payloadHash,
        nowMs: this.now(),
      });
    } finally {
      stream.dispose();
    }
  }

  private requiredLeaseEpoch(): number {
    const epoch = this.leaseEpoch();
    if (epoch === undefined) {
      throw new AgentHostError(
        "scheduler_unavailable",
        "The Agent Host does not own the scheduler lease.",
        503,
      );
    }
    return epoch;
  }

  private async verifySealedTerminalLog(
    commit: RuntimeTerminalCommitRecord,
  ): Promise<void> {
    if (isEmptyPreSpawnTerminalCommit(commit)) return;
    let page: FramedLogPage;
    try {
      page = await readFramedLog(
        this.logPath(commit.sessionId),
        {
          sessionId: commit.sessionId,
          generation: commit.generation,
          afterSequence: Math.max(
            0,
            commit.outputCheckpoint.sequence - 1,
          ),
          limit: 1,
          expectedCheckpoint: commit.outputCheckpoint,
        },
      );
    } catch {
      throw new AgentHostIntegrityError(
        "A sealed runtime terminal log could not be verified.",
      );
    }
    if (
      page.gap ||
      page.tornTail ||
      page.hasMore ||
      page.generation !== commit.generation ||
      page.cursor.sequence !== commit.outputCheckpoint.sequence
    ) {
      throw new AgentHostIntegrityError(
        "A sealed runtime terminal log failed its checkpoint.",
      );
    }
    const checkpointFrame =
      commit.outputCheckpoint.sequence > 0
        ? page.frames[0]
        : undefined;
    if (
      commit.outputCheckpoint.sequence > 0 &&
      (
        !checkpointFrame ||
        checkpointFrame.sequence !==
          commit.outputCheckpoint.sequence ||
        checkpointFrame.sha256 !== commit.outputCheckpoint.hash
      )
    ) {
      throw new AgentHostIntegrityError(
        "A sealed runtime terminal checkpoint frame is unavailable.",
      );
    }
    if (!commit.terminalFrameSequence) {
      if (commit.failureCode !== "runtime_output_failed") {
        throw new AgentHostIntegrityError(
          "A sealed runtime terminal frame proof is unavailable.",
        );
      }
      return;
    }
    if (
      !checkpointFrame ||
      checkpointFrame.kind !== "terminal" ||
      checkpointFrame.sequence !== commit.terminalFrameSequence ||
      checkpointFrame.sha256 !== commit.terminalFrameHash
    ) {
      throw new AgentHostIntegrityError(
        "A sealed runtime terminal frame does not match its checkpoint.",
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(checkpointFrame.payload);
    } catch {
      throw new AgentHostIntegrityError(
        "A sealed runtime terminal frame is not valid JSON.",
      );
    }
    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      Object.keys(payload).sort().join(",") !==
        "exitCode,state" ||
      (payload as { state?: unknown }).state !==
        commit.nextState ||
      (payload as { exitCode?: unknown }).exitCode !==
        commit.exitCode
    ) {
      throw new AgentHostIntegrityError(
        "A sealed runtime terminal frame payload is invalid.",
      );
    }
  }

  private logPath(sessionId: string): string {
    return path.join(this.runtimeDirectory, `${sha256(sessionId)}.frames`);
  }

  private async withSessionLock<T>(
    sessionId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.locks.set(sessionId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.locks.get(sessionId) === tail) {
        this.locks.delete(sessionId);
      }
    }
  }
}

interface RuntimeRedactionExpectation {
  sessionId: string;
  generation: number;
  promptHash: string;
  promptByteCount: number;
  canonicalWorkspaceHash?: string;
  canonicalWorkspaceByteCount?: number;
}

class RuntimeStream {
  readonly sink: RuntimeOutputSink;
  finalResponse?: RuntimeFinalResponse;
  reportedUsage?: RuntimeReportedUsage;
  authoritativeFailure?: { code: string; detail: string };

  private parser?: CodexJsonlParser;
  private queue: Promise<void> = Promise.resolve();
  private failure?: unknown;
  private finishPromise?: Promise<void>;
  private configured = false;
  private outputObserved = false;
  private acceptingOutput = true;
  private disposed = false;
  private stderrSuppressionPersisted = false;
  private turnCompleted = false;
  private candidateFinalResponse?: RuntimeFinalResponse;
  private candidateItemId?: string;

  constructor(
    private readonly log: FramedAppendLog,
    private readonly expected: RuntimeRedactionExpectation,
  ) {
    this.sink = {
      registerSensitiveInput: (input) =>
        this.registerSensitiveInput(input),
      stdout: (chunk) =>
        this.acceptOutput(() => this.consumeStdout(chunk)),
      // Raw stderr is intentionally not captured. Avoid closing over the
      // caller-owned chunk so credentials are not retained in the queue.
      stderr: (_chunk) =>
        this.acceptOutput(() => this.suppressStderr()),
    };
  }

  get redactionConfigured(): boolean {
    return this.configured;
  }

  status(state: string): Promise<void> {
    return this.enqueue(async () => {
      await this.log.append("status", JSON.stringify({ state }));
    });
  }

  terminal(
    state: string,
    exitCode: number,
  ): Promise<{ sequence: number; hash: string }> {
    if (this.finishPromise) {
      return this.finishPromise
        .catch((error) => {
          if (!this.authoritativeFailure) throw error;
        })
        .then(async () => {
          if (this.disposed) throw outputRedactionError();
          const frame = await this.log.append(
            "terminal",
            JSON.stringify({ state, exitCode }),
          );
          return {
            sequence: frame.sequence,
            hash: frame.sha256,
          };
        });
    }
    return this.enqueue(async () => {
      const frame = await this.log.append(
        "terminal",
        JSON.stringify({ state, exitCode }),
      );
      return {
        sequence: frame.sequence,
        hash: frame.sha256,
      };
    });
  }

  finish(): Promise<void> {
    if (!this.finishPromise) {
      this.acceptingOutput = false;
      const operation = this.queue.then(async () => {
        if (this.failure) throw this.failure;
        const parser = this.parser;
        if (!this.configured || !parser) throw outputRedactionError();
        await this.persistBatch(parser.finish());
        await this.promoteCompletedFinal();
        if (this.failure) throw this.failure;
      });
      this.queue = operation.catch((error) => {
        this.failure ??= error;
      });
      this.finishPromise = operation.catch((error) => {
        this.failure ??= error;
        throw error;
      });
    }
    return this.finishPromise;
  }

  async checkpoint(): Promise<{ sequence: number; hash?: string }> {
    if (this.finishPromise) {
      await this.finishPromise.catch((error) => {
        if (!this.authoritativeFailure) throw error;
      });
      if (this.disposed) throw outputRedactionError();
      return this.log.checkpoint();
    }
    await this.queue;
    if (this.failure) throw this.failure;
    if (this.disposed) throw outputRedactionError();
    return this.log.checkpoint();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.acceptingOutput = false;
    this.parser?.dispose();
    this.parser = undefined;
    this.candidateFinalResponse = undefined;
    this.candidateItemId = undefined;
    this.log.dispose();
  }

  private registerSensitiveInput(
    input: RuntimeOutputSensitiveInput,
  ): void {
    if (
      this.disposed ||
      this.configured ||
      this.outputObserved ||
      !this.acceptingOutput ||
      this.finishPromise
    ) {
      throw outputRedactionError();
    }
    if (
      !input ||
      !(input.promptBytes instanceof Uint8Array) ||
      !input.workspace ||
      typeof input.workspace !== "object"
    ) {
      throw outputRedactionError();
    }

    const ownedPrompt = Buffer.from(input.promptBytes);
    let promptText = "";
    let sensitiveValues: string[] = [];
    let parser: CodexJsonlParser | undefined;
    try {
      if (
        input.workspace.sessionId !== this.expected.sessionId ||
        input.workspace.generation !== this.expected.generation ||
        ownedPrompt.byteLength !== this.expected.promptByteCount ||
        ownedPrompt.byteLength < 1 ||
        ownedPrompt.byteLength > MAX_REDACTION_PROMPT_BYTES ||
        !/^[a-f0-9]{64}$/u.test(this.expected.promptHash) ||
        createHash("sha256").update(ownedPrompt).digest("hex") !==
          this.expected.promptHash
      ) {
        throw outputRedactionError();
      }
      promptText = ownedPrompt.toString("utf8");
      if (!Buffer.from(promptText, "utf8").equals(ownedPrompt)) {
        throw outputRedactionError();
      }
      const workspaceProof = canonicalWorkspaceProof(
        input.workspace.canonicalWorkspace,
      );
      if (
        input.workspace.canonicalWorkspaceHash !== workspaceProof.hash ||
        input.workspace.canonicalWorkspaceByteCount !==
          workspaceProof.byteCount ||
        (this.expected.canonicalWorkspaceHash !== undefined &&
          input.workspace.canonicalWorkspaceHash !==
            this.expected.canonicalWorkspaceHash) ||
        (this.expected.canonicalWorkspaceByteCount !== undefined &&
          input.workspace.canonicalWorkspaceByteCount !==
            this.expected.canonicalWorkspaceByteCount)
      ) {
        throw outputRedactionError();
      }
      sensitiveValues = runtimeSensitiveValues(
        promptText,
        input.workspace.canonicalWorkspace,
      );
      parser = new CodexJsonlParser({ sensitiveValues });
      this.log.registerSensitiveValues(sensitiveValues);
      this.parser = parser;
      parser = undefined;
      this.configured = true;
      // Registration is synchronous and occurs before spawn. Queueing the
      // first safe status here guarantees it precedes all process output.
      void this.status("starting").catch(() => undefined);
    } catch {
      parser?.dispose();
      throw outputRedactionError();
    } finally {
      ownedPrompt.fill(0);
      sensitiveValues.fill("");
      promptText = "";
    }
  }

  private acceptOutput(action: () => Promise<void>): Promise<void> {
    if (
      this.disposed ||
      !this.configured ||
      !this.acceptingOutput ||
      this.finishPromise
    ) {
      return Promise.reject(outputRedactionError());
    }
    this.outputObserved = true;
    return this.enqueue(action);
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(outputRedactionError());
    const operation = this.queue.then(async () => {
      if (this.failure) throw this.failure;
      if (this.disposed) throw outputRedactionError();
      return action();
    });
    this.queue = operation.then(
      () => undefined,
      (error) => {
        this.failure ??= error;
      },
    );
    return operation;
  }

  private async consumeStdout(chunk: Uint8Array | string): Promise<void> {
    const parser = this.parser;
    if (!parser) throw outputRedactionError();
    const batch = parser.push(chunk);
    await this.persistBatch(batch);
  }

  private async suppressStderr(): Promise<void> {
    if (this.stderrSuppressionPersisted) return;
    this.stderrSuppressionPersisted = true;
    await this.log.append(
      "stderr",
      JSON.stringify({
        code: "runtime_stderr_suppressed",
        detail:
          "Runtime diagnostic output was suppressed by the output safety policy.",
      }),
    );
  }

  private async persistBatch(batch: {
    events: CodexJsonlEvent[];
    errors: Array<{ code: string; lineNumber: number; detail: string }>;
  }): Promise<void> {
    if (batch.errors.length) {
      for (const error of batch.errors) {
        await this.log.append(
          "stderr",
          JSON.stringify({
            code: error.code,
            lineNumber: error.lineNumber,
            detail: error.detail,
          }),
        );
      }
      this.authoritativeFailure = {
        code: "runtime_output_invalid",
        detail: "The runtime output failed structured validation.",
      };
      this.candidateFinalResponse = undefined;
      this.candidateItemId = undefined;
      this.finalResponse = undefined;
      throw new AgentHostError(
        "runtime_output_invalid",
        "The runtime output failed structured validation.",
        502,
      );
    }
    for (const event of batch.events) {
      await this.persistEvent(event);
    }
  }

  private async persistEvent(event: CodexJsonlEvent): Promise<void> {
    if (event.kind === "message") {
      if (this.turnCompleted || this.authoritativeFailure) return;
      this.candidateFinalResponse = {
        text: event.text,
        finishReason: "stop",
      };
      this.candidateItemId = event.itemId;
      return;
    }
    if (event.kind === "usage") {
      if (this.turnCompleted || this.authoritativeFailure) return;
      this.reportedUsage = reportedUsage(event.usage);
      await this.log.append("usage", JSON.stringify(this.reportedUsage));
      return;
    }
    if (event.kind === "web-search") {
      if (this.turnCompleted || this.authoritativeFailure) return;
      await this.log.append("web-search", JSON.stringify({
        state: event.state,
        ...(event.itemId ? { itemId: event.itemId } : {}),
        sources: event.sources,
      }));
      return;
    }
    if (event.state === "failed") {
      this.authoritativeFailure = {
        code: safeFailureCode(event.error?.code),
        detail: safeFailureDetail(
          event.error?.detail ?? "Codex reported a failed turn.",
        ),
      };
      this.candidateFinalResponse = undefined;
      this.candidateItemId = undefined;
      this.finalResponse = undefined;
    } else if (event.state === "completed") {
      if (this.authoritativeFailure || this.turnCompleted) return;
      this.turnCompleted = true;
    }
    await this.log.append(
      "status",
      JSON.stringify({
        source: "codex-jsonl",
        state: event.state,
        ...(event.threadId ? { threadId: event.threadId } : {}),
        ...(event.error ? { error: event.error } : {}),
      }),
    );
  }

  private async promoteCompletedFinal(): Promise<void> {
    if (
      !this.turnCompleted ||
      this.authoritativeFailure ||
      this.finalResponse ||
      !this.candidateFinalResponse
    ) {
      return;
    }
    const candidate = this.candidateFinalResponse;
    const itemId = this.candidateItemId;
    const frame = await this.log.append(
      "message",
      JSON.stringify({
        text: candidate.text,
        ...(itemId ? { itemId } : {}),
      }),
    );
    let persisted: unknown;
    try {
      persisted = JSON.parse(frame.payload);
    } catch {
      throw outputRedactionError();
    }
    if (
      !persisted ||
      typeof persisted !== "object" ||
      Array.isArray(persisted) ||
      typeof (persisted as { text?: unknown }).text !== "string"
    ) {
      throw outputRedactionError();
    }
    const persistedText = (persisted as { text: string }).text;
    if (persistedText.trim()) {
      this.finalResponse = {
        text: persistedText,
        finishReason: "stop",
      };
    }
    this.candidateFinalResponse = undefined;
    this.candidateItemId = undefined;
  }
}

function validatedExpectedWorkspaceProof(
  proof: RuntimeExpectedWorkspaceProof,
  session: RuntimeSessionRecord,
): Pick<
  RuntimeRedactionExpectation,
  "canonicalWorkspaceHash" | "canonicalWorkspaceByteCount"
> {
  if (
    !proof ||
    proof.sessionId !== session.sessionId ||
    proof.generation !== session.generation ||
    !/^[a-f0-9]{64}$/u.test(proof.canonicalWorkspaceHash) ||
    !Number.isSafeInteger(proof.canonicalWorkspaceByteCount) ||
    proof.canonicalWorkspaceByteCount < 1 ||
    proof.canonicalWorkspaceByteCount >
      MAX_REDACTION_WORKSPACE_BYTES
  ) {
    throw outputRedactionError();
  }
  return {
    canonicalWorkspaceHash: proof.canonicalWorkspaceHash,
    canonicalWorkspaceByteCount:
      proof.canonicalWorkspaceByteCount,
  };
}

function canonicalWorkspaceProof(value: string): {
  hash: string;
  byteCount: number;
} {
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    /[\0\r\n]/u.test(value) ||
    Buffer.byteLength(value, "utf8") > MAX_REDACTION_WORKSPACE_BYTES ||
    Buffer.from(value, "utf8").toString("utf8") !== value
  ) {
    throw outputRedactionError();
  }
  return {
    hash: createHash("sha256").update(value, "utf8").digest("hex"),
    byteCount: Buffer.byteLength(value, "utf8"),
  };
}

function runtimeSensitiveValues(
  prompt: string,
  canonicalWorkspace: string,
): string[] {
  const values = new Set<string>();
  let totalBytes = 0;
  const add = (value: string, allowShort = false) => {
    if (
      (!allowShort && Buffer.byteLength(value, "utf8") < 4) ||
      values.has(value)
    ) {
      return;
    }
    const bytes = Buffer.byteLength(value, "utf8");
    if (
      bytes > MAX_REDACTION_VALUE_BYTES ||
      values.size >= MAX_REDACTION_VALUES ||
      totalBytes + bytes > MAX_REDACTION_TOTAL_BYTES
    ) {
      throw outputRedactionError();
    }
    values.add(value);
    totalBytes += bytes;
  };

  add(prompt, true);
  for (const line of prompt.split(/\r\n|\r|\n/u)) {
    add(line);
    const trimmed = line.trim();
    if (trimmed !== line) add(trimmed);
  }
  add(canonicalWorkspace);
  add(canonicalWorkspace.replaceAll("\\", "/"));
  add(canonicalWorkspace.replaceAll("/", "\\"));
  return [...values].sort(
    (left, right) =>
      Buffer.byteLength(right, "utf8") -
      Buffer.byteLength(left, "utf8"),
  );
}

function outputRedactionError(): AgentHostError {
  return new AgentHostError(
    "runtime_output_redaction_failed",
    "The runtime output safety boundary could not be established.",
    503,
  );
}

function reportedUsage(usage: CodexUsage): RuntimeReportedUsage {
  return {
    source: "cli_reported",
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cachedInputTokens === undefined
      ? {}
      : { cachedInputTokens: usage.cachedInputTokens }),
  };
}

function transitionKey(
  sessionId: string,
  generation: number,
  state: string,
): string {
  return `runtime:${sessionId}:${generation}:${state}`;
}

async function settleWithin(
  completions: readonly Promise<void>[],
  timeoutMs: number,
): Promise<void> {
  if (!completions.length) return;
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.allSettled(completions).then(() => undefined),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(
            new AgentHostError(
              "runtime_suspend_timeout",
              "Runtime process termination did not settle before the safety timeout.",
              503,
            ),
          );
        }, timeoutMs);
        timeout.unref();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function safeFailureCode(value: string | undefined): string {
  return value && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(value)
    ? value
    : "runtime_process_failed";
}

function sanitizedRuntimeExit(
  value: unknown,
): RuntimeProcessExit {
  let exitCode: unknown;
  let suppliedFailureCode: unknown;
  let suppliedFailureDetail: unknown;
  try {
    if (!value || typeof value !== "object") {
      throw new Error("invalid-runtime-exit");
    }
    const exit = value as Record<string, unknown>;
    exitCode = exit.exitCode;
    suppliedFailureCode = exit.failureCode;
    suppliedFailureDetail = exit.sanitizedFailureDetail;
  } catch {
    return Object.freeze({
      exitCode: -1,
      failureCode: "runtime_process_failed",
      sanitizedFailureDetail:
        "The runtime process exited unsuccessfully.",
    });
  }
  if (
    typeof exitCode !== "number" ||
    !Number.isSafeInteger(exitCode)
  ) {
    return Object.freeze({
      exitCode: -1,
      failureCode: "runtime_process_failed",
      sanitizedFailureDetail:
        "The runtime process exited unsuccessfully.",
    });
  }
  if (
    exitCode === 0 &&
    suppliedFailureCode === undefined &&
    suppliedFailureDetail === undefined
  ) {
    return Object.freeze({ exitCode: 0 });
  }
  return Object.freeze({
    exitCode: exitCode === 0 ? -1 : exitCode,
    failureCode: safeFailureCode(
      typeof suppliedFailureCode === "string"
        ? suppliedFailureCode
        : undefined,
    ),
    sanitizedFailureDetail: safeFailureDetail(
      suppliedFailureDetail ??
        "The runtime process exited unsuccessfully.",
    ),
  });
}

function safeFailureDetail(value: unknown): string {
  const text =
    typeof value === "string"
      ? value
      : value instanceof Error
        ? value.name
        : "The runtime process failed.";
  return boundedUtf8(redactRuntimeText(text), 500);
}

function isCancellationExit(exit: RuntimeProcessExit): boolean {
  return (
    exit.exitCode === 130 ||
    exit.failureCode === "cancelled" ||
    exit.failureCode === "runtime_cancelled"
  );
}

function lostLaunchFenceError(cause?: unknown): AgentHostError {
  return new AgentHostError(
    "runtime_process_recovery_required",
    "The scheduler fence changed while the runtime process was starting.",
    503,
    cause === undefined ? undefined : { cause },
  );
}

function boundedUtf8(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.byteLength <= maxBytes) return value;
  return buffer.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/u, "");
}

function isTerminal(session: RuntimeSessionRecord): boolean {
  return (
    session.state === "completed" ||
    session.state === "failed" ||
    session.state === "cancelled" ||
    session.state === "interrupted"
  );
}

function isEmptyPreSpawnTerminalCommit(
  commit: RuntimeTerminalCommitRecord,
): boolean {
  return (
    commit.expectedState === "starting" &&
    commit.nextState === "failed" &&
    commit.exitCode === -1 &&
    commit.failureCode === "runtime_output_failed" &&
    commit.lastOutputSequence === 0 &&
    commit.outputCheckpoint.sequence === 0 &&
    commit.outputCheckpoint.hash === undefined &&
    commit.terminalFrameSequence === undefined &&
    commit.terminalFrameHash === undefined &&
    commit.sanitizedFinalResponse === undefined &&
    commit.sanitizedReportedUsage.source === "unavailable" &&
    commit.sanitizedReportedUsage.inputTokens === undefined &&
    commit.sanitizedReportedUsage.outputTokens === undefined &&
    commit.sanitizedReportedUsage.totalTokens === undefined &&
    commit.sanitizedReportedUsage.cachedInputTokens === undefined &&
    commit.sanitizedReportedUsage.reasoningTokens === undefined
  );
}

function generationMismatchPage(
  session: RuntimeSessionRecord,
  requestedGeneration: number,
): FramedLogPage {
  return {
    sessionId: session.sessionId,
    generation: session.generation,
    frames: [],
    cursor: {
      sessionId: session.sessionId,
      generation: session.generation,
      sequence: session.lastOutputSequence,
    },
    nextSequence: session.lastOutputSequence + 1,
    hasMore: false,
    tornTail: false,
    gap: {
      reason: "generation-mismatch",
      expectedGeneration: requestedGeneration,
      actualGeneration: session.generation,
      byteOffset: 0,
    },
  };
}
