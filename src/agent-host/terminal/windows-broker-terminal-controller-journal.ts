import Database from "better-sqlite3";

import { payloadHash } from "../canonical";
import {
  AgentHostConflictError,
  AgentHostError,
  AgentHostIntegrityError,
} from "../errors";
import type { SafeTerminalLaunchSpec } from "./terminal-supervisor";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CAPABILITY = /^[A-Za-z0-9_-]{32,256}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const ROOT_TIME = /^[1-9][0-9]{0,19}$/;

export interface TerminalControllerFence {
  hostId: string;
  hostCreationTime: string;
  schedulerLeaseName: string;
  schedulerEpoch: number;
  nowMs: number;
}

export interface TerminalControllerRecord {
  terminalSessionId: string;
  generation: number;
  controllerId: string;
  launchBindingHash: string;
  brokerInstanceId: string;
  brokerBuildHash: string;
  rootPid: number;
  rootCreationTime: string;
  ownerHostId: string;
  ownerHostCreationTime: string;
  schedulerLeaseName: string;
  schedulerEpoch: number;
  state: "armed-suspended" | "running" | "terminating" | "empty";
  controllerVersion: number;
  emptyProofHash?: string;
  createdAt: string;
  updatedAt: string;
  resumedAt?: string;
  terminalAt?: string;
}

export interface ArmTerminalControllerInput
  extends TerminalControllerFence {
  launch: SafeTerminalLaunchSpec;
  controllerId: string;
  launchBindingHash: string;
  armNonceHash: string;
  brokerInstanceId: string;
  brokerBuildHash: string;
  rootPid: number;
  rootCreationTime: string;
  timestamp: string;
}

export interface TransitionTerminalControllerInput
  extends TerminalControllerFence {
  terminalSessionId: string;
  generation: number;
  expectedVersion: number;
  timestamp: string;
}

interface ControllerRow {
  terminal_session_id: string;
  generation: number;
  controller_id: string;
  launch_binding_hash: string;
  broker_instance_id: string;
  broker_build_hash: string;
  root_pid: number;
  root_creation_time: string;
  owner_host_id: string;
  owner_host_creation_time: string;
  scheduler_lease_name: string;
  scheduler_epoch: number;
  state: TerminalControllerRecord["state"];
  controller_version: number;
  empty_proof_hash: string | null;
  created_at: string;
  updated_at: string;
  resumed_at: string | null;
  terminal_at: string | null;
}

const COLUMNS = `
  terminal_session_id, generation, controller_id, launch_binding_hash,
  broker_instance_id, broker_build_hash, root_pid, root_creation_time,
  owner_host_id, owner_host_creation_time, scheduler_lease_name,
  scheduler_epoch, state, controller_version, empty_proof_hash, created_at,
  updated_at, resumed_at, terminal_at
`;

/**
 * Durable resume barrier for Broker-owned ConPTY processes. The arm nonce is
 * never stored; only its hash and the derived proof are committed.
 */
export class WindowsBrokerTerminalControllerJournal {
  constructor(private readonly database: Database.Database) {}

