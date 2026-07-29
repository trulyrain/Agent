import Database from "better-sqlite3";

import { canonicalJson, payloadHash, sha256 } from "../canonical";
import {
  AgentHostConflictError,
  AgentHostError,
  AgentHostIntegrityError,
} from "../errors";

const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[A-Za-z0-9._:-]+$/;
const CAPABILITY_ID = /^[A-Za-z0-9_-]+$/;
const WINDOWS_FILETIME = /^[1-9][0-9]{0,19}$/;
const MAX_WINDOWS_PID = 4_294_967_295;
const MAX_WINDOWS_FILETIME = 0xffff_ffff_ffff_ffffn;

export type RuntimeControllerState =
  | "armed-suspended"
  | "running"
  | "terminating"
  | "empty";

export type RuntimeControllerProofKind =
  | "windows-job-empty-v1"
  | "fake-controller-empty-v1";

export interface RuntimeControllerFence {
  hostId: string;
  hostCreationTime: string;
  schedulerLeaseName: string;
  schedulerEpoch: number;
  nowMs: number;
}

export interface ArmRuntimeControllerInput extends RuntimeControllerFence {
  sessionId: string;
  generation: number;
  controllerId: string;
  brokerInstanceId: string;
  brokerProtocolVersion: 1;
  brokerAbi: "ari.windows-runtime-broker.v1";
  brokerBuildHash: string;
  channelBindingHash: string;
  brokerAttestationHash: string;
  entrypointBundleId: string;
  entrypointBundleHash: string;
  launchIdentityHash: string;
  rootPid: number;
  rootCreationTime: string;
  armNonceHash: string;
  durableArmProofHash: string;
  timestamp: string;
}

export interface RuntimeControllerTransitionInput
  extends RuntimeControllerFence {
  sessionId: string;
  generation: number;
  expectedVersion: number;
  timestamp: string;
}

export interface ClaimRuntimeControllerRecoveryInput
  extends RuntimeControllerTransitionInput {
  recoveryNonceHash: string;
  recoveryClaimHash: string;
}

export interface EmptyRuntimeControllerInput
  extends RuntimeControllerTransitionInput {
  proofKind: RuntimeControllerProofKind;
  proofPayloadHash: string;
  brokerProofHash: string;
}

export interface FinalizeRuntimeControllerResult {
  sessionId: string;
  generation: number;
  controllerVersion: number;
  sessionVersion: number;
  terminalState: "completed" | "failed" | "cancelled" | "interrupted";
  terminalEvidence: "sealed-commit" | "missing-terminal-commit";
  controllerOutboxSequence: number;
  terminalOutboxSequence: number;
  replayed: boolean;
}

export interface RuntimeControllerRecord {
  recordSchemaVersion: 1;
  sessionId: string;
  generation: number;
  controllerId: string;
  brokerInstanceId: string;
  brokerProtocolVersion: 1;
  brokerAbi: "ari.windows-runtime-broker.v1";
  brokerBuildHash: string;
  channelBindingHash: string;
  brokerAttestationHash: string;
  entrypointBundleId: string;
  entrypointBundleHash: string;
  launchIdentityHash: string;
  ownerHostId: string;
  ownerHostCreationTime: string;
  schedulerLeaseName: string;
  schedulerEpoch: number;
  rootPid: number;
  rootCreationTime: string;
  state: RuntimeControllerState;
  armNonceHash: string;
  durableArmProofHash: string;
  recoveryOwnerId?: string;
  recoveryOwnerCreationTime?: string;
  recoveryEpoch?: number;
  recoveryNonceHash?: string;
  recoveryClaimHash?: string;
  recoveryClaimedAt?: string;
  proofKind?: RuntimeControllerProofKind;
  proofPayloadHash?: string;
  brokerProofHash?: string;
  controllerVersion: number;
  createdAt: string;
  updatedAt: string;
  armedAt: string;
  resumedAt?: string;
  terminatingAt?: string;
  emptiedAt?: string;
}

interface RuntimeControllerRow {
  record_schema_version: 1;
  session_id: string;
  generation: number;
  controller_id: string;
  broker_instance_id: string;
  broker_protocol_version: 1;
  broker_abi: "ari.windows-runtime-broker.v1";
  broker_build_hash: string;
  channel_binding_hash: string;
  broker_attestation_hash: string;
  entrypoint_bundle_id: string;
  entrypoint_bundle_hash: string;
  launch_identity_hash: string;
  owner_host_id: string;
  owner_host_creation_time: string;
  scheduler_lease_name: string;
  scheduler_epoch: number;
  root_pid: number;
  root_creation_time: string;
  state: RuntimeControllerState;
  arm_nonce_hash: string;
  durable_arm_proof_hash: string;
  recovery_owner_id: string | null;
  recovery_owner_creation_time: string | null;
  recovery_epoch: number | null;
  recovery_nonce_hash: string | null;
  recovery_claim_hash: string | null;
  recovery_claimed_at: string | null;
  proof_kind: RuntimeControllerProofKind | null;
  proof_payload_hash: string | null;
  broker_proof_hash: string | null;
  controller_version: number;
  created_at: string;
  updated_at: string;
  armed_at: string;
  resumed_at: string | null;
  terminating_at: string | null;
  emptied_at: string | null;
}

