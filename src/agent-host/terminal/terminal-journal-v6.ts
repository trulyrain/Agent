import Database from "better-sqlite3";

import { canonicalJson, payloadHash, sha256 } from "../canonical";
import {
  AgentHostConflictError,
  AgentHostError,
  AgentHostIntegrityError,
} from "../errors";
import {
  TERMINAL_SESSION_PROTOCOL_VERSION,
  type TerminalDimensions,
  type TerminalExitMetadata,
  type TerminalSessionCreateParams,
  type TerminalSessionRecord,
  type TerminalSessionResizeParams,
  type TerminalSessionSignalParams,
  type TerminalSessionTerminateParams,
  type TerminalSessionTransientInputParams,
  terminalSessionCreateParamsSchema,
  terminalSessionRecordSchema,
  terminalSessionResizeParamsSchema,
  terminalSessionSignalParamsSchema,
  terminalSessionTerminateParamsSchema,
  terminalSessionTransientInputParamsSchema,
} from "./terminal-protocol";

const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const CONTROLLER_ID = /^[A-Za-z0-9_-]{32,160}$/;
const ROOT_CREATION_TIME = /^[1-9][0-9]{0,19}$/;
const RESULT_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface TerminalJournalFence {
  hostId: string;
  hostCreationTime: string;
  schedulerLeaseName: string;
  schedulerEpoch: number;
  nowMs: number;
}

export interface CreateTerminalSessionInput
  extends TerminalJournalFence,
    TerminalSessionCreateParams {
  timestamp: string;
}

export interface MarkTerminalRunningInput extends TerminalJournalFence {
  terminalSessionId: string;
  generation: number;
  expectedVersion: number;
  controllerId: string;
  rootPid: number;
  rootCreationTime: string;
  timestamp: string;
}

export interface TransitionTerminalSessionInput
  extends TerminalJournalFence {
  terminalSessionId: string;
  generation: number;
  expectedVersion: number;
  timestamp: string;
}

export interface CompleteTerminalSessionInput
  extends TransitionTerminalSessionInput {
  terminal: TerminalExitMetadata;
}

export interface CommitTerminalOutputCheckpointInput
  extends TerminalJournalFence {
  terminalSessionId: string;
  generation: number;
  expectedVersion: number;
  expectedNextOutputSequence: number;
  sequence: number;
  byteCount: number;
  frameCount: number;
  logReferenceHash: string;
  chainHash: string;
  timestamp: string;
}

export interface SettleTerminalCommandInput extends TerminalJournalFence {
  commandId: string;
  expectedVersion: number;
  state: "applied" | "rejected";
  resultCode: string;
  inputReceipt?: {
    acceptedBytes: number;
    inputSha256: string;
  };
  dimensions?: TerminalDimensions;
  timestamp: string;
}

export interface TerminalOutputCheckpointRecord {
  terminalSessionId: string;
  generation: number;
  sequence: number;
  byteCount: number;
  frameCount: number;
  logReferenceHash: string;
  chainHash: string;
  createdAt: string;
}

export type TerminalCommandType =
  | "input"
  | "resize"
  | "signal"
  | "terminate";

export interface TerminalCommandRecord {
  recordSchemaVersion: 1;
  commandId: string;
  terminalSessionId: string;
  generation: number;
  commandType: TerminalCommandType;
  idempotencyKeyHash: string;
  requestHash: string;
  transientInputHash?: string;
  transientInputByteCount?: number;
  state: "reserved" | "applied" | "rejected";
  resultCode?: string;
  commandVersion: number;
  createdAt: string;
  updatedAt: string;
  appliedAt?: string;
}

export interface TerminalCommandReservation {
  replayed: boolean;
  command: TerminalCommandRecord;
}

export interface TerminalSessionSnapshot {
  session: TerminalSessionRecord;
  sessionVersion: number;
}

interface TerminalSessionRow {
  record_schema_version: 1;
  terminal_session_id: string;
  project_id: string;
  workspace_binding_id: string;
  workspace_binding_revision: number;
  agent_session_id: string | null;
  shell_profile_id: string;
  relative_cwd: string;
  columns_count: number;
  rows_count: number;
  generation: number;
  state: TerminalSessionRecord["state"];
  session_version: number;
  next_output_sequence: number;
  last_checkpoint_sequence: number;
  create_idempotency_key_hash: string;
  create_request_hash: string;
  owner_host_id: string;
  owner_host_creation_time: string;
  scheduler_epoch: number;
  controller_id: string | null;
  root_pid: number | null;
  root_creation_time: string | null;
  terminal_kind: TerminalExitMetadata["kind"] | null;
  exit_code: number | null;
  failure_code: string | null;
  created_at: string;
  updated_at: string;
  last_attached_at: string | null;
  last_output_at: string | null;
  started_at: string | null;
  terminating_at: string | null;
  terminal_at: string | null;
}

interface TerminalCommandRow {
  record_schema_version: 1;
  command_id: string;
  terminal_session_id: string;
  generation: number;
  command_type: TerminalCommandType;
  idempotency_key_hash: string;
  request_hash: string;
  transient_input_hash: string | null;
  transient_input_byte_count: number | null;
  state: TerminalCommandRecord["state"];
  result_code: string | null;
  command_version: number;
  created_at: string;
  updated_at: string;
  applied_at: string | null;
}