  arm(input: ArmTerminalControllerInput): {
    controller: TerminalControllerRecord;
    durableArmProofHash: string;
  } {
    assertFence(input);
    assertTimestamp(input.timestamp);
    assertLaunch(input.launch);
    if (
      !CAPABILITY.test(input.controllerId) ||
      !SHA256.test(input.launchBindingHash) ||
      !SHA256.test(input.armNonceHash) ||
      !CAPABILITY.test(input.brokerInstanceId) ||
      !SHA256.test(input.brokerBuildHash) ||
      !Number.isSafeInteger(input.rootPid) ||
      input.rootPid < 1 ||
      input.rootPid > 0xffff_ffff ||
      !ROOT_TIME.test(input.rootCreationTime)
    ) {
      throw new TypeError("Terminal controller arm input is invalid.");
    }
    const durableArmProofHash = payloadHash({
      schemaVersion: 1,
      proofKind: "terminal-controller-armed-v1",
      terminalSessionId: input.launch.terminalSessionId,
      generation: input.launch.generation,
      projectId: input.launch.projectId,
      workspaceBindingId: input.launch.workspaceBindingId,
      workspaceBindingRevision:
        input.launch.workspaceBindingRevision,
      controllerId: input.controllerId,
      launchBindingHash: input.launchBindingHash,
      armNonceHash: input.armNonceHash,
      brokerInstanceId: input.brokerInstanceId,
      brokerBuildHash: input.brokerBuildHash,
      rootPid: input.rootPid,
      rootCreationTime: input.rootCreationTime,
      ownerHostId: input.hostId,
      ownerHostCreationTime: input.hostCreationTime,
      schedulerLeaseName: input.schedulerLeaseName,
      schedulerEpoch: input.schedulerEpoch,
    });
    return this.transaction(() => {
      this.assertFence(input);
      const session = this.database
        .prepare(
          `SELECT project_id, workspace_binding_id,
                  workspace_binding_revision, generation, state,
                  owner_host_id, owner_host_creation_time, scheduler_epoch
           FROM terminal_sessions WHERE terminal_session_id = ?`,
        )
        .get(input.launch.terminalSessionId) as
        | {
            project_id: string;
            workspace_binding_id: string;
            workspace_binding_revision: number;
            generation: number;
            state: string;
            owner_host_id: string;
            owner_host_creation_time: string;
            scheduler_epoch: number;
          }
        | undefined;
      if (
        !session ||
        session.project_id !== input.launch.projectId ||
        session.workspace_binding_id !==
          input.launch.workspaceBindingId ||
        session.workspace_binding_revision !==
          input.launch.workspaceBindingRevision ||
        session.generation !== input.launch.generation ||
        session.state !== "starting" ||
        session.owner_host_id !== input.hostId ||
        session.owner_host_creation_time !==
          input.hostCreationTime ||
        session.scheduler_epoch !== input.schedulerEpoch
      ) {
        throw conflict();
      }
      const existing = this.row(
        input.launch.terminalSessionId,
        input.launch.generation,
      );
      if (existing) {
        if (
          existing.controller_id !== input.controllerId ||
          existing.launch_binding_hash !==
            input.launchBindingHash ||
          existing.root_pid !== input.rootPid ||
          existing.root_creation_time !==
            input.rootCreationTime
        ) {
          throw conflict();
        }
        return {
          controller: toRecord(existing),
          durableArmProofHash,
        };
      }
      this.database
        .prepare(
          `INSERT INTO terminal_controllers(
             terminal_session_id, generation, controller_id,
             launch_binding_hash, arm_nonce_hash, durable_arm_proof_hash,
             broker_instance_id, broker_build_hash, root_pid,
             root_creation_time, owner_host_id, owner_host_creation_time,
             scheduler_lease_name, scheduler_epoch, state,
             controller_version, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                     'armed-suspended', 1, ?, ?)`,
        )
        .run(
          input.launch.terminalSessionId,
          input.launch.generation,
          input.controllerId,
          input.launchBindingHash,
          input.armNonceHash,
          durableArmProofHash,
          input.brokerInstanceId,
          input.brokerBuildHash,
          input.rootPid,
          input.rootCreationTime,
          input.hostId,
          input.hostCreationTime,
          input.schedulerLeaseName,
          input.schedulerEpoch,
          input.timestamp,
          input.timestamp,
        );
      return {
        controller: toRecord(
          this.required(
            input.launch.terminalSessionId,
            input.launch.generation,
          ),
        ),
        durableArmProofHash,
      };
    });
  }

  resume(
    input: TransitionTerminalControllerInput,
  ): TerminalControllerRecord {
    return this.transition(input, "armed-suspended", "running", {
      resumed: true,
    });
  }