interface RuntimeTerminalSessionRow {
  session_id: string;
  generation: number;
  state: "starting" | "running" | "cancelling" | "completed" | "failed" | "cancelled" | "interrupted";
  version: number;
  owner_id: string;
  scheduler_epoch: number;
  result_consumer: "ari-runtime-chat-v1" | "none" | "legacy-unscoped";
}

interface RuntimeTerminalCommitCandidateRow {
  session_id: string;
  generation: number;
  scheduler_lease_name: string;
  owner_id: string;
  scheduler_epoch: number;
  expected_session_version: number;
  expected_state: "starting" | "running" | "cancelling";
  next_state: "completed" | "failed" | "cancelled";
  exit_code: number;
  failure_code: string | null;
  failure_detail: string | null;
  last_output_sequence: number;
  output_checkpoint_sequence: number;
  output_checkpoint_hash: string | null;
  terminal_frame_sequence: number | null;
  terminal_frame_hash: string | null;
  final_response_json: string | null;
  reported_usage_json: string;
  payload_hash: string;
  commit_state: "pending" | "committed";
  committed_session_version: number | null;
  outbox_sequence: number | null;
}

const CONTROLLER_COLUMNS = `
  record_schema_version, session_id, generation, controller_id,
  broker_instance_id, broker_protocol_version, broker_abi,
  broker_build_hash, channel_binding_hash, broker_attestation_hash,
  entrypoint_bundle_id, entrypoint_bundle_hash, launch_identity_hash,
  owner_host_id, owner_host_creation_time, scheduler_lease_name,
  scheduler_epoch, root_pid, root_creation_time, state, arm_nonce_hash,
  durable_arm_proof_hash, recovery_owner_id,
  recovery_owner_creation_time, recovery_epoch, recovery_nonce_hash,
  recovery_claim_hash, recovery_claimed_at, proof_kind,
  proof_payload_hash, broker_proof_hash, controller_version,
  created_at, updated_at, armed_at, resumed_at, terminating_at, emptied_at
`;

/**
 * Detached schema-v5 journal API. Callers must not construct this class for a
 * production database until the v5 migration/rollback gate is connected.
 */
export class RuntimeControllerJournalV5 {
  constructor(private readonly database: Database.Database) {}

  arm(input: ArmRuntimeControllerInput): RuntimeControllerRecord {
    assertArmInput(input);
    return this.runTransaction(() => {
      this.assertFence(input);
      const inserted = this.database.prepare(
        `INSERT INTO runtime_controllers(
           record_schema_version, session_id, generation, controller_id,
           broker_instance_id, broker_protocol_version, broker_abi,
           broker_build_hash, channel_binding_hash, broker_attestation_hash,
           entrypoint_bundle_id, entrypoint_bundle_hash, launch_identity_hash,
           owner_host_id, owner_host_creation_time, scheduler_lease_name,
           scheduler_epoch, root_pid, root_creation_time, state,
           arm_nonce_hash, durable_arm_proof_hash, controller_version,
           created_at, updated_at, armed_at
         ) VALUES (
           1, ?, ?, ?, ?, 1, 'ari.windows-runtime-broker.v1',
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'armed-suspended',
           ?, ?, 1, ?, ?, ?
         )`,
      ).run(
        input.sessionId,
        input.generation,
        input.controllerId,
        input.brokerInstanceId,
        input.brokerBuildHash,
        input.channelBindingHash,
        input.brokerAttestationHash,
        input.entrypointBundleId,
        input.entrypointBundleHash,
        input.launchIdentityHash,
        input.hostId,
        input.hostCreationTime,
        input.schedulerLeaseName,
        input.schedulerEpoch,
        input.rootPid,
        input.rootCreationTime,
        input.armNonceHash,
        input.durableArmProofHash,
        input.timestamp,
        input.timestamp,
        input.timestamp,
      );
      if (inserted.changes !== 1) throw controllerConflict();
      this.appendEvent(input.sessionId, input.generation, 1, "armed-suspended", input.timestamp);
      return this.required(input.sessionId, input.generation);
    });
  }

  resume(input: RuntimeControllerTransitionInput): RuntimeControllerRecord {
    return this.transition(input, {
      expectedStates: ["armed-suspended"],
      nextState: "running",
      timestampColumn: "resumed_at",
    });
  }

  beginTermination(input: RuntimeControllerTransitionInput): RuntimeControllerRecord {
    return this.transition(input, {
      expectedStates: ["armed-suspended", "running"],
      nextState: "terminating",
      timestampColumn: "terminating_at",
    });
  }

