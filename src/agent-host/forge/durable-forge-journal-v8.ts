import { createHash } from "node:crypto";

import Database from "better-sqlite3";

import { canonicalJson, payloadHash } from "../canonical";
import {
  AgentHostConflictError,
  AgentHostError,
  AgentHostIntegrityError,
} from "../errors";
import {
  forgeApprovalProofSchema,
  forgeCorrelationKey,
  forgePayloadHash,
  forgeRiskLevel,
  forgeWriteActionSchema,
  type ForgeApprovalProof,
  type ForgeWriteAction,
  type ForgeWriteReceipt,
} from "./forge-write-contract";

const HASH = /^[a-f0-9]{64}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

interface ForgeActionRow {
  action_id: string;
  project_id: string;
  run_id: string;
  connection_id: string;
  connection_revision: number;
  forge_kind: "gitlab" | "github";
  repository_external_id: string;
  action_kind: ForgeWriteAction["kind"];
  risk_level: "R2" | "R3";
  payload_hash: string;
  approval_id: string;
  approval_payload_hash: string;
  idempotency_key_hash: string;
  correlation_key: string;
  state:
    | "reserved"
    | "executing"
    | "reconcile-required"
    | "applied"
    | "failed";
  action_version: number;
  external_receipt_hash: string | null;
  external_object_id: string | null;
  failure_code: string | null;
  created_at: string;
  updated_at: string;
  terminal_at: string | null;
}

export interface ReserveForgeActionInput {
  actionId: string;
  projectId: string;
  runId: string;
  connectionId: string;
  connectionRevision: number;
  forgeKind: "gitlab" | "github";
  action: ForgeWriteAction;
  approval: ForgeApprovalProof;
  idempotencyKey: string;
  timestamp: string;
}

export interface ForgeActionRecord {
  actionId: string;
  projectId: string;
  runId: string;
  connectionId: string;
  connectionRevision: number;
  forgeKind: "gitlab" | "github";
  repositoryExternalId: string;
  actionKind: ForgeWriteAction["kind"];
  riskLevel: "R2" | "R3";
  payloadHash: string;
  correlationKey: string;
  state: ForgeActionRow["state"];
  version: number;
  externalObjectId?: string;
  failureCode?: string;
}

export interface ForgeActionAuditRecord {
  actionId: string;
  runId: string;
  connectionId: string;
  forgeKind: "gitlab" | "github";
  actionKind: ForgeWriteAction["kind"];
  riskLevel: "R2" | "R3";
  payloadHash: string;
  state: ForgeActionRow["state"];
  version: number;
  externalReceiptHash?: string;
  externalObjectId?: string;
  failureCode?: string;
  createdAt: string;
  updatedAt: string;
  terminalAt?: string;
}

export class DurableForgeJournalV8 {
  constructor(private readonly database: Database.Database) {}

  reserve(input: ReserveForgeActionInput): ForgeActionRecord {
    assertId(input.actionId);
    assertId(input.projectId);
    assertId(input.runId);
    assertId(input.connectionId);
    assertRevision(input.connectionRevision);
    assertTimestamp(input.timestamp);
    const action = forgeWriteActionSchema.parse(input.action);
    const approval = forgeApprovalProofSchema.parse(input.approval);
    const actionHash = forgePayloadHash(action);
    const riskLevel = forgeRiskLevel(action);
    const nowMs = Date.parse(input.timestamp);
    if (
      approval.actionKind !== action.kind ||
      approval.payloadHash !== actionHash ||
      approval.riskLevel !== riskLevel ||
      Date.parse(approval.approvedAt) > nowMs ||
      Date.parse(approval.expiresAt) < nowMs
    ) {
      throw new AgentHostError(
        "forge_approval_mismatch",
        "The approval does not authorize this exact Forge payload.",
        403,
      );
    }
    const correlationKey = forgeCorrelationKey(
      input.connectionId,
      input.connectionRevision,
      action,
      input.idempotencyKey,
    );
    const idempotencyKeyHash = createHash("sha256")
      .update(input.idempotencyKey, "utf8")
      .digest("hex");
    const existing = this.byActionId(input.actionId);
    if (existing) {
      if (
        existing.payloadHash !== actionHash ||
        existing.correlationKey !== correlationKey ||
        existing.projectId !== input.projectId ||
        existing.runId !== input.runId ||
        existing.connectionId !== input.connectionId ||
        existing.connectionRevision !== input.connectionRevision
      ) {
        throw new AgentHostConflictError(
          "The Forge action id is bound to a different request.",
        );
      }
      return existing;
    }
    const run = this.database
      .prepare(
        `SELECT project_id, budget_limit_microusd,
                budget_reserved_microusd, budget_settled_microusd
         FROM orchestration_runs_v8 WHERE run_id = ?`,
      )
      .get(input.runId) as
      | {
          project_id: string;
          budget_limit_microusd: number | null;
          budget_reserved_microusd: number;
          budget_settled_microusd: number;
        }
      | undefined;
    if (!run || run.project_id !== input.projectId) {
      throw new AgentHostConflictError(
        "The Forge action Run binding is invalid.",
      );
    }
    if (
      run.budget_limit_microusd !== null &&
      run.budget_reserved_microusd + run.budget_settled_microusd >=
        run.budget_limit_microusd
    ) {
      throw new AgentHostError(
        "budget_exhausted",
        "The Run budget blocks the remote Forge action.",
        409,
      );
    }
    try {
      this.database
        .prepare(
          `INSERT INTO forge_write_actions(
             action_id, project_id, run_id, connection_id,
             connection_revision, forge_kind,
             repository_external_id, action_kind, risk_level, payload_hash,
             approval_id, approval_payload_hash, idempotency_key_hash,
             correlation_key, state, action_version, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 1, ?, ?)`,
        )
        .run(
          input.actionId,
          input.projectId,
          input.runId,
          input.connectionId,
          input.connectionRevision,
          input.forgeKind,
          action.repositoryExternalId,
          action.kind,
          riskLevel,
          actionHash,
          approval.approvalId,
          approval.payloadHash,
          idempotencyKeyHash,
          correlationKey,
          input.timestamp,
          input.timestamp,
        );
    } catch (error) {
      const collision = this.byCorrelation(correlationKey);
      if (collision?.payloadHash === actionHash) return collision;
      throw new AgentHostConflictError(
        "The Forge idempotency key is already bound.",
      );
    }
    return this.required(input.actionId);
  }