  beginTermination(
    input: TransitionTerminalControllerInput,
  ): TerminalControllerRecord {
    assertTransition(input);
    return this.transaction(() => {
      this.assertFence(input);
      const current = this.required(
        input.terminalSessionId,
        input.generation,
      );
      this.assertOwner(current, input);
      if (
        !["armed-suspended", "running"].includes(current.state) ||
        current.controller_version !== input.expectedVersion
      ) {
        throw conflict();
      }
      const update = this.database
        .prepare(
          `UPDATE terminal_controllers
           SET state = 'terminating', controller_version = controller_version + 1,
               resumed_at = COALESCE(resumed_at, ?), updated_at = ?
           WHERE terminal_session_id = ? AND generation = ?
             AND controller_version = ?
             AND state IN ('armed-suspended', 'running')`,
        )
        .run(
          input.timestamp,
          input.timestamp,
          input.terminalSessionId,
          input.generation,
          input.expectedVersion,
        );
      if (update.changes !== 1) throw conflict();
      return toRecord(
        this.required(input.terminalSessionId, input.generation),
      );
    });
  }

  finalizeEmpty(
    input: TransitionTerminalControllerInput & {
      emptyProofHash: string;
    },
  ): TerminalControllerRecord {
    assertTransition(input);
    if (!SHA256.test(input.emptyProofHash)) {
      throw new TypeError("Terminal empty proof is invalid.");
    }
    return this.transaction(() => {
      this.assertFence(input);
      const current = this.required(
        input.terminalSessionId,
        input.generation,
      );
      this.assertOwner(current, input);
      if (
        current.state === "empty" &&
        current.empty_proof_hash === input.emptyProofHash
      ) {
        return toRecord(current);
      }
      if (
        current.state !== "terminating" ||
        current.controller_version !== input.expectedVersion
      ) {
        throw conflict();
      }
      const update = this.database
        .prepare(
          `UPDATE terminal_controllers
           SET state = 'empty', empty_proof_hash = ?,
               controller_version = controller_version + 1,
               terminal_at = ?, updated_at = ?
           WHERE terminal_session_id = ? AND generation = ?
             AND controller_version = ? AND state = 'terminating'`,
        )
        .run(
          input.emptyProofHash,
          input.timestamp,
          input.timestamp,
          input.terminalSessionId,
          input.generation,
          input.expectedVersion,
        );
      if (update.changes !== 1) throw conflict();
      return toRecord(
        this.required(input.terminalSessionId, input.generation),
      );
    });
  }

  get(
    terminalSessionId: string,
    generation: number,
  ): TerminalControllerRecord | undefined {
    assertIdentity(terminalSessionId, generation);
    const row = this.row(terminalSessionId, generation);
    return row ? toRecord(row) : undefined;
  }

  private transition(
    input: TransitionTerminalControllerInput,
    from: TerminalControllerRecord["state"],
    to: TerminalControllerRecord["state"],
    options: { resumed: boolean },
  ): TerminalControllerRecord {
    assertTransition(input);
    return this.transaction(() => {
      this.assertFence(input);
      const current = this.required(
        input.terminalSessionId,
        input.generation,
      );
      this.assertOwner(current, input);
      if (
        current.state !== from ||
        current.controller_version !== input.expectedVersion
      ) {
        throw conflict();
      }
      const update = this.database
        .prepare(
          `UPDATE terminal_controllers
           SET state = ?, controller_version = controller_version + 1,
               resumed_at = CASE WHEN ? = 1 THEN ? ELSE resumed_at END,
               updated_at = ?
           WHERE terminal_session_id = ? AND generation = ?
             AND controller_version = ? AND state = ?`,
        )
        .run(
          to,
          options.resumed ? 1 : 0,
          input.timestamp,
          input.timestamp,
          input.terminalSessionId,
          input.generation,
          input.expectedVersion,
          from,
        );
      if (update.changes !== 1) throw conflict();
      return toRecord(
        this.required(input.terminalSessionId, input.generation),
      );
    });
  }

  private assertFence(input: TerminalControllerFence): void {
    const lease = this.database
      .prepare(
        `SELECT owner_id, epoch, expires_at_ms
         FROM scheduler_leases WHERE lease_name = ?`,
      )
      .get(input.schedulerLeaseName) as
      | { owner_id: string; epoch: number; expires_at_ms: number }
      | undefined;
    if (
      !lease ||
      lease.owner_id !== input.hostId ||
      lease.epoch !== input.schedulerEpoch ||
      lease.expires_at_ms <= input.nowMs
    ) {
      throw conflict();
    }
  }