  claimRecovery(input: ClaimRuntimeControllerRecoveryInput): RuntimeControllerRecord {
    assertTransitionInput(input);
    assertHash(input.recoveryNonceHash);
    assertHash(input.recoveryClaimHash);
    return this.runTransaction(() => {
      this.assertFence(input);
      const updated = this.database.prepare(
        `UPDATE runtime_controllers
         SET recovery_owner_id = ?, recovery_owner_creation_time = ?,
             recovery_epoch = ?, recovery_nonce_hash = ?,
             recovery_claim_hash = ?, recovery_claimed_at = ?,
             updated_at = ?, controller_version = controller_version + 1
         WHERE session_id = ? AND generation = ?
           AND controller_version = ? AND state <> 'empty'
           AND scheduler_lease_name = ?
           AND COALESCE(recovery_epoch, scheduler_epoch) < ?`,
      ).run(
        input.hostId,
        input.hostCreationTime,
        input.schedulerEpoch,
        input.recoveryNonceHash,
        input.recoveryClaimHash,
        input.timestamp,
        input.timestamp,
        input.sessionId,
        input.generation,
        input.expectedVersion,
        input.schedulerLeaseName,
        input.schedulerEpoch,
      );
      if (updated.changes !== 1) throw controllerConflict();
      const record = this.required(input.sessionId, input.generation);
      this.appendEvent(
        input.sessionId,
        input.generation,
        record.controllerVersion,
        record.state,
        input.timestamp,
        "runtime.controller.recovery-claimed",
      );
      return record;
    });
  }