  begin(actionId: string, expectedVersion: number, timestamp: string) {
    return this.transition(
      actionId,
      expectedVersion,
      ["reserved"],
      "executing",
      timestamp,
    );
  }

  requireReconciliation(
    actionId: string,
    expectedVersion: number,
    failureCode: string,
    timestamp: string,
  ) {
    assertCode(failureCode);
    const result = this.database
      .prepare(
        `UPDATE forge_write_actions
         SET state = 'reconcile-required', failure_code = ?,
             action_version = action_version + 1, updated_at = ?
         WHERE action_id = ? AND action_version = ? AND state = 'executing'`,
      )
      .run(failureCode, timestamp, actionId, expectedVersion);
    if (result.changes !== 1) throw stale();
    return this.required(actionId);
  }

  applied(
    actionId: string,
    expectedVersion: number,
    receipt: ForgeWriteReceipt,
    timestamp: string,
  ) {
    const current = this.required(actionId);
    if (
      current.correlationKey !== receipt.correlationKey ||
      current.actionKind !== receipt.actionKind ||
      current.repositoryExternalId !== receipt.repositoryExternalId
    ) {
      throw new AgentHostIntegrityError(
        "The Forge receipt does not match the reserved action.",
      );
    }
    const receiptHash = payloadHash(JSON.parse(canonicalJson(receipt)));
    const result = this.database
      .prepare(
        `UPDATE forge_write_actions
         SET state = 'applied', external_receipt_hash = ?,
             external_object_id = ?, failure_code = NULL,
             action_version = action_version + 1, updated_at = ?,
             terminal_at = ?
         WHERE action_id = ? AND action_version = ?
           AND state IN ('executing', 'reconcile-required')`,
      )
      .run(
        receiptHash,
        receipt.externalObjectId,
        timestamp,
        timestamp,
        actionId,
        expectedVersion,
      );
    if (result.changes !== 1) throw stale();
    return this.required(actionId);
  }

  failed(
    actionId: string,
    expectedVersion: number,
    failureCode: string,
    timestamp: string,
  ) {
    assertCode(failureCode);
    const current = this.required(actionId);
    return this.transition(
      actionId,
      expectedVersion,
      [current.state],
      "failed",
      timestamp,
      failureCode,
    );
  }

  active(): ForgeActionRecord[] {
    return (
      this.database
        .prepare(
          `SELECT * FROM forge_write_actions
           WHERE state IN ('executing', 'reconcile-required')
           ORDER BY created_at, action_id`,
        )
        .all() as ForgeActionRow[]
    ).map(mapRow);
  }