interface TerminalCheckpointRow {
  terminal_session_id: string;
  generation: number;
  sequence: number;
  byte_count: number;
  frame_count: number;
  log_reference_hash: string;
  chain_hash: string;
  created_at: string;
}

const SESSION_COLUMNS = `
  record_schema_version, terminal_session_id, project_id,
  workspace_binding_id, workspace_binding_revision, agent_session_id,
  shell_profile_id, relative_cwd,
  columns_count, rows_count, generation, state, session_version,
  next_output_sequence, last_checkpoint_sequence,
  create_idempotency_key_hash, create_request_hash,
  owner_host_id, owner_host_creation_time, scheduler_epoch,
  controller_id, root_pid, root_creation_time, terminal_kind, exit_code,
  failure_code, created_at, updated_at, last_attached_at, last_output_at,
  started_at, terminating_at, terminal_at
`;

const COMMAND_COLUMNS = `
  record_schema_version, command_id, terminal_session_id, generation,
  command_type, idempotency_key_hash, request_hash, transient_input_hash,
  transient_input_byte_count, state, result_code, command_version,
  created_at, updated_at, applied_at
`;

/**
 * Detached schema-v6 terminal journal. It deliberately accepts an injected
 * sole-writer connection so production startup can remain on schema v5 until
 * the complete Host RPC and Web slice passes its activation gate.
 */
export class TerminalSessionJournalV6 {
  constructor(private readonly database: Database.Database) {}

  create(input: CreateTerminalSessionInput): {
    created: boolean;
    session: TerminalSessionRecord;
  } {
    const params = parseCreateParams(input);
    assertFenceInput(input);
    assertTimestamp(input.timestamp);
    const idempotencyKeyHash = sha256(params.idempotencyKey);
    const requestHash = createRequestHash(params);

    return this.runTransaction(() => {
      this.assertFence(input);
      const existing = this.row(params.terminalSessionId);
      if (existing) {
        if (
          existing.create_idempotency_key_hash !== idempotencyKeyHash ||
          existing.create_request_hash !== requestHash
        ) {
          throw terminalConflict();
        }
        return { created: false, session: toSessionRecord(existing) };
      }
      this.database
        .prepare(
          `INSERT INTO terminal_sessions(
             record_schema_version, terminal_session_id, project_id,
             workspace_binding_id, workspace_binding_revision,
             agent_session_id, shell_profile_id, relative_cwd, columns_count,
             rows_count, generation, state,
             session_version, next_output_sequence,
             last_checkpoint_sequence, create_idempotency_key_hash,
             create_request_hash, owner_host_id, owner_host_creation_time,
             scheduler_epoch, created_at, updated_at
           ) VALUES (
             1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'starting', 1, 1, 0,
             ?, ?, ?, ?, ?, ?, ?
           )`,
        )
        .run(
          params.terminalSessionId,
          params.projectId,
          params.workspaceBindingId,
          params.workspaceBindingRevision,
          params.agentSessionId ?? null,
          params.shellProfileId,
          params.relativeCwd,
          params.dimensions.columns,
          params.dimensions.rows,
          idempotencyKeyHash,
          requestHash,
          input.hostId,
          input.hostCreationTime,
          input.schedulerEpoch,
          input.timestamp,
          input.timestamp,
        );
      const session = this.required(params.terminalSessionId);
      this.appendSessionEvent(session, "terminal.session.created");
      return { created: true, session: toSessionRecord(session) };
    });
  }

  get(terminalSessionId: string): TerminalSessionRecord | undefined {
    assertSafeId(terminalSessionId, "terminal session id");
    const row = this.row(terminalSessionId);
    return row ? toSessionRecord(row) : undefined;
  }

  getSnapshot(
    terminalSessionId: string,
  ): TerminalSessionSnapshot | undefined {
    assertSafeId(terminalSessionId, "terminal session id");
    const row = this.row(terminalSessionId);
    return row
      ? {
          session: toSessionRecord(row),
          sessionVersion: row.session_version,
        }
      : undefined;
  }