  finalizeRuntimeAfterEmptyProof(
    input: EmptyRuntimeControllerInput,
  ): FinalizeRuntimeControllerResult {
    assertTransitionInput(input);
    assertProofKind(input.proofKind);
    assertHash(input.proofPayloadHash);
    assertHash(input.brokerProofHash);
    return this.runTransaction(() => {
      this.assertFence(input);
      const controller = this.required(input.sessionId, input.generation);
      assertActorFence(controller, input);
      if (controller.state === "empty") {
        return this.replayedFinalization(controller, input);
      }
      if (controller.controllerVersion !== input.expectedVersion) {
        throw controllerConflict();
      }

      const session = this.requiredTerminalSession(
        input.sessionId,
        input.generation,
      );
      if (!isActiveRuntimeState(session.state)) {
        throw new AgentHostIntegrityError(
          "The runtime controller has no active terminal session.",
        );
      }
      const commit = this.terminalCommit(input.sessionId);
      if (commit) this.assertTerminalCommit(commit, session, controller);
      const terminalState = commit?.next_state ?? "interrupted";
      const terminalEvidence = commit
        ? "sealed-commit" as const
        : "missing-terminal-commit" as const;
      const jobId = `runtime:${input.sessionId}`;
      const job = this.database.prepare(
        `SELECT state, job_type, recovery_policy, lease_owner_id, lease_epoch
         FROM queue_jobs WHERE job_id = ?`,
      ).get(jobId) as {
        state: string;
        job_type: string;
        recovery_policy: string;
        lease_owner_id: string | null;
        lease_epoch: number | null;
      } | undefined;
      if (
        !job ||
        job.state !== "running" ||
        job.job_type !== "runtime.session.start" ||
        job.recovery_policy !== "interrupt" ||
        job.lease_owner_id !== session.owner_id ||
        job.lease_epoch !== session.scheduler_epoch
      ) {
        throw new AgentHostConflictError(
          "The runtime controller terminal job fence changed.",
        );
      }

      const emptied = this.database.prepare(
        `UPDATE runtime_controllers
         SET state = 'empty', proof_kind = ?, proof_payload_hash = ?,
             broker_proof_hash = ?, emptied_at = ?, updated_at = ?,
             controller_version = controller_version + 1
         WHERE session_id = ? AND generation = ?
           AND controller_version = ? AND state <> 'empty'`,
      ).run(
        input.proofKind,
        input.proofPayloadHash,
        input.brokerProofHash,
        input.timestamp,
        input.timestamp,
        input.sessionId,
        input.generation,
        input.expectedVersion,
      );
      if (emptied.changes !== 1) throw controllerConflict();
      const controllerVersion = input.expectedVersion + 1;
      const controllerEvent = this.appendEvent(
        input.sessionId,
        input.generation,
        controllerVersion,
        "empty",
        input.timestamp,
      );

      const sessionVersion = session.version + 1;
      const failureCode = commit
        ? commit.failure_code
        : "runtime_terminal_commit_unavailable";
      const failureDetail = commit
        ? commit.failure_detail
        : "The runtime process tree is empty, but no authoritative terminal result could be committed.";
      const sessionUpdated = this.database.prepare(
        `UPDATE runtime_sessions
         SET state = ?, version = version + 1,
             exit_code = ?, failure_code = ?, failure_detail = ?,
             last_output_sequence = ?, output_checkpoint_sequence = ?,
             output_checkpoint_hash = ?, final_response_json = ?,
             reported_usage_json = ?, updated_at = ?,
             cancelled_at = CASE WHEN ? = 'cancelled'
               THEN COALESCE(cancelled_at, ?) ELSE cancelled_at END,
             interrupted_at = CASE WHEN ? = 'interrupted'
               THEN COALESCE(interrupted_at, ?) ELSE interrupted_at END,
             completed_at = COALESCE(completed_at, ?)
         WHERE session_id = ? AND generation = ? AND state = ?
           AND version = ? AND owner_id = ? AND scheduler_epoch = ?`,
      ).run(
        terminalState,
        commit?.exit_code ?? null,
        failureCode,
        failureDetail,
        commit?.last_output_sequence ?? 0,
        commit?.output_checkpoint_sequence ?? 0,
        commit?.output_checkpoint_hash ?? null,
        commit?.final_response_json ?? null,
        commit?.reported_usage_json ?? canonicalJson({}),
        input.timestamp,
        terminalState,
        input.timestamp,
        terminalState,
        input.timestamp,
        input.timestamp,
        input.sessionId,
        input.generation,
        session.state,
        session.version,
        session.owner_id,
        session.scheduler_epoch,
      );
      if (sessionUpdated.changes !== 1) throw controllerConflict();

      const jobState = terminalState === "interrupted" ? "failed" : terminalState;
      const jobUpdated = this.database.prepare(
        `UPDATE queue_jobs
         SET state = ?, lease_owner_id = NULL, lease_epoch = NULL,
             lease_expires_at_ms = NULL, updated_at = ?
         WHERE job_id = ? AND state = 'running'
           AND job_type = 'runtime.session.start'
           AND recovery_policy = 'interrupt'
           AND lease_owner_id = ? AND lease_epoch = ?`,
      ).run(
        jobState,
        input.timestamp,
        jobId,
        session.owner_id,
        session.scheduler_epoch,
      );
      if (jobUpdated.changes !== 1) throw controllerConflict();

      const terminalEvent = this.appendRuntimeTerminalEvent({
        sessionId: input.sessionId,
        generation: input.generation,
        sessionVersion,
        terminalState,
        exitCode: commit?.exit_code ?? null,
        failureCode,
        resultConsumer: session.result_consumer,
        timestamp: input.timestamp,
      });
      if (commit) {
        const committed = this.database.prepare(
          `UPDATE runtime_terminal_commits
           SET commit_state = 'committed', committed_session_version = ?,
               outbox_sequence = ?, committed_at = ?, updated_at = ?
           WHERE session_id = ? AND generation = ? AND payload_hash = ?
             AND commit_state = 'pending'`,
        ).run(
          sessionVersion,
          terminalEvent.sequence,
          input.timestamp,
          input.timestamp,
          input.sessionId,
          input.generation,
          commit.payload_hash,
        );
        if (committed.changes !== 1) throw controllerConflict();
      }
      return {
        sessionId: input.sessionId,
        generation: input.generation,
        controllerVersion,
        sessionVersion,
        terminalState,
        terminalEvidence,
        controllerOutboxSequence: controllerEvent.sequence,
        terminalOutboxSequence: terminalEvent.sequence,
        replayed: false,
      };
    });
  }

  get(sessionId: string, generation: number): RuntimeControllerRecord | undefined {
    assertSessionIdentity(sessionId, generation);
    const row = this.row(sessionId, generation);
    return row ? toRecord(row) : undefined;
  }