  private assertOwner(
    row: ControllerRow,
    input: TerminalControllerFence,
  ): void {
    if (
      row.owner_host_id !== input.hostId ||
      row.owner_host_creation_time !== input.hostCreationTime ||
      row.scheduler_lease_name !== input.schedulerLeaseName ||
      row.scheduler_epoch !== input.schedulerEpoch
    ) {
      throw conflict();
    }
  }

  private row(
    terminalSessionId: string,
    generation: number,
  ): ControllerRow | undefined {
    return this.database
      .prepare(
        `SELECT ${COLUMNS} FROM terminal_controllers
         WHERE terminal_session_id = ? AND generation = ?`,
      )
      .get(terminalSessionId, generation) as ControllerRow | undefined;
  }

  private required(
    terminalSessionId: string,
    generation: number,
  ): ControllerRow {
    return (
      this.row(terminalSessionId, generation) ??
      (() => {
        throw conflict();
      })()
    );
  }

  private transaction<T>(operation: () => T): T {
    try {
      return this.database.transaction(operation).immediate();
    } catch (error) {
      if (
        error instanceof AgentHostError ||
        error instanceof TypeError
      ) {
        throw error;
      }
      throw new AgentHostIntegrityError(
        "The terminal controller journal transaction failed.",
        { cause: error },
      );
    }
  }
}

function toRecord(row: ControllerRow): TerminalControllerRecord {
  return {
    terminalSessionId: row.terminal_session_id,
    generation: row.generation,
    controllerId: row.controller_id,
    launchBindingHash: row.launch_binding_hash,
    brokerInstanceId: row.broker_instance_id,
    brokerBuildHash: row.broker_build_hash,
    rootPid: row.root_pid,
    rootCreationTime: row.root_creation_time,
    ownerHostId: row.owner_host_id,
    ownerHostCreationTime: row.owner_host_creation_time,
    schedulerLeaseName: row.scheduler_lease_name,
    schedulerEpoch: row.scheduler_epoch,
    state: row.state,
    controllerVersion: row.controller_version,
    ...(row.empty_proof_hash
      ? { emptyProofHash: row.empty_proof_hash }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.resumed_at ? { resumedAt: row.resumed_at } : {}),
    ...(row.terminal_at ? { terminalAt: row.terminal_at } : {}),
  };
}

function assertFence(input: TerminalControllerFence): void {
  if (
    !IDENTIFIER.test(input.hostId) ||
    !IDENTIFIER.test(input.schedulerLeaseName) ||
    !Number.isSafeInteger(input.schedulerEpoch) ||
    input.schedulerEpoch < 1 ||
    !Number.isSafeInteger(input.nowMs) ||
    input.nowMs < 0
  ) {
    throw new TypeError("Terminal controller fence is invalid.");
  }
  assertTimestamp(input.hostCreationTime);
}

function assertTransition(
  input: TransitionTerminalControllerInput,
): void {
  assertFence(input);
  assertIdentity(input.terminalSessionId, input.generation);
  if (
    !Number.isSafeInteger(input.expectedVersion) ||
    input.expectedVersion < 1
  ) {
    throw new TypeError("Terminal controller version is invalid.");
  }
  assertTimestamp(input.timestamp);
}

function assertIdentity(
  terminalSessionId: string,
  generation: number,
): void {
  if (
    !IDENTIFIER.test(terminalSessionId) ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  ) {
    throw new TypeError("Terminal controller identity is invalid.");
  }
}

function assertLaunch(launch: SafeTerminalLaunchSpec): void {
  assertIdentity(launch.terminalSessionId, launch.generation);
  if (
    !IDENTIFIER.test(launch.projectId) ||
    !IDENTIFIER.test(launch.workspaceBindingId) ||
    !Number.isSafeInteger(launch.workspaceBindingRevision) ||
    launch.workspaceBindingRevision < 1
  ) {
    throw new TypeError("Terminal controller launch is invalid.");
  }
}

function assertTimestamp(value: string): void {
  if (
    typeof value !== "string" ||
    value.length < 20 ||
    value.length > 40 ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new TypeError("Terminal controller timestamp is invalid.");
  }
}

function conflict(): AgentHostConflictError {
  return new AgentHostConflictError(
    "The terminal controller transition conflicts with durable state.",
  );
}