  byActionId(actionId: string): ForgeActionRecord | undefined {
    const row = this.database
      .prepare(`SELECT * FROM forge_write_actions WHERE action_id = ?`)
      .get(actionId) as ForgeActionRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  byRun(runId: string, limit: number): ForgeActionAuditRecord[] {
    assertId(runId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new AgentHostIntegrityError("Invalid Forge audit history limit.");
    }
    return (
      this.database
        .prepare(
          `SELECT * FROM forge_write_actions
           WHERE run_id = ?
           ORDER BY created_at DESC, action_id DESC
           LIMIT ?`,
        )
        .all(runId, limit) as ForgeActionRow[]
    ).map(mapAuditRow);
  }

  webhookReceived(input: {
    deliveryIdHash: string;
    connectionId: string;
    connectionRevision: number;
    eventKind: string;
    payloadHash: string;
    occurredAtMs: number;
    receivedAtMs: number;
    timestamp: string;
  }): "accepted" | "duplicate" {
    if (!HASH.test(input.deliveryIdHash) || !HASH.test(input.payloadHash)) {
      throw new AgentHostIntegrityError("Invalid webhook hash.");
    }
    assertId(input.connectionId);
    assertRevision(input.connectionRevision);
    assertCode(input.eventKind);
    assertTimestamp(input.timestamp);
    const existing = this.database
      .prepare(
        `SELECT payload_hash, connection_id, connection_revision
         FROM forge_webhook_deliveries WHERE delivery_id_hash = ?`,
      )
      .get(input.deliveryIdHash) as
      | {
          payload_hash: string;
          connection_id: string;
          connection_revision: number;
        }
      | undefined;
    if (existing) {
      if (
        existing.payload_hash !== input.payloadHash ||
        existing.connection_id !== input.connectionId ||
        existing.connection_revision !== input.connectionRevision
      ) {
        throw new AgentHostConflictError(
          "Webhook delivery replayed with different content.",
        );
      }
      return "duplicate";
    }
    this.database
      .prepare(
        `INSERT INTO forge_webhook_deliveries(
           delivery_id_hash, connection_id, connection_revision, event_kind,
           payload_hash, signature_version, occurred_at_ms, received_at_ms,
           state, delivery_version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'received', 1, ?, ?)`,
      )
      .run(
        input.deliveryIdHash,
        input.connectionId,
        input.connectionRevision,
        input.eventKind,
        input.payloadHash,
        input.occurredAtMs,
        input.receivedAtMs,
        input.timestamp,
        input.timestamp,
      );
    return "accepted";
  }

  applyWebhook(deliveryIdHash: string, timestamp: string): boolean {
    const result = this.database
      .prepare(
        `UPDATE forge_webhook_deliveries
         SET state = 'applied', delivery_version = delivery_version + 1,
             updated_at = ?, applied_at = ?
         WHERE delivery_id_hash = ? AND state = 'received'`,
      )
      .run(timestamp, timestamp, deliveryIdHash);
    return result.changes === 1;
  }

  private byCorrelation(correlationKey: string) {
    const row = this.database
      .prepare(
        `SELECT * FROM forge_write_actions WHERE correlation_key = ?`,
      )
      .get(correlationKey) as ForgeActionRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  private required(actionId: string) {
    const value = this.byActionId(actionId);
    if (!value) throw new AgentHostConflictError("Unknown Forge action.");
    return value;
  }

  private transition(
    actionId: string,
    expectedVersion: number,
    allowed: ForgeActionRow["state"][],
    next: ForgeActionRow["state"],
    timestamp: string,
    failureCode?: string,
  ) {
    assertTimestamp(timestamp);
    const terminal = ["applied", "failed"].includes(next) ? timestamp : null;
    const placeholders = allowed.map(() => "?").join(",");
    const result = this.database
      .prepare(
        `UPDATE forge_write_actions
         SET state = ?, failure_code = ?, action_version = action_version + 1,
             updated_at = ?, terminal_at = ?
         WHERE action_id = ? AND action_version = ? AND state IN (${placeholders})`,
      )
      .run(
        next,
        failureCode ?? null,
        timestamp,
        terminal,
        actionId,
        expectedVersion,
        ...allowed,
      );
    if (result.changes !== 1) throw stale();
    return this.required(actionId);
  }
}

function mapRow(row: ForgeActionRow): ForgeActionRecord {
  return {
    actionId: row.action_id,
    projectId: row.project_id,
    runId: row.run_id,
    connectionId: row.connection_id,
    connectionRevision: row.connection_revision,
    forgeKind: row.forge_kind,
    repositoryExternalId: row.repository_external_id,
    actionKind: row.action_kind,
    riskLevel: row.risk_level,
    payloadHash: row.payload_hash,
    correlationKey: row.correlation_key,
    state: row.state,
    version: row.action_version,
    ...(row.external_object_id
      ? { externalObjectId: row.external_object_id }
      : {}),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
  };
}

function mapAuditRow(row: ForgeActionRow): ForgeActionAuditRecord {
  return {
    actionId: row.action_id,
    runId: row.run_id,
    connectionId: row.connection_id,
    forgeKind: row.forge_kind,
    actionKind: row.action_kind,
    riskLevel: row.risk_level,
    payloadHash: row.payload_hash,
    state: row.state,
    version: row.action_version,
    ...(row.external_receipt_hash
      ? { externalReceiptHash: row.external_receipt_hash }
      : {}),
    ...(row.external_object_id
      ? { externalObjectId: row.external_object_id }
      : {}),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.terminal_at ? { terminalAt: row.terminal_at } : {}),
  };
}

function assertId(value: string): void {
  if (!ID.test(value)) throw new AgentHostIntegrityError("Invalid id.");
}
function assertCode(value: string): void {
  if (!value || value.length > 200)
    throw new AgentHostIntegrityError("Invalid code.");
}
function assertRevision(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new AgentHostIntegrityError("Invalid revision.");
}
function assertTimestamp(value: string): void {
  if (!Number.isFinite(Date.parse(value)))
    throw new AgentHostIntegrityError("Invalid timestamp.");
}
function stale(): AgentHostConflictError {
  return new AgentHostConflictError("Stale Forge action state.");
}