  listRecoveryCandidates(nowMs: number, limit = 25): RuntimeControllerRecord[] {
    assertNow(nowMs);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError("The runtime controller recovery limit is invalid.");
    }
    const rows = this.database.prepare(
      `SELECT c.*
       FROM runtime_controllers c
       LEFT JOIN scheduler_leases l
         ON l.lease_name = c.scheduler_lease_name
        AND l.owner_id = COALESCE(c.recovery_owner_id, c.owner_host_id)
        AND l.epoch = COALESCE(c.recovery_epoch, c.scheduler_epoch)
        AND l.expires_at_ms > ?
       WHERE c.state <> 'empty' AND l.lease_name IS NULL
       ORDER BY c.updated_at, c.session_id, c.generation
       LIMIT ?`,
    ).all(nowMs, limit) as RuntimeControllerRow[];
    return rows.map(toRecord);
  }

  private transition(
    input: RuntimeControllerTransitionInput,
    transition: {
      expectedStates: readonly RuntimeControllerState[];
      nextState: RuntimeControllerState;
      timestampColumn: "resumed_at" | "terminating_at";
    },
  ): RuntimeControllerRecord {
    assertTransitionInput(input);
    return this.runTransaction(() => {
      this.assertFence(input);
      const current = this.required(input.sessionId, input.generation);
      assertActorFence(current, input);
      if (!transition.expectedStates.includes(current.state)) {
        throw controllerConflict();
      }
      const updated = this.database.prepare(
        `UPDATE runtime_controllers
         SET state = ?, ${transition.timestampColumn} = ?, updated_at = ?,
             controller_version = controller_version + 1
         WHERE session_id = ? AND generation = ?
           AND controller_version = ? AND state = ?`,
      ).run(
        transition.nextState,
        input.timestamp,
        input.timestamp,
        input.sessionId,
        input.generation,
        input.expectedVersion,
        current.state,
      );
      if (updated.changes !== 1) throw controllerConflict();
      const record = this.required(input.sessionId, input.generation);
      this.appendEvent(input.sessionId, input.generation, record.controllerVersion, transition.nextState, input.timestamp);
      return record;
    });
  }

  private assertFence(fence: RuntimeControllerFence): void {
    const valid = this.database.prepare(
      `SELECT 1
       FROM scheduler_leases l
       JOIN host_instances h ON h.host_id = l.owner_id
       WHERE l.lease_name = ? AND l.owner_id = ? AND l.epoch = ?
         AND l.expires_at_ms > ? AND h.started_at = ?`,
    ).get(
      fence.schedulerLeaseName,
      fence.hostId,
      fence.schedulerEpoch,
      fence.nowMs,
      fence.hostCreationTime,
    );
    if (!valid) {
      throw new AgentHostConflictError(
        "The runtime controller scheduler fence is no longer valid.",
      );
    }
  }

  private appendEvent(
    sessionId: string,
    generation: number,
    controllerVersion: number,
    state: RuntimeControllerState,
    timestamp: string,
    eventType = `runtime.controller.${state}`,
  ): { eventId: string; sequence: number } {
    const eventId = sha256(canonicalJson({
      aggregateType: "runtime-controller",
      sessionId,
      generation,
      controllerVersion,
      eventType,
    }));
    const inserted = this.database.prepare(
      `INSERT INTO outbox_events(
         event_id, aggregate_type, aggregate_id, aggregate_version,
         event_type, payload_json, created_at
       ) VALUES (?, 'runtime-controller', ?, ?, ?, ?, ?)`,
    ).run(
      eventId,
      sessionId,
      controllerVersion,
      eventType,
      canonicalJson({
        schemaVersion: 1,
        sessionId,
        generation,
        controllerVersion,
        state,
      }),
      timestamp,
    );
    return { eventId, sequence: Number(inserted.lastInsertRowid) };
  }

  private appendRuntimeTerminalEvent(input: {
    sessionId: string;
    generation: number;
    sessionVersion: number;
    terminalState: "completed" | "failed" | "cancelled" | "interrupted";
    exitCode: number | null;
    failureCode: string | null;
    resultConsumer: RuntimeTerminalSessionRow["result_consumer"];
    timestamp: string;
  }): { eventId: string; sequence: number } {
    const eventType = `runtime.session.${input.terminalState}`;
    const eventId = sha256(canonicalJson({
      aggregateType: "runtime-session",
      sessionId: input.sessionId,
      aggregateVersion: input.sessionVersion,
      eventType,
    }));
    const inserted = this.database.prepare(
      `INSERT INTO outbox_events(
         event_id, aggregate_type, aggregate_id, aggregate_version,
         event_type, payload_json, created_at
       ) VALUES (?, 'runtime-session', ?, ?, ?, ?, ?)`,
    ).run(
      eventId,
      input.sessionId,
      input.sessionVersion,
      eventType,
      canonicalJson({
        sessionId: input.sessionId,
        state: input.terminalState,
        generation: input.generation,
        ...(input.exitCode !== null
          ? { exitCode: input.exitCode }
          : {}),
        ...(input.failureCode ? { failureCode: input.failureCode } : {}),
      }),
      input.timestamp,
    );
    const sequence = Number(inserted.lastInsertRowid);
    if (input.resultConsumer === "ari-runtime-chat-v1") {
      this.database.prepare(
        `INSERT INTO runtime_terminal_deliveries(
           consumer_id, outbox_sequence, event_id,
           aggregate_id, aggregate_version, state,
           attempt_count, next_attempt_at_ms,
           created_at, updated_at, version
         ) VALUES (
           'ari-runtime-chat-v1', ?, ?, ?, ?,
           'pending', 0, 0, ?, ?, 1
         )`,
      ).run(
        sequence,
        eventId,
        input.sessionId,
        input.sessionVersion,
        input.timestamp,
        input.timestamp,
      );
    }
    return { eventId, sequence };
  }

  private requiredTerminalSession(
    sessionId: string,
    generation: number,
  ): RuntimeTerminalSessionRow {
    const row = this.database.prepare(
      `SELECT session_id, generation, state, version, owner_id,
              scheduler_epoch, result_consumer
       FROM runtime_sessions WHERE session_id = ? AND generation = ?`,
    ).get(sessionId, generation) as RuntimeTerminalSessionRow | undefined;
    if (!row) throw controllerConflict();
    return row;
  }

  private terminalCommit(
    sessionId: string,
  ): RuntimeTerminalCommitCandidateRow | undefined {
    return this.database.prepare(
      `SELECT session_id, generation, scheduler_lease_name, owner_id,
              scheduler_epoch, expected_session_version, expected_state,
              next_state, exit_code, failure_code, failure_detail,
              last_output_sequence, output_checkpoint_sequence,
              output_checkpoint_hash, terminal_frame_sequence,
              terminal_frame_hash, final_response_json,
              reported_usage_json, payload_hash, commit_state,
              committed_session_version, outbox_sequence
       FROM runtime_terminal_commits WHERE session_id = ?`,
    ).get(sessionId) as RuntimeTerminalCommitCandidateRow | undefined;
  }

  private assertTerminalCommit(
    commit: RuntimeTerminalCommitCandidateRow,
    session: RuntimeTerminalSessionRow,
    controller: RuntimeControllerRecord,
  ): void {
    if (
      commit.commit_state !== "pending" ||
      commit.session_id !== session.session_id ||
      commit.generation !== session.generation ||
      commit.scheduler_lease_name !== controller.schedulerLeaseName ||
      commit.owner_id !== session.owner_id ||
      commit.scheduler_epoch !== session.scheduler_epoch ||
      commit.expected_session_version !== session.version ||
      commit.expected_state !== session.state ||
      commit.output_checkpoint_sequence !== commit.last_output_sequence ||
      !SHA256.test(commit.payload_hash) ||
      (commit.output_checkpoint_hash !== null &&
        !SHA256.test(commit.output_checkpoint_hash))
    ) {
      throw new AgentHostIntegrityError(
        "The sealed runtime terminal result does not match its controller fence.",
      );
    }
    this.assertTerminalCommitPayload(commit);
  }

  private assertTerminalCommitPayload(
    commit: RuntimeTerminalCommitCandidateRow,
  ): void {
    let finalResponse: unknown;
    let reportedUsage: unknown;
    try {
      finalResponse = commit.final_response_json === null
        ? undefined
        : JSON.parse(commit.final_response_json);
      reportedUsage = JSON.parse(commit.reported_usage_json);
    } catch {
      throw new AgentHostIntegrityError(
        "The sealed runtime terminal result is not valid JSON.",
      );
    }
    const candidate = {
      sessionId: commit.session_id,
      generation: commit.generation,
      schedulerLeaseName: commit.scheduler_lease_name,
      ownerId: commit.owner_id,
      schedulerEpoch: commit.scheduler_epoch,
      expectedVersion: commit.expected_session_version,
      expectedState: commit.expected_state,
      nextState: commit.next_state,
      exitCode: commit.exit_code,
      ...(commit.failure_code ? { failureCode: commit.failure_code } : {}),
      ...(commit.failure_detail
        ? { sanitizedFailureDetail: commit.failure_detail }
        : {}),
      lastOutputSequence: commit.last_output_sequence,
      outputCheckpoint: {
        sequence: commit.output_checkpoint_sequence,
        ...(commit.output_checkpoint_hash
          ? { hash: commit.output_checkpoint_hash }
          : {}),
      },
      ...(commit.terminal_frame_sequence !== null
        ? { terminalFrameSequence: commit.terminal_frame_sequence }
        : {}),
      ...(commit.terminal_frame_hash
        ? { terminalFrameHash: commit.terminal_frame_hash }
        : {}),
      ...(finalResponse !== undefined
        ? { sanitizedFinalResponse: finalResponse }
        : {}),
      sanitizedReportedUsage: reportedUsage,
    };
    if (payloadHash(candidate) !== commit.payload_hash) {
      throw new AgentHostIntegrityError(
        "The sealed runtime terminal result failed its integrity check.",
      );
    }
  }

  private replayedFinalization(
    controller: RuntimeControllerRecord,
    input: EmptyRuntimeControllerInput,
  ): FinalizeRuntimeControllerResult {
    if (
      controller.proofKind !== input.proofKind ||
      controller.proofPayloadHash !== input.proofPayloadHash ||
      controller.brokerProofHash !== input.brokerProofHash ||
      controller.controllerVersion !== input.expectedVersion + 1
    ) {
      throw controllerConflict();
    }
    const session = this.requiredTerminalSession(input.sessionId, input.generation);
    if (!isTerminalRuntimeState(session.state)) throw controllerConflict();
    const terminalEvent = this.database.prepare(
      `SELECT sequence
       FROM outbox_events
       WHERE aggregate_type = 'runtime-session' AND aggregate_id = ?
         AND aggregate_version = ? AND event_type = ?`,
    ).get(
      input.sessionId,
      session.version,
      `runtime.session.${session.state}`,
    ) as { sequence: number } | undefined;
    const controllerEvent = this.database.prepare(
      `SELECT sequence
       FROM outbox_events
       WHERE aggregate_type = 'runtime-controller' AND aggregate_id = ?
         AND aggregate_version = ? AND event_type = 'runtime.controller.empty'`,
    ).get(input.sessionId, controller.controllerVersion) as
      | { sequence: number }
      | undefined;
    if (!terminalEvent || !controllerEvent) {
      throw new AgentHostIntegrityError(
        "The finalized runtime controller lost its durable outbox evidence.",
      );
    }
    const commit = this.terminalCommit(input.sessionId);
    if (commit) {
      if (
        commit.commit_state !== "committed" ||
        commit.session_id !== session.session_id ||
        commit.generation !== session.generation ||
        commit.next_state !== session.state ||
        commit.committed_session_version !== session.version ||
        commit.outbox_sequence !== terminalEvent.sequence
      ) {
        throw new AgentHostIntegrityError(
          "The committed runtime terminal result lost its replay fence.",
        );
      }
      this.assertTerminalCommitPayload(commit);
    }
    return {
      sessionId: input.sessionId,
      generation: input.generation,
      controllerVersion: controller.controllerVersion,
      sessionVersion: session.version,
      terminalState: session.state,
      terminalEvidence: commit
        ? "sealed-commit"
        : "missing-terminal-commit",
      controllerOutboxSequence: controllerEvent.sequence,
      terminalOutboxSequence: terminalEvent.sequence,
      replayed: true,
    };
  }

  private required(sessionId: string, generation: number): RuntimeControllerRecord {
    const row = this.row(sessionId, generation);
    if (!row) throw controllerConflict();
    return toRecord(row);
  }

  private row(sessionId: string, generation: number): RuntimeControllerRow | undefined {
    return this.database.prepare(
      `SELECT ${CONTROLLER_COLUMNS}
       FROM runtime_controllers WHERE session_id = ? AND generation = ?`,
    ).get(sessionId, generation) as RuntimeControllerRow | undefined;
  }

  private runTransaction<T>(operation: () => T): T {
    try {
      return this.database.transaction(operation).immediate();
    } catch (error) {
      if (error instanceof AgentHostError || error instanceof TypeError) throw error;
      throw new AgentHostIntegrityError(
        "The runtime controller transaction failed.",
      );
    }
  }
}