  listByProject(projectId: string, limit = 100): TerminalSessionRecord[] {
    assertSafeId(projectId, "project id");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new TypeError("Terminal session list limit is invalid.");
    }
    return (
      this.database
        .prepare(
          `SELECT ${SESSION_COLUMNS}
           FROM terminal_sessions
           WHERE project_id = ?
           ORDER BY created_at DESC, terminal_session_id
           LIMIT ?`,
        )
        .all(projectId, limit) as TerminalSessionRow[]
    ).map(toSessionRecord);
  }

  markRunning(input: MarkTerminalRunningInput): TerminalSessionRecord {
    assertTransitionInput(input);
    if (
      !CONTROLLER_ID.test(input.controllerId) ||
      !Number.isSafeInteger(input.rootPid) ||
      input.rootPid < 1 ||
      input.rootPid > 4_294_967_295 ||
      !ROOT_CREATION_TIME.test(input.rootCreationTime)
    ) {
      throw new TypeError("Terminal controller identity is invalid.");
    }
    return this.runTransaction(() => {
      this.assertFence(input);
      const current = this.required(input.terminalSessionId);
      this.assertOwnedFence(current, input);
      if (
        current.generation !== input.generation ||
        current.state !== "starting"
      ) {
        throw terminalConflict();
      }
      const update = this.database
        .prepare(
          `UPDATE terminal_sessions
           SET state = 'running', controller_id = ?, root_pid = ?,
               root_creation_time = ?, started_at = ?, updated_at = ?,
               session_version = session_version + 1
           WHERE terminal_session_id = ? AND generation = ?
             AND session_version = ? AND state = 'starting'`,
        )
        .run(
          input.controllerId,
          input.rootPid,
          input.rootCreationTime,
          input.timestamp,
          input.timestamp,
          input.terminalSessionId,
          input.generation,
          input.expectedVersion,
        );
      if (update.changes !== 1) throw terminalConflict();
      const session = this.required(input.terminalSessionId);
      this.appendSessionEvent(session, "terminal.session.running");
      return toSessionRecord(session);
    });
  }

  markTerminating(
    input: TransitionTerminalSessionInput,
  ): TerminalSessionRecord {
    assertTransitionInput(input);
    return this.runTransaction(() => {
      this.assertFence(input);
      const current = this.required(input.terminalSessionId);
      this.assertOwnedFence(current, input);
      if (
        current.generation !== input.generation ||
        current.state !== "running"
      ) {
        throw terminalConflict();
      }
      const update = this.database
        .prepare(
          `UPDATE terminal_sessions
           SET state = 'terminating', terminating_at = ?, updated_at = ?,
               session_version = session_version + 1
           WHERE terminal_session_id = ? AND generation = ?
             AND session_version = ? AND state = 'running'`,
        )
        .run(
          input.timestamp,
          input.timestamp,
          input.terminalSessionId,
          input.generation,
          input.expectedVersion,
        );
      if (update.changes !== 1) throw terminalConflict();
      const session = this.required(input.terminalSessionId);
      this.appendSessionEvent(session, "terminal.session.terminating");
      return toSessionRecord(session);
    });
  }

  complete(input: CompleteTerminalSessionInput): TerminalSessionRecord {
    assertTransitionInput(input);
    assertTerminalMetadata(input.terminal);
    return this.runTransaction(() => {
      this.assertFence(input);
      const current = this.required(input.terminalSessionId);
      this.assertOwnedFence(current, input);
      if (
        current.generation !== input.generation ||
        !["starting", "running", "terminating"].includes(current.state)
      ) {
        throw terminalConflict();
      }
      const update = this.database
        .prepare(
          `UPDATE terminal_sessions
           SET state = ?, terminal_kind = ?, exit_code = ?,
               failure_code = ?, terminal_at = ?, updated_at = ?,
               session_version = session_version + 1
           WHERE terminal_session_id = ? AND generation = ?
             AND session_version = ? AND state = ?`,
        )
        .run(
          input.terminal.kind,
          input.terminal.kind,
          input.terminal.kind === "exited"
            ? input.terminal.exitCode
            : input.terminal.kind === "failed"
              ? (input.terminal.exitCode ?? null)
              : null,
          input.terminal.kind === "exited"
            ? null
            : input.terminal.failureCode,
          input.terminal.occurredAt,
          input.timestamp,
          input.terminalSessionId,
          input.generation,
          input.expectedVersion,
          current.state,
        );
      if (update.changes !== 1) throw terminalConflict();
      const session = this.required(input.terminalSessionId);
      this.appendSessionEvent(
        session,
        `terminal.session.${input.terminal.kind}`,
      );
      return toSessionRecord(session);
    });
  }

  markHistoryOnly(
    input: TransitionTerminalSessionInput,
  ): TerminalSessionRecord {
    assertTransitionInput(input);
    return this.runTransaction(() => {
      this.assertFence(input);
      const current = this.required(input.terminalSessionId);
      if (
        current.generation !== input.generation ||
        !["exited", "failed", "interrupted"].includes(current.state)
      ) {
        throw terminalConflict();
      }
      const update = this.database
        .prepare(
          `UPDATE terminal_sessions
           SET state = 'history-only', updated_at = ?,
               session_version = session_version + 1
           WHERE terminal_session_id = ? AND generation = ?
             AND session_version = ? AND state = ?`,
        )
        .run(
          input.timestamp,
          input.terminalSessionId,
          input.generation,
          input.expectedVersion,
          current.state,
        );
      if (update.changes !== 1) throw terminalConflict();
      const session = this.required(input.terminalSessionId);
      this.appendSessionEvent(session, "terminal.session.history-only");
      return toSessionRecord(session);
    });
  }

  markAttached(input: TransitionTerminalSessionInput): TerminalSessionRecord {
    assertTransitionInput(input);
    return this.runTransaction(() => {
      this.assertFence(input);
      const current = this.required(input.terminalSessionId);
      if (
        current.generation !== input.generation ||
        current.session_version !== input.expectedVersion
      ) {
        throw terminalConflict();
      }
      const update = this.database
        .prepare(
          `UPDATE terminal_sessions
           SET last_attached_at = ?, updated_at = ?,
               session_version = session_version + 1
           WHERE terminal_session_id = ? AND generation = ?
             AND session_version = ?`,
        )
        .run(
          input.timestamp,
          input.timestamp,
          input.terminalSessionId,
          input.generation,
          input.expectedVersion,
        );
      if (update.changes !== 1) throw terminalConflict();
      return toSessionRecord(this.required(input.terminalSessionId));
    });
  }

  commitOutputCheckpoint(
    input: CommitTerminalOutputCheckpointInput,
  ): {
    replayed: boolean;
    session: TerminalSessionRecord;
    checkpoint: TerminalOutputCheckpointRecord;
  } {
    assertCheckpointInput(input);
    return this.runTransaction(() => {
      this.assertFence(input);
      const current = this.required(input.terminalSessionId);
      this.assertOwnedFence(current, input);
      if (current.generation !== input.generation) throw terminalConflict();
      const existing = this.checkpoint(
        input.terminalSessionId,
        input.generation,
        input.sequence,
      );
      if (existing) {
        if (!matchesCheckpoint(existing, input)) throw terminalConflict();
        return {
          replayed: true,
          session: toSessionRecord(current),
          checkpoint: toCheckpointRecord(existing),
        };
      }
      if (
        current.session_version !== input.expectedVersion ||
        current.next_output_sequence !== input.expectedNextOutputSequence ||
        input.sequence < input.expectedNextOutputSequence
      ) {
        throw terminalConflict();
      }
      const update = this.database
        .prepare(
          `UPDATE terminal_sessions
           SET next_output_sequence = ?, last_checkpoint_sequence = ?,
               last_output_at = ?, updated_at = ?,
               session_version = session_version + 1
           WHERE terminal_session_id = ? AND generation = ?
             AND session_version = ? AND next_output_sequence = ?`,
        )
        .run(
          input.sequence + 1,
          input.sequence,
          input.timestamp,
          input.timestamp,
          input.terminalSessionId,
          input.generation,
          input.expectedVersion,
          input.expectedNextOutputSequence,
        );
      if (update.changes !== 1) throw terminalConflict();
      this.database
        .prepare(
          `INSERT INTO terminal_output_checkpoints(
             record_schema_version, terminal_session_id, generation,
             sequence, byte_count, frame_count, log_reference_hash,
             chain_hash, created_at
           ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.terminalSessionId,
          input.generation,
          input.sequence,
          input.byteCount,
          input.frameCount,
          input.logReferenceHash,
          input.chainHash,
          input.timestamp,
        );
      const checkpoint = this.checkpoint(
        input.terminalSessionId,
        input.generation,
        input.sequence,
      );
      if (!checkpoint) {
        throw new AgentHostIntegrityError(
          "The terminal output checkpoint disappeared after commit.",
        );
      }
      return {
        replayed: false,
        session: toSessionRecord(this.required(input.terminalSessionId)),
        checkpoint: toCheckpointRecord(checkpoint),
      };
    });
  }

  reserveInput(
    paramsValue: TerminalSessionTransientInputParams,
    fence: TerminalJournalFence,
    timestamp: string,
  ): TerminalCommandReservation {
    const params = terminalSessionTransientInputParamsSchema.parse(paramsValue);
    const bytes = Buffer.from(params.data, "utf8");
    const inputHash = sha256(params.data);
    return this.reserveCommand({
      params,
      fence,
      timestamp,
      commandType: "input",
      requestHash: payloadHash({
        protocolVersion: params.protocolVersion,
        terminalSessionId: params.terminalSessionId,
        generation: params.generation,
        inputSequence: params.inputSequence,
        inputHash,
        byteCount: bytes.byteLength,
      }),
      transientInputHash: inputHash,
      transientInputByteCount: bytes.byteLength,
    });
  }

  reserveResize(
    paramsValue: TerminalSessionResizeParams,
    fence: TerminalJournalFence,
    timestamp: string,
  ): TerminalCommandReservation {
    const params = terminalSessionResizeParamsSchema.parse(paramsValue);
    return this.reserveCommand({
      params,
      fence,
      timestamp,
      commandType: "resize",
      requestHash: payloadHash({
        protocolVersion: params.protocolVersion,
        terminalSessionId: params.terminalSessionId,
        generation: params.generation,
        dimensions: params.dimensions,
      }),
    });
  }

  reserveSignal(
    paramsValue: TerminalSessionSignalParams,
    fence: TerminalJournalFence,
    timestamp: string,
  ): TerminalCommandReservation {
    const params = terminalSessionSignalParamsSchema.parse(paramsValue);
    return this.reserveCommand({
      params,
      fence,
      timestamp,
      commandType: "signal",
      requestHash: payloadHash({
        protocolVersion: params.protocolVersion,
        terminalSessionId: params.terminalSessionId,
        generation: params.generation,
        signal: params.signal,
      }),
    });
  }

  reserveTerminate(
    paramsValue: TerminalSessionTerminateParams,
    fence: TerminalJournalFence,
    timestamp: string,
  ): TerminalCommandReservation {
    const params = terminalSessionTerminateParamsSchema.parse(paramsValue);
    return this.reserveCommand({
      params,
      fence,
      timestamp,
      commandType: "terminate",
      requestHash: payloadHash({
        protocolVersion: params.protocolVersion,
        terminalSessionId: params.terminalSessionId,
        generation: params.generation,
        reason: params.reason,
      }),
    });
  }

  settleCommand(input: SettleTerminalCommandInput): TerminalCommandRecord {
    assertFenceInput(input);
    assertSafeId(input.commandId, "terminal command id");
    assertPositiveInteger(input.expectedVersion, "terminal command version");
    assertTimestamp(input.timestamp);
    if (
      input.resultCode.length > 160 ||
      !RESULT_CODE.test(input.resultCode)
    ) {
      throw new TypeError("Terminal command result code is invalid.");
    }
    return this.runTransaction(() => {
      this.assertFence(input);
      const current = this.requiredCommand(input.commandId);
      assertCommandSettlementEvidence(current, input);
      if (
        current.state === input.state &&
        current.result_code === input.resultCode &&
        current.command_version === input.expectedVersion + 1
      ) {
        return toCommandRecord(current);
      }
      if (current.state !== "reserved") throw terminalConflict();
      const session = this.required(current.terminal_session_id);
      this.assertOwnedFence(session, input);
      if (
        current.command_type === "resize" &&
        input.state === "applied" &&
        input.dimensions
      ) {
        const updateSession = this.database
          .prepare(
            `UPDATE terminal_sessions
             SET columns_count = ?, rows_count = ?, updated_at = ?,
                 session_version = session_version + 1
             WHERE terminal_session_id = ? AND generation = ?
               AND session_version = ? AND state = 'running'`,
          )
          .run(
            input.dimensions.columns,
            input.dimensions.rows,
            input.timestamp,
            session.terminal_session_id,
            session.generation,
            session.session_version,
          );
        if (updateSession.changes !== 1) throw terminalConflict();
      }
      const update = this.database
        .prepare(
          `UPDATE terminal_commands
           SET state = ?, result_code = ?, applied_at = ?, updated_at = ?,
               command_version = command_version + 1
           WHERE command_id = ? AND command_version = ?
             AND state = 'reserved'`,
        )
        .run(
          input.state,
          input.resultCode,
          input.timestamp,
          input.timestamp,
          input.commandId,
          input.expectedVersion,
        );
      if (update.changes !== 1) throw terminalConflict();
      const command = this.requiredCommand(input.commandId);
      this.appendCommandEvent(command, input.timestamp);
      return toCommandRecord(command);
    });
  }

  recoverActiveSessions(
    fence: TerminalJournalFence,
    timestamp: string,
    failureCode = "host_restart",
  ): TerminalSessionRecord[] {
    assertFenceInput(fence);
    assertTimestamp(timestamp);
    if (
      failureCode.length > 160 ||
      !RESULT_CODE.test(failureCode)
    ) {
      throw new TypeError("Terminal recovery failure code is invalid.");
    }
    return this.runTransaction(() => {
      this.assertFence(fence);
      const active = this.database
        .prepare(
          `SELECT ${SESSION_COLUMNS}
           FROM terminal_sessions
           WHERE state IN ('starting', 'running', 'terminating')
           ORDER BY created_at, terminal_session_id`,
        )
        .all() as TerminalSessionRow[];
      const recovered: TerminalSessionRecord[] = [];
      for (const current of active) {
        const recoveryTimestamp = distinctTimestamp(
          timestamp,
          current.updated_at,
        );
        const update = this.database
          .prepare(
            `UPDATE terminal_sessions
             SET state = 'interrupted', terminal_kind = 'interrupted',
                 failure_code = ?, terminal_at = ?, updated_at = ?,
                 session_version = session_version + 1
             WHERE terminal_session_id = ? AND generation = ?
               AND session_version = ? AND state = ?`,
          )
          .run(
            failureCode,
            recoveryTimestamp,
            recoveryTimestamp,
            current.terminal_session_id,
            current.generation,
            current.session_version,
            current.state,
          );
        if (update.changes !== 1) throw terminalConflict();
        const session = this.required(current.terminal_session_id);
        this.appendSessionEvent(
          session,
          "terminal.session.interrupted",
        );
        recovered.push(toSessionRecord(session));
      }
      return recovered;
    });
  }

  private reserveCommand(input: {
    params:
      | TerminalSessionTransientInputParams
      | TerminalSessionResizeParams
      | TerminalSessionSignalParams
      | TerminalSessionTerminateParams;
    fence: TerminalJournalFence;
    timestamp: string;
    commandType: TerminalCommandType;
    requestHash: string;
    transientInputHash?: string;
    transientInputByteCount?: number;
  }): TerminalCommandReservation {
    assertFenceInput(input.fence);
    assertTimestamp(input.timestamp);
    const idempotencyKeyHash = sha256(input.params.idempotencyKey);
    const commandId = `terminal.command.${sha256(
      canonicalJson({
        terminalSessionId: input.params.terminalSessionId,
        generation: input.params.generation,
        idempotencyKeyHash,
      }),
    )}`;
    return this.runTransaction(() => {
      this.assertFence(input.fence);
      const existing = this.commandByIdempotency(
        input.params.terminalSessionId,
        input.params.generation,
        idempotencyKeyHash,
      );
      if (existing) {
        if (
          existing.command_type !== input.commandType ||
          existing.request_hash !== input.requestHash ||
          existing.transient_input_hash !==
            (input.transientInputHash ?? null) ||
          existing.transient_input_byte_count !==
            (input.transientInputByteCount ?? null)
        ) {
          throw terminalConflict();
        }
        return { replayed: true, command: toCommandRecord(existing) };
      }
      const session = this.required(input.params.terminalSessionId);
      this.assertOwnedFence(session, input.fence);
      if (
        session.generation !== input.params.generation ||
        session.state !== "running"
      ) {
        throw terminalConflict();
      }
      this.database
        .prepare(
          `INSERT INTO terminal_commands(
             record_schema_version, command_id, terminal_session_id,
             generation, command_type, idempotency_key_hash, request_hash,
             transient_input_hash, transient_input_byte_count, state,
             command_version, created_at, updated_at
           ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 1, ?, ?)`,
        )
        .run(
          commandId,
          input.params.terminalSessionId,
          input.params.generation,
          input.commandType,
          idempotencyKeyHash,
          input.requestHash,
          input.transientInputHash ?? null,
          input.transientInputByteCount ?? null,
          input.timestamp,
          input.timestamp,
        );
      return {
        replayed: false,
        command: toCommandRecord(this.requiredCommand(commandId)),
      };
    });
  }

  private assertFence(fence: TerminalJournalFence): void {
    const valid = this.database
      .prepare(
        `SELECT 1
         FROM scheduler_leases l
         JOIN host_instances h ON h.host_id = l.owner_id
         WHERE l.lease_name = ? AND l.owner_id = ? AND l.epoch = ?
           AND l.expires_at_ms > ? AND h.started_at = ?`,
      )
      .get(
        fence.schedulerLeaseName,
        fence.hostId,
        fence.schedulerEpoch,
        fence.nowMs,
        fence.hostCreationTime,
      );
    if (!valid) {
      throw new AgentHostConflictError(
        "The terminal scheduler fence is no longer valid.",
      );
    }
  }

  private assertOwnedFence(
    session: TerminalSessionRow,
    fence: TerminalJournalFence,
  ): void {
    if (
      session.owner_host_id !== fence.hostId ||
      session.owner_host_creation_time !== fence.hostCreationTime ||
      session.scheduler_epoch !== fence.schedulerEpoch
    ) {
      throw terminalConflict();
    }
  }

  private appendSessionEvent(
    session: TerminalSessionRow,
    eventType: string,
  ): void {
    const eventId = sha256(
      canonicalJson({
        aggregateType: "terminal-session",
        aggregateId: session.terminal_session_id,
        aggregateVersion: session.session_version,
        eventType,
      }),
    );
    this.database
      .prepare(
        `INSERT INTO outbox_events(
           event_id, aggregate_type, aggregate_id, aggregate_version,
           event_type, payload_json, created_at
         ) VALUES (?, 'terminal-session', ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        session.terminal_session_id,
        session.session_version,
        eventType,
        canonicalJson({
          schemaVersion: 1,
          terminalSessionId: session.terminal_session_id,
          generation: session.generation,
          state: session.state,
          sessionVersion: session.session_version,
        }),
        session.updated_at,
      );
  }

  private appendCommandEvent(
    command: TerminalCommandRow,
    timestamp: string,
  ): void {
    const eventType = `terminal.command.${command.state}`;
    const eventId = sha256(
      canonicalJson({
        aggregateType: "terminal-command",
        aggregateId: command.command_id,
        aggregateVersion: command.command_version,
        eventType,
      }),
    );
    this.database
      .prepare(
        `INSERT INTO outbox_events(
           event_id, aggregate_type, aggregate_id, aggregate_version,
           event_type, payload_json, created_at
         ) VALUES (?, 'terminal-command', ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        command.command_id,
        command.command_version,
        eventType,
        canonicalJson({
          schemaVersion: 1,
          terminalSessionId: command.terminal_session_id,
          generation: command.generation,
          commandType: command.command_type,
          state: command.state,
          resultCode: command.result_code,
          commandVersion: command.command_version,
        }),
        timestamp,
      );
  }

  private row(terminalSessionId: string): TerminalSessionRow | undefined {
    return this.database
      .prepare(
        `SELECT ${SESSION_COLUMNS}
         FROM terminal_sessions WHERE terminal_session_id = ?`,
      )
      .get(terminalSessionId) as TerminalSessionRow | undefined;
  }

  private required(terminalSessionId: string): TerminalSessionRow {
    const row = this.row(terminalSessionId);
    if (!row) throw terminalConflict();
    return row;
  }

  private requiredCommand(commandId: string): TerminalCommandRow {
    const row = this.database
      .prepare(
        `SELECT ${COMMAND_COLUMNS}
         FROM terminal_commands WHERE command_id = ?`,
      )
      .get(commandId) as TerminalCommandRow | undefined;
    if (!row) throw terminalConflict();
    return row;
  }

  private commandByIdempotency(
    terminalSessionId: string,
    generation: number,
    idempotencyKeyHash: string,
  ): TerminalCommandRow | undefined {
    return this.database
      .prepare(
        `SELECT ${COMMAND_COLUMNS}
         FROM terminal_commands
         WHERE terminal_session_id = ? AND generation = ?
           AND idempotency_key_hash = ?`,
      )
      .get(
        terminalSessionId,
        generation,
        idempotencyKeyHash,
      ) as TerminalCommandRow | undefined;
  }

  private checkpoint(
    terminalSessionId: string,
    generation: number,
    sequence: number,
  ): TerminalCheckpointRow | undefined {
    return this.database
      .prepare(
        `SELECT terminal_session_id, generation, sequence, byte_count,
                frame_count, log_reference_hash, chain_hash, created_at
         FROM terminal_output_checkpoints
         WHERE terminal_session_id = ? AND generation = ? AND sequence = ?`,
      )
      .get(
        terminalSessionId,
        generation,
        sequence,
      ) as TerminalCheckpointRow | undefined;
  }

  private runTransaction<T>(operation: () => T): T {
    try {
      return this.database.transaction(operation).immediate();
    } catch (error) {
      if (error instanceof AgentHostError || error instanceof TypeError) {
        throw error;
      }
      throw new AgentHostIntegrityError(
        "The terminal journal transaction failed.",
      );
    }
  }
}

function parseCreateParams(input: CreateTerminalSessionInput) {
  const params: TerminalSessionCreateParams = {
    protocolVersion: input.protocolVersion,
    terminalSessionId: input.terminalSessionId,
    projectId: input.projectId,
    workspaceBindingId: input.workspaceBindingId,
    workspaceBindingRevision: input.workspaceBindingRevision,
    ...(input.agentSessionId ? { agentSessionId: input.agentSessionId } : {}),
    shellProfileId: input.shellProfileId,
    relativeCwd: input.relativeCwd,
    dimensions: input.dimensions,
    idempotencyKey: input.idempotencyKey,
  };
  return terminalSessionCreateParamsSchema.parse(params);
}

function createRequestHash(params: TerminalSessionCreateParams): string {
  return payloadHash({
    protocolVersion: params.protocolVersion,
    terminalSessionId: params.terminalSessionId,
    projectId: params.projectId,
    workspaceBindingId: params.workspaceBindingId,
    workspaceBindingRevision: params.workspaceBindingRevision,
    ...(params.agentSessionId
      ? { agentSessionId: params.agentSessionId }
      : {}),
    shellProfileId: params.shellProfileId,
    relativeCwd: params.relativeCwd,
    dimensions: params.dimensions,
  });
}

function toSessionRecord(row: TerminalSessionRow): TerminalSessionRecord {
  const terminal = terminalMetadata(row);
  try {
    return terminalSessionRecordSchema.parse({
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      terminalSessionId: row.terminal_session_id,
      projectId: row.project_id,
      workspaceBindingId: row.workspace_binding_id,
      workspaceBindingRevision: row.workspace_binding_revision,
      ...(row.agent_session_id
        ? { agentSessionId: row.agent_session_id }
        : {}),
      shellProfileId: row.shell_profile_id,
      relativeCwd: row.relative_cwd,
      dimensions: {
        columns: row.columns_count,
        rows: row.rows_count,
      },
      generation: row.generation,
      state: row.state,
      nextOutputSequence: row.next_output_sequence,
      lastCheckpointSequence: row.last_checkpoint_sequence,
      capabilities: {
        canAttach: true,
        canInput: row.state === "running",
        canResize: row.state === "running",
        canSignal: row.state === "running",
        canTerminate: row.state === "running",
      },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.last_attached_at
        ? { lastAttachedAt: row.last_attached_at }
        : {}),
      ...(row.last_output_at ? { lastOutputAt: row.last_output_at } : {}),
      ...(terminal ? { terminal } : {}),
    });
  } catch (error) {
    throw new AgentHostIntegrityError(
      "The durable terminal session record is invalid.",
      { cause: error },
    );
  }
}

function terminalMetadata(
  row: TerminalSessionRow,
): TerminalExitMetadata | undefined {
  if (!row.terminal_kind || !row.terminal_at) return undefined;
  if (row.terminal_kind === "exited") {
    if (row.exit_code === null) return undefined;
    return {
      kind: "exited",
      exitCode: row.exit_code,
      occurredAt: row.terminal_at,
    };
  }
  if (!row.failure_code) return undefined;
  if (row.terminal_kind === "failed") {
    return {
      kind: "failed",
      ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
      failureCode: row.failure_code,
      occurredAt: row.terminal_at,
    };
  }
  return {
    kind: "interrupted",
    failureCode: row.failure_code,
    occurredAt: row.terminal_at,
  };
}

function toCommandRecord(row: TerminalCommandRow): TerminalCommandRecord {
  if (
    row.record_schema_version !== 1 ||
    !SHA256.test(row.idempotency_key_hash) ||
    !SHA256.test(row.request_hash) ||
    (row.transient_input_hash !== null &&
      !SHA256.test(row.transient_input_hash))
  ) {
    throw new AgentHostIntegrityError(
      "The durable terminal command record is invalid.",
    );
  }
  return {
    recordSchemaVersion: 1,
    commandId: row.command_id,
    terminalSessionId: row.terminal_session_id,
    generation: row.generation,
    commandType: row.command_type,
    idempotencyKeyHash: row.idempotency_key_hash,
    requestHash: row.request_hash,
    ...(row.transient_input_hash
      ? { transientInputHash: row.transient_input_hash }
      : {}),
    ...(row.transient_input_byte_count !== null
      ? { transientInputByteCount: row.transient_input_byte_count }
      : {}),
    state: row.state,
    ...(row.result_code ? { resultCode: row.result_code } : {}),
    commandVersion: row.command_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.applied_at ? { appliedAt: row.applied_at } : {}),
  };
}

function toCheckpointRecord(
  row: TerminalCheckpointRow,
): TerminalOutputCheckpointRecord {
  if (
    !SHA256.test(row.log_reference_hash) ||
    !SHA256.test(row.chain_hash)
  ) {
    throw new AgentHostIntegrityError(
      "The durable terminal output checkpoint is invalid.",
    );
  }
  return {
    terminalSessionId: row.terminal_session_id,
    generation: row.generation,
    sequence: row.sequence,
    byteCount: row.byte_count,
    frameCount: row.frame_count,
    logReferenceHash: row.log_reference_hash,
    chainHash: row.chain_hash,
    createdAt: row.created_at,
  };
}

function matchesCheckpoint(
  row: TerminalCheckpointRow,
  input: CommitTerminalOutputCheckpointInput,
): boolean {
  return (
    row.byte_count === input.byteCount &&
    row.frame_count === input.frameCount &&
    row.log_reference_hash === input.logReferenceHash &&
    row.chain_hash === input.chainHash &&
    row.created_at === input.timestamp
  );
}

function assertTransitionInput(
  input: TransitionTerminalSessionInput,
): void {
  assertFenceInput(input);
  assertSafeId(input.terminalSessionId, "terminal session id");
  assertPositiveInteger(input.generation, "terminal generation");
  assertPositiveInteger(input.expectedVersion, "terminal session version");
  assertTimestamp(input.timestamp);
}

function assertCheckpointInput(
  input: CommitTerminalOutputCheckpointInput,
): void {
  assertTransitionInput(input);
  assertPositiveInteger(
    input.expectedNextOutputSequence,
    "terminal output sequence",
  );
  assertPositiveInteger(input.sequence, "terminal checkpoint sequence");
  if (
    !Number.isSafeInteger(input.byteCount) ||
    input.byteCount < 1 ||
    !Number.isSafeInteger(input.frameCount) ||
    input.frameCount < 1 ||
    !SHA256.test(input.logReferenceHash) ||
    !SHA256.test(input.chainHash)
  ) {
    throw new TypeError("Terminal output checkpoint is invalid.");
  }
}

function assertFenceInput(input: TerminalJournalFence): void {
  assertSafeId(input.hostId, "terminal Host id");
  assertTimestamp(input.hostCreationTime);
  assertSafeId(input.schedulerLeaseName, "terminal scheduler lease");
  assertPositiveInteger(input.schedulerEpoch, "terminal scheduler epoch");
  if (!Number.isSafeInteger(input.nowMs) || input.nowMs < 0) {
    throw new TypeError("Terminal scheduler time is invalid.");
  }
}

function assertTerminalMetadata(terminal: TerminalExitMetadata): void {
  if (terminal.kind === "exited") {
    if (
      !Number.isInteger(terminal.exitCode) ||
      terminal.exitCode < -2_147_483_648 ||
      terminal.exitCode > 2_147_483_647
    ) {
      throw new TypeError("Terminal exit code is invalid.");
    }
  } else {
    if (
      terminal.failureCode.length > 160 ||
      !RESULT_CODE.test(terminal.failureCode)
    ) {
      throw new TypeError("Terminal failure code is invalid.");
    }
    if (
      terminal.kind === "failed" &&
      terminal.exitCode !== undefined &&
      (!Number.isInteger(terminal.exitCode) ||
        terminal.exitCode < -2_147_483_648 ||
        terminal.exitCode > 2_147_483_647)
    ) {
      throw new TypeError("Terminal exit code is invalid.");
    }
  }
  assertTimestamp(terminal.occurredAt);
}

function assertCommandSettlementEvidence(
  command: TerminalCommandRow,
  input: SettleTerminalCommandInput,
): void {
  if (command.command_type === "input" && input.state === "applied") {
    if (
      !input.inputReceipt ||
      input.inputReceipt.acceptedBytes !==
        command.transient_input_byte_count ||
      input.inputReceipt.inputSha256 !== command.transient_input_hash
    ) {
      throw new AgentHostIntegrityError(
        "The terminal input receipt does not match the transient request.",
      );
    }
  } else if (input.inputReceipt !== undefined) {
    throw new TypeError(
      "Terminal input evidence is not valid for this command.",
    );
  }
  if (command.command_type === "resize" && input.state === "applied") {
    if (
      !input.dimensions ||
      !Number.isInteger(input.dimensions.columns) ||
      input.dimensions.columns < 20 ||
      input.dimensions.columns > 500 ||
      !Number.isInteger(input.dimensions.rows) ||
      input.dimensions.rows < 5 ||
      input.dimensions.rows > 200 ||
      payloadHash({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        terminalSessionId: command.terminal_session_id,
        generation: command.generation,
        dimensions: input.dimensions,
      }) !== command.request_hash
    ) {
      throw new AgentHostIntegrityError(
        "The terminal resize receipt does not match the reserved command.",
      );
    }
  } else if (input.dimensions !== undefined) {
    throw new TypeError(
      "Terminal dimensions are not valid for this command.",
    );
  }
}

function assertSafeId(value: string, name: string): void {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 200 ||
    !SAFE_ID.test(value)
  ) {
    throw new TypeError(`${name} is invalid.`);
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} is invalid.`);
  }
}

function assertTimestamp(value: string): void {
  if (
    typeof value !== "string" ||
    value.length < 20 ||
    value.length > 40 ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new TypeError("Terminal timestamp is invalid.");
  }
}

function terminalConflict(): AgentHostConflictError {
  return new AgentHostConflictError(
    "The terminal session command conflicts with durable state.",
  );
}

function distinctTimestamp(candidate: string, previous: string): string {
  if (candidate !== previous) return candidate;
  return new Date(Date.parse(candidate) + 1).toISOString();
}