function assertArmInput(input: ArmRuntimeControllerInput): void {
  assertTransitionBase(input);
  assertCapabilityId(input.controllerId);
  assertCapabilityId(input.brokerInstanceId);
  if (input.brokerProtocolVersion !== 1 || input.brokerAbi !== "ari.windows-runtime-broker.v1") {
    throw new TypeError("The runtime controller Broker contract is invalid.");
  }
  assertHash(input.brokerBuildHash);
  assertHash(input.channelBindingHash);
  assertHash(input.brokerAttestationHash);
  assertSafeId(input.entrypointBundleId);
  assertHash(input.entrypointBundleHash);
  assertHash(input.launchIdentityHash);
  if (!Number.isSafeInteger(input.rootPid) || input.rootPid < 1 || input.rootPid > MAX_WINDOWS_PID) {
    throw new TypeError("The runtime controller root identity is invalid.");
  }
  assertWindowsFileTime(input.rootCreationTime);
  assertHash(input.armNonceHash);
  assertHash(input.durableArmProofHash);
}

function assertTransitionInput(input: RuntimeControllerTransitionInput): void {
  assertTransitionBase(input);
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw new TypeError("The runtime controller CAS version is invalid.");
  }
}

function assertTransitionBase(input: RuntimeControllerTransitionInput | ArmRuntimeControllerInput): void {
  assertSessionIdentity(input.sessionId, input.generation);
  assertSafeId(input.hostId);
  assertTimestamp(input.hostCreationTime);
  assertSafeId(input.schedulerLeaseName);
  if (!Number.isSafeInteger(input.schedulerEpoch) || input.schedulerEpoch < 1) {
    throw new TypeError("The runtime controller scheduler epoch is invalid.");
  }
  assertNow(input.nowMs);
  assertTimestamp(input.timestamp);
}

function assertSessionIdentity(sessionId: string, generation: number): void {
  assertSafeId(sessionId);
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new TypeError("The runtime controller generation is invalid.");
  }
}

function assertActorFence(record: RuntimeControllerRecord, fence: RuntimeControllerFence): void {
  const expectedHostId = record.recoveryOwnerId ?? record.ownerHostId;
  const expectedCreationTime = record.recoveryOwnerCreationTime ?? record.ownerHostCreationTime;
  const expectedEpoch = record.recoveryEpoch ?? record.schedulerEpoch;
  if (
    fence.hostId !== expectedHostId ||
    fence.hostCreationTime !== expectedCreationTime ||
    fence.schedulerLeaseName !== record.schedulerLeaseName ||
    fence.schedulerEpoch !== expectedEpoch
  ) {
    throw controllerConflict();
  }
}

function assertSafeId(value: string): void {
  if (typeof value !== "string" || value.length < 1 || value.length > 160 || !SAFE_ID.test(value)) {
    throw new TypeError("The runtime controller identifier is invalid.");
  }
}

function assertCapabilityId(value: string): void {
  if (typeof value !== "string" || value.length < 32 || value.length > 160 || !CAPABILITY_ID.test(value)) {
    throw new TypeError("The runtime controller capability identifier is invalid.");
  }
}

function assertHash(value: string): void {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw new TypeError("The runtime controller hash is invalid.");
  }
}

function assertTimestamp(value: string): void {
  const timestamp = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value) {
    throw new TypeError("The runtime controller timestamp is invalid.");
  }
}

function assertWindowsFileTime(value: string): void {
  if (
    typeof value !== "string" ||
    !WINDOWS_FILETIME.test(value) ||
    BigInt(value) > MAX_WINDOWS_FILETIME
  ) {
    throw new TypeError(
      "The runtime controller root creation FILETIME is invalid.",
    );
  }
}

function assertNow(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("The runtime controller clock is invalid.");
  }
}

function assertProofKind(value: string): asserts value is RuntimeControllerProofKind {
  if (value !== "windows-job-empty-v1" && value !== "fake-controller-empty-v1") {
    throw new TypeError("The runtime controller empty proof kind is invalid.");
  }
}

function isActiveRuntimeState(
  state: RuntimeTerminalSessionRow["state"],
): state is "starting" | "running" | "cancelling" {
  return state === "starting" || state === "running" || state === "cancelling";
}

function isTerminalRuntimeState(
  state: RuntimeTerminalSessionRow["state"],
): state is "completed" | "failed" | "cancelled" | "interrupted" {
  return state === "completed" || state === "failed" || state === "cancelled" || state === "interrupted";
}

function controllerConflict(): AgentHostConflictError {
  return new AgentHostConflictError("The runtime controller state changed.");
}

function toRecord(row: RuntimeControllerRow): RuntimeControllerRecord {
  return {
    recordSchemaVersion: row.record_schema_version,
    sessionId: row.session_id,
    generation: row.generation,
    controllerId: row.controller_id,
    brokerInstanceId: row.broker_instance_id,
    brokerProtocolVersion: row.broker_protocol_version,
    brokerAbi: row.broker_abi,
    brokerBuildHash: row.broker_build_hash,
    channelBindingHash: row.channel_binding_hash,
    brokerAttestationHash: row.broker_attestation_hash,
    entrypointBundleId: row.entrypoint_bundle_id,
    entrypointBundleHash: row.entrypoint_bundle_hash,
    launchIdentityHash: row.launch_identity_hash,
    ownerHostId: row.owner_host_id,
    ownerHostCreationTime: row.owner_host_creation_time,
    schedulerLeaseName: row.scheduler_lease_name,
    schedulerEpoch: row.scheduler_epoch,
    rootPid: row.root_pid,
    rootCreationTime: row.root_creation_time,
    state: row.state,
    armNonceHash: row.arm_nonce_hash,
    durableArmProofHash: row.durable_arm_proof_hash,
    ...(row.recovery_owner_id !== null ? { recoveryOwnerId: row.recovery_owner_id } : {}),
    ...(row.recovery_owner_creation_time !== null
      ? { recoveryOwnerCreationTime: row.recovery_owner_creation_time }
      : {}),
    ...(row.recovery_epoch !== null ? { recoveryEpoch: row.recovery_epoch } : {}),
    ...(row.recovery_nonce_hash !== null ? { recoveryNonceHash: row.recovery_nonce_hash } : {}),
    ...(row.recovery_claim_hash !== null ? { recoveryClaimHash: row.recovery_claim_hash } : {}),
    ...(row.recovery_claimed_at !== null ? { recoveryClaimedAt: row.recovery_claimed_at } : {}),
    ...(row.proof_kind !== null ? { proofKind: row.proof_kind } : {}),
    ...(row.proof_payload_hash !== null ? { proofPayloadHash: row.proof_payload_hash } : {}),
    ...(row.broker_proof_hash !== null ? { brokerProofHash: row.broker_proof_hash } : {}),
    controllerVersion: row.controller_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    armedAt: row.armed_at,
    ...(row.resumed_at !== null ? { resumedAt: row.resumed_at } : {}),
    ...(row.terminating_at !== null ? { terminatingAt: row.terminating_at } : {}),
    ...(row.emptied_at !== null ? { emptiedAt: row.emptied_at } : {}),
  };
}
