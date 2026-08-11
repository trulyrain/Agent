import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import {
  acquireOnlineWriterLease,
  assertOfflineMaintenanceLockOwned,
  releaseOnlineWriterLease,
  type OfflineMaintenanceLock,
  type OnlineWriterLease,
} from "../offline-maintenance-lock";
import { canonicalJson, payloadHash, sha256 } from "./canonical";
import {
  assistantScheduleActivatedHistoryPayloadSchema,
  assistantScheduleDispatchedHistoryPayloadSchema,
  assistantScheduleEmptyHistoryPayloadSchema,
  assistantSchedulePausedHistoryPayloadSchema,
  assistantScheduleSchema,
  assistantScheduleSkippedHistoryPayloadSchema,
  assistantScheduleScopeBlockedHistoryPayloadSchema,
} from "./schedules/assistant-schedule-protocol";
import {
  ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL,
} from "./schedules/assistant-schedule-history-schema-v10";
import {
  ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_SQL,
} from "./schedules/assistant-notification-index-schema-v11";
import {
  ASSISTANT_SCHEDULE_SCOPE_RECOVERY_LEASE_NAME,
  assistantScheduleScopeAggregateId,
  assistantScheduleScopeSchema,
  type AssistantScheduleScopeCommitment,
} from "./schedules/assistant-schedule-scope-protocol";
import {
  AgentHostConflictError,
  AgentHostError,
  AgentHostIntegrityError,
  AgentHostScheduleScopeConflictError,
} from "./errors";
import {
  AGENT_HOST_SCHEMA_VERSION,
  RUNTIME_TERMINAL_CONSUMER_PROTOCOL_VERSION,
  runtimeSessionRecordSchema,
  runtimeTerminalEventPayloadSchema,
  type RuntimeResultConsumer,
  type RuntimeTerminalAckResult,
  type RuntimeTerminalClaimDueResult,
  type RuntimeTerminalConsumerId,
  type RuntimeTerminalConsumerStatusResult,
  type RuntimeTerminalDeferResult,
  type RuntimeTerminalFailureCode,
} from "./protocol";
import {
  RuntimeTerminationReceiptAuthority,
  type RuntimeTerminationReceipt,
} from "./runtime/termination-receipt";
import { RuntimeControllerJournalV5 } from "./runtime/controller-journal-v5";
import { TerminalSessionJournalV6 } from "./terminal/terminal-journal-v6";
import { WindowsBrokerTerminalControllerJournal } from "./terminal/windows-broker-terminal-controller-journal";
import {
  TERMINAL_SCHEMA_V6_SQL,
} from "./terminal/terminal-schema-v6";
import { GIT_WORKSPACE_SCHEMA_V7_SQL } from "./workspace/git-schema-v7";
import { GitWorkspaceJournalV7 } from "./workspace/git-workspace-journal-v7";
import {
  AGENT_CLOUD_SCHEMA_V8_SQL,
} from "./orchestration/agent-cloud-schema-v8";
import { REMOTE_ACCESS_SCHEMA_V9_SQL } from "./remote/remote-access-schema-v9";
import { RemoteAccessJournalV9 } from "./remote/remote-access-journal-v9";
import { DurableOrchestrationJournalV8 } from "./orchestration/durable-orchestration-journal-v8";
import { DurableForgeJournalV8 } from "./forge/durable-forge-journal-v8";
import {
  RUNTIME_CONTROLLER_SCHEMA_V5_REQUIRED_OBJECTS,
  RUNTIME_CONTROLLER_SCHEMA_V5_SQL,
} from "./runtime/controller-schema-v5";
import {
  consumeAriStoreMigrationPreflightProof,
  inspectAriStoreForV4Migration,
  type AriStorePreflightSnapshot,
} from "./schema-upgrade/ari-store-preflight";
import {
  consumeHostDatabaseMigrationPreflightProof,
  inspectHostDatabaseForV4Migration,
  type HostDatabaseMigrationManifestEntry,
  type HostDatabasePreflightSnapshot,
} from "./schema-upgrade/host-database-preflight";
import { sqliteApplicationSchemaFingerprint } from "./schema-upgrade/sqlite-schema-fingerprint";

export type { RuntimeTerminationReceipt } from "./runtime/termination-receipt";

const MAX_ACTIVE_RUNTIME_SESSIONS = 1_000;
const MAX_RUNTIME_TERMINAL_PAYLOAD_BYTES = 4 * 1024;
const MAX_RUNTIME_PERSISTED_FINAL_RESPONSE_JSON_BYTES =
  2 * 1024 * 1024;
const MAX_RUNTIME_PERSISTED_USAGE_JSON_BYTES = 4 * 1024;
const MAX_RUNTIME_PERSISTED_FAILURE_DETAIL_BYTES = 2_000;
const MAX_JAVASCRIPT_DATE_MS = 8_640_000_000_000_000;
const ASSISTANT_SCHEDULE_REQUEST_BLOB_REFERENCE =
  /^blobs\/sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/u;
const ASSISTANT_SCHEDULE_REQUEST_DIGEST = /^[a-f0-9]{64}$/u;
const MAX_ASSISTANT_SCHEDULE_REQUEST_BYTES = 1_048_576;
const LEGACY_COORDINATED_TARGET_SCHEMA_VERSION = 4 as const;

function assistantSchedulePauseBoundaryValid(
  eventType: unknown,
  payloadJson: unknown,
): 0 | 1 {
  if (typeof eventType !== "string" || typeof payloadJson !== "string") {
    return 0;
  }
  try {
    const payload: unknown = JSON.parse(payloadJson);
    const result = eventType === "assistant.schedule.paused"
      ? assistantSchedulePausedHistoryPayloadSchema.safeParse(payload)
      : eventType === "assistant.schedule.scope-blocked"
        ? assistantScheduleScopeBlockedHistoryPayloadSchema.safeParse(payload)
        : undefined;
    return result?.success ? 1 : 0;
  } catch {
    // SQL callers receive a bounded integrity bit; raw payloads and parser
    // failures must never escape through SQLite or error text.
    return 0;
  }
}

function assistantScheduleLifecycleNextState(
  eventType: unknown,
  payloadJson: unknown,
  previousState: unknown,
): "paused" | "active" | "completed" | "archived" | "invalid" {
  if (
    typeof eventType !== "string" ||
    typeof payloadJson !== "string" ||
    typeof previousState !== "string"
  ) {
    return "invalid";
  }
  if (previousState === "invalid") return "invalid";
  try {
    const payload: unknown = JSON.parse(payloadJson);
    const empty = () =>
      assistantScheduleEmptyHistoryPayloadSchema.safeParse(payload).success;
    switch (eventType) {
      case "assistant.schedule.created":
        return previousState === "none" && empty() ? "paused" : "invalid";
      case "assistant.schedule.updated":
        return previousState === "paused" && empty() ? "paused" : "invalid";
      case "assistant.schedule.activated":
        return previousState === "paused" &&
            assistantScheduleActivatedHistoryPayloadSchema.safeParse(payload)
              .success
          ? "active"
          : "invalid";
      case "assistant.schedule.paused":
        return previousState === "active" && empty() ? "paused" : "invalid";
      case "assistant.schedule.scope-blocked":
        return previousState === "active" &&
            assistantScheduleScopeBlockedHistoryPayloadSchema.safeParse(payload)
              .success
          ? "paused"
          : "invalid";
      case "assistant.schedule.archived":
        return (previousState === "paused" || previousState === "completed") &&
            empty()
          ? "archived"
          : "invalid";
      case "assistant.schedule.restored":
        return previousState === "archived" && empty()
          ? "paused"
          : "invalid";
      case "assistant.schedule.dispatched": {
        const parsed = assistantScheduleDispatchedHistoryPayloadSchema.safeParse(
          payload,
        );
        return previousState === "active" && parsed.success
          ? parsed.data.nextRunAt === "none" ? "completed" : "active"
          : "invalid";
      }
      case "assistant.schedule.misfire-skipped":
      case "assistant.schedule.overlap-skipped": {
        const parsed = assistantScheduleSkippedHistoryPayloadSchema.safeParse(
          payload,
        );
        return previousState === "active" && parsed.success
          ? parsed.data.nextRunAt === "none" ? "completed" : "active"
          : "invalid";
      }
      default:
        return "invalid";
    }
  } catch {
    // The recursive SQL integrity walk receives a bounded state only. Never
    // surface durable payload bytes or parser diagnostics.
    return "invalid";
  }
}

const REQUIRED_SCHEMA_FOUR_OBJECTS = [
  {
    type: "trigger",
    name: "runtime_session_result_consumer_immutable",
    table: "runtime_sessions",
    patterns: [
      /before\s+update\s+of\s+result_consumer\s+on\s+runtime_sessions/iu,
      /raise\s*\(\s*abort\s*,\s*'runtime result consumer is immutable'\s*\)/iu,
    ],
  },
  {
    type: "trigger",
    name: "runtime_session_result_consumer_required",
    table: "runtime_sessions",
    patterns: [
      /before\s+insert\s+on\s+runtime_sessions/iu,
      /new\.result_consumer\s*=\s*'legacy-unscoped'/iu,
    ],
  },
  {
    type: "trigger",
    name: "runtime_terminal_delivery_tuple_immutable",
    table: "runtime_terminal_deliveries",
    patterns: [
      /before\s+update\s+of[\s\S]*aggregate_version[\s\S]*on\s+runtime_terminal_deliveries/iu,
      /raise\s*\(\s*abort\s*,\s*'runtime terminal delivery tuple is immutable'\s*\)/iu,
    ],
  },
  {
    type: "trigger",
    name: "runtime_terminal_delivery_append_only",
    table: "runtime_terminal_deliveries",
    patterns: [
      /before\s+delete\s+on\s+runtime_terminal_deliveries/iu,
      /raise\s*\(\s*abort\s*,\s*'runtime terminal delivery ledger is append-only'\s*\)/iu,
    ],
  },
  {
    type: "trigger",
    name: "runtime_terminal_outbox_tuple_immutable",
    table: "outbox_events",
    patterns: [
      /before\s+update\s+of[\s\S]*payload_json[\s\S]*on\s+outbox_events/iu,
      /runtime_terminal_deliveries/iu,
    ],
  },
  {
    type: "index",
    name: "outbox_events_terminal_tuple_unique",
    table: "outbox_events",
    patterns: [
      /create\s+unique\s+index\s+outbox_events_terminal_tuple_unique/iu,
      /on\s+outbox_events\s*\(\s*sequence\s*,\s*event_id\s*,\s*aggregate_id\s*,\s*aggregate_version\s*\)/iu,
    ],
  },
  {
    type: "index",
    name: "runtime_terminal_deliveries_due_idx",
    table: "runtime_terminal_deliveries",
    patterns: [
      /on\s+runtime_terminal_deliveries\s*\(\s*consumer_id\s*,\s*state\s*,\s*next_attempt_at_ms\s*,\s*outbox_sequence\s*\)/iu,
    ],
  },
  {
    type: "index",
    name: "runtime_terminal_deliveries_claim_idx",
    table: "runtime_terminal_deliveries",
    patterns: [
      /on\s+runtime_terminal_deliveries\s*\(\s*consumer_id\s*,\s*state\s*,\s*claim_expires_at_ms\s*,\s*outbox_sequence\s*\)/iu,
    ],
  },
] as const;

const MIGRATION_ONE_SQL = `
CREATE TABLE host_instances (
  host_id TEXT PRIMARY KEY,
  process_id INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL
);

CREATE TABLE scheduler_leases (
  lease_name TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch > 0),
  expires_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE durable_commands (
  idempotency_key TEXT PRIMARY KEY,
  method TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('in_progress', 'completed', 'failed')),
  result_json TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE queue_jobs (
  job_id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  available_at_ms INTEGER NOT NULL,
  lease_owner_id TEXT,
  lease_epoch INTEGER,
  lease_expires_at_ms INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX queue_jobs_ready_idx
  ON queue_jobs(state, available_at_ms, lease_expires_at_ms);

CREATE TABLE aggregate_states (
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  state TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (aggregate_type, aggregate_id)
);

CREATE TABLE outbox_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_version INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  published_at TEXT
);

CREATE INDEX outbox_events_unpublished_idx
  ON outbox_events(published_at, sequence);

CREATE TABLE migration_runs (
  run_id TEXT PRIMARY KEY,
  source_version INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  imported_hash TEXT NOT NULL,
  source_size_bytes INTEGER NOT NULL,
  record_count INTEGER NOT NULL,
  collection_counts_json TEXT NOT NULL,
  snapshot_json TEXT,
  state TEXT NOT NULL CHECK(state IN ('committed', 'rolled_back')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE migration_records (
  run_id TEXT NOT NULL REFERENCES migration_runs(run_id) ON DELETE CASCADE,
  collection_name TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  record_key TEXT NOT NULL,
  record_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, collection_name, ordinal)
);
`;

const MIGRATION_TWO_SQL = `
ALTER TABLE queue_jobs
  ADD COLUMN recovery_policy TEXT NOT NULL DEFAULT 'retry'
  CHECK(recovery_policy IN ('retry', 'interrupt'));

CREATE TABLE runtime_sessions (
  session_id TEXT PRIMARY KEY,
  runtime_kind TEXT NOT NULL CHECK(runtime_kind = 'codex-cli'),
  runtime_profile_id TEXT NOT NULL,
  runtime_profile_revision INTEGER NOT NULL CHECK(runtime_profile_revision > 0),
  model_profile_id TEXT NOT NULL,
  model_profile_revision INTEGER NOT NULL CHECK(model_profile_revision > 0),
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  run_id TEXT,
  task_id TEXT,
  attempt_id TEXT,
  agent_session_id TEXT,
  workspace_binding_id TEXT NOT NULL,
  permission_policy_id TEXT NOT NULL,
  permission_policy_hash TEXT NOT NULL,
  effective_sandbox TEXT NOT NULL CHECK(effective_sandbox = 'read-only'),
  requested_model TEXT NOT NULL,
  resolved_model TEXT NOT NULL,
  requested_reasoning TEXT NOT NULL CHECK(
    requested_reasoning IN ('auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')
  ),
  resolved_reasoning TEXT NOT NULL CHECK(
    resolved_reasoning IN ('auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')
  ),
  prompt_hash TEXT NOT NULL,
  prompt_byte_count INTEGER NOT NULL CHECK(prompt_byte_count >= 0),
  owner_id TEXT NOT NULL,
  scheduler_epoch INTEGER NOT NULL CHECK(scheduler_epoch > 0),
  generation INTEGER NOT NULL CHECK(generation > 0),
  state TEXT NOT NULL CHECK(
    state IN (
      'queued', 'starting', 'running', 'cancelling',
      'completed', 'failed', 'cancelled', 'interrupted'
    )
  ),
  version INTEGER NOT NULL CHECK(version > 0),
  process_id INTEGER CHECK(process_id IS NULL OR process_id > 0),
  exit_code INTEGER,
  failure_code TEXT,
  failure_detail TEXT,
  last_output_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_output_sequence >= 0),
  output_checkpoint_sequence INTEGER NOT NULL DEFAULT 0 CHECK(output_checkpoint_sequence >= 0),
  output_checkpoint_hash TEXT,
  final_response_json TEXT,
  reported_usage_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  cancel_requested_at TEXT,
  cancelled_at TEXT,
  interrupted_at TEXT,
  completed_at TEXT,
  CHECK(output_checkpoint_sequence <= last_output_sequence)
);

CREATE INDEX runtime_sessions_state_idx
  ON runtime_sessions(state, updated_at, session_id);

CREATE INDEX runtime_sessions_owner_idx
  ON runtime_sessions(owner_id, scheduler_epoch, state);

CREATE INDEX runtime_sessions_thread_idx
  ON runtime_sessions(thread_id, created_at, session_id);
`;

const MIGRATION_THREE_SQL = `
CREATE TABLE runtime_terminal_commits (
  envelope_version INTEGER NOT NULL DEFAULT 1
    CHECK(envelope_version = 1),
  session_id TEXT PRIMARY KEY
    REFERENCES runtime_sessions(session_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK(generation > 0),
  scheduler_lease_name TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  scheduler_epoch INTEGER NOT NULL CHECK(scheduler_epoch > 0),
  expected_session_version INTEGER NOT NULL
    CHECK(expected_session_version > 0),
  expected_state TEXT NOT NULL CHECK(
    expected_state IN ('starting', 'running', 'cancelling')
  ),
  next_state TEXT NOT NULL CHECK(
    next_state IN ('completed', 'failed', 'cancelled')
  ),
  exit_code INTEGER NOT NULL,
  failure_code TEXT,
  failure_detail TEXT,
  last_output_sequence INTEGER NOT NULL CHECK(last_output_sequence >= 0),
  output_checkpoint_sequence INTEGER NOT NULL
    CHECK(output_checkpoint_sequence >= 0),
  output_checkpoint_hash TEXT,
  terminal_frame_sequence INTEGER
    CHECK(terminal_frame_sequence IS NULL OR terminal_frame_sequence > 0),
  terminal_frame_hash TEXT,
  final_response_json TEXT,
  reported_usage_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  commit_state TEXT NOT NULL DEFAULT 'pending'
    CHECK(commit_state IN ('pending', 'committed')),
  committed_session_version INTEGER
    CHECK(committed_session_version IS NULL OR committed_session_version > 0),
  outbox_sequence INTEGER CHECK(
    outbox_sequence IS NULL OR outbox_sequence > 0
  ),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  committed_at TEXT,
  CHECK(output_checkpoint_sequence = last_output_sequence),
  CHECK(
    (terminal_frame_sequence IS NULL AND terminal_frame_hash IS NULL)
    OR
    (
      terminal_frame_sequence = output_checkpoint_sequence
      AND terminal_frame_hash = output_checkpoint_hash
    )
  ),
  CHECK(
    (
      commit_state = 'pending'
      AND committed_session_version IS NULL
      AND outbox_sequence IS NULL
      AND committed_at IS NULL
    )
    OR
    (
      commit_state = 'committed'
      AND committed_session_version IS NOT NULL
      AND outbox_sequence IS NOT NULL
      AND committed_at IS NOT NULL
    )
  )
);

CREATE INDEX runtime_terminal_commits_recovery_idx
  ON runtime_terminal_commits(
    commit_state, scheduler_lease_name, created_at, session_id
  );
`;

const MIGRATION_FOUR_SQL = `
ALTER TABLE runtime_sessions
  ADD COLUMN result_consumer TEXT NOT NULL DEFAULT 'legacy-unscoped'
  CHECK(
    result_consumer IN (
      'ari-runtime-chat-v1', 'none', 'legacy-unscoped'
    )
  );

UPDATE durable_commands
SET result_json = json_set(
      result_json,
      '$.session.resultConsumer',
      'legacy-unscoped'
    ),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE state = 'completed'
  AND method IN (
    'runtime.session.start',
    'runtime.session.transition',
    'runtime.session.cancel'
  )
  AND json_type(result_json, '$.session') = 'object'
  AND json_extract(
    result_json,
    '$.session.resultConsumer'
  ) IS NULL;

CREATE TRIGGER runtime_session_result_consumer_immutable
BEFORE UPDATE OF result_consumer ON runtime_sessions
WHEN OLD.result_consumer <> NEW.result_consumer
BEGIN
  SELECT RAISE(ABORT, 'runtime result consumer is immutable');
END;

CREATE TRIGGER runtime_session_result_consumer_required
BEFORE INSERT ON runtime_sessions
WHEN NEW.result_consumer = 'legacy-unscoped'
BEGIN
  SELECT RAISE(ABORT, 'new runtime session requires an explicit result consumer');
END;

CREATE TABLE runtime_terminal_consumers (
  consumer_id TEXT PRIMARY KEY
    CHECK(consumer_id = 'ari-runtime-chat-v1'),
  protocol_version INTEGER NOT NULL
    CHECK(protocol_version = 1),
  scan_after_sequence INTEGER NOT NULL DEFAULT 0
    CHECK(scan_after_sequence >= 0),
  state TEXT NOT NULL DEFAULT 'active'
    CHECK(state IN ('active', 'paused')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX outbox_events_terminal_tuple_unique
  ON outbox_events(
    sequence, event_id, aggregate_id, aggregate_version
  );

CREATE TABLE runtime_terminal_deliveries (
  consumer_id TEXT NOT NULL
    REFERENCES runtime_terminal_consumers(consumer_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  outbox_sequence INTEGER NOT NULL
    REFERENCES outbox_events(sequence)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  event_id TEXT NOT NULL CHECK(length(event_id) BETWEEN 1 AND 200),
  aggregate_id TEXT NOT NULL
    CHECK(length(aggregate_id) BETWEEN 1 AND 200),
  aggregate_version INTEGER NOT NULL CHECK(aggregate_version > 0),
  state TEXT NOT NULL
    CHECK(state IN ('pending', 'claimed', 'deferred', 'acknowledged')),
  claim_owner_id TEXT,
  claim_nonce_hash TEXT,
  claim_expires_at_ms INTEGER,
  transition_owner_id TEXT,
  transition_nonce_hash TEXT,
  transition_claim_version INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0
    CHECK(attempt_count BETWEEN 0 AND 1000000),
  next_attempt_at_ms INTEGER NOT NULL DEFAULT 0
    CHECK(next_attempt_at_ms >= 0),
  failure_code TEXT CHECK(
    failure_code IS NULL OR failure_code IN (
      'binding_missing',
      'malformed_payload',
      'provenance_mismatch',
      'store_io_transient',
      'version_mismatch'
    )
  ),
  acknowledged_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  PRIMARY KEY (consumer_id, outbox_sequence),
  FOREIGN KEY (
    outbox_sequence, event_id, aggregate_id, aggregate_version
  ) REFERENCES outbox_events(
    sequence, event_id, aggregate_id, aggregate_version
  ) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CHECK(
    (
      state = 'pending'
      AND claim_owner_id IS NULL
      AND claim_nonce_hash IS NULL
      AND claim_expires_at_ms IS NULL
      AND transition_owner_id IS NULL
      AND transition_nonce_hash IS NULL
      AND transition_claim_version IS NULL
      AND attempt_count = 0
      AND next_attempt_at_ms = 0
      AND failure_code IS NULL
      AND acknowledged_at IS NULL
    )
    OR
    (
      state = 'claimed'
      AND claim_owner_id IS NOT NULL
      AND claim_nonce_hash IS NOT NULL
      AND claim_expires_at_ms > 0
      AND transition_owner_id IS NULL
      AND transition_nonce_hash IS NULL
      AND transition_claim_version IS NULL
      AND attempt_count > 0
      AND next_attempt_at_ms = 0
      AND failure_code IS NULL
      AND acknowledged_at IS NULL
    )
    OR
    (
      state = 'deferred'
      AND claim_owner_id IS NULL
      AND claim_nonce_hash IS NULL
      AND claim_expires_at_ms IS NULL
      AND transition_owner_id IS NOT NULL
      AND transition_nonce_hash IS NOT NULL
      AND transition_claim_version > 0
      AND attempt_count > 0
      AND next_attempt_at_ms > 0
      AND failure_code IS NOT NULL
      AND acknowledged_at IS NULL
    )
    OR
    (
      state = 'acknowledged'
      AND claim_owner_id IS NULL
      AND claim_nonce_hash IS NULL
      AND claim_expires_at_ms IS NULL
      AND transition_owner_id IS NOT NULL
      AND transition_nonce_hash IS NOT NULL
      AND transition_claim_version > 0
      AND attempt_count > 0
      AND next_attempt_at_ms = 0
      AND failure_code IS NULL
      AND acknowledged_at IS NOT NULL
    )
  )
);

CREATE INDEX runtime_terminal_deliveries_due_idx
  ON runtime_terminal_deliveries(
    consumer_id, state, next_attempt_at_ms, outbox_sequence
  );

CREATE INDEX runtime_terminal_deliveries_claim_idx
  ON runtime_terminal_deliveries(
    consumer_id, state, claim_expires_at_ms, outbox_sequence
  );

CREATE TRIGGER runtime_terminal_delivery_tuple_immutable
BEFORE UPDATE OF
  consumer_id, outbox_sequence, event_id, aggregate_id, aggregate_version
ON runtime_terminal_deliveries
BEGIN
  SELECT RAISE(ABORT, 'runtime terminal delivery tuple is immutable');
END;

CREATE TRIGGER runtime_terminal_delivery_append_only
BEFORE DELETE ON runtime_terminal_deliveries
BEGIN
  SELECT RAISE(ABORT, 'runtime terminal delivery ledger is append-only');
END;

CREATE TRIGGER runtime_terminal_outbox_tuple_immutable
BEFORE UPDATE OF
  event_id, aggregate_type, aggregate_id, aggregate_version,
  event_type, payload_json
ON outbox_events
WHEN EXISTS (
  SELECT 1 FROM runtime_terminal_deliveries
  WHERE outbox_sequence = OLD.sequence
)
BEGIN
  SELECT RAISE(ABORT, 'claimed runtime terminal outbox event is immutable');
END;

INSERT INTO runtime_terminal_consumers(
  consumer_id, protocol_version, scan_after_sequence,
  state, version, created_at, updated_at
) VALUES (
  'ari-runtime-chat-v1', 1, 0, 'active', 1,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);
`;

const MIGRATIONS = [
  {
    version: 1,
    sql: MIGRATION_ONE_SQL,
    checksum: sha256(MIGRATION_ONE_SQL),
  },
  {
    version: 2,
    sql: MIGRATION_TWO_SQL,
    checksum: sha256(MIGRATION_TWO_SQL),
  },
  {
    version: 3,
    sql: MIGRATION_THREE_SQL,
    checksum: sha256(MIGRATION_THREE_SQL),
  },
  {
    version: 4,
    sql: MIGRATION_FOUR_SQL,
    checksum: sha256(MIGRATION_FOUR_SQL),
  },
  {
    version: 5,
    sql: RUNTIME_CONTROLLER_SCHEMA_V5_SQL,
    checksum: sha256(RUNTIME_CONTROLLER_SCHEMA_V5_SQL),
  },
  {
    version: 6,
    sql: TERMINAL_SCHEMA_V6_SQL,
    checksum: sha256(TERMINAL_SCHEMA_V6_SQL),
  },
  {
    version: 7,
    sql: GIT_WORKSPACE_SCHEMA_V7_SQL,
    checksum: sha256(GIT_WORKSPACE_SCHEMA_V7_SQL),
  },
  {
    version: 8,
    sql: AGENT_CLOUD_SCHEMA_V8_SQL,
    checksum: sha256(AGENT_CLOUD_SCHEMA_V8_SQL),
  },
  {
    version: 9,
    sql: REMOTE_ACCESS_SCHEMA_V9_SQL,
    checksum: sha256(REMOTE_ACCESS_SCHEMA_V9_SQL),
  },
  {
    version: 10,
    sql: ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL,
    checksum: sha256(ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL),
  },
  {
    version: 11,
    sql: ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_SQL,
    checksum: sha256(ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_SQL),
  },
] as const;

export type AgentHostMigrationId =
  1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;

export interface AgentHostMigrationChecksumEntry {
  readonly id: AgentHostMigrationId;
  readonly checksum: string;
  readonly schemaChecksum: string;
}

export const AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST: readonly AgentHostMigrationChecksumEntry[] =
  Object.freeze(
    MIGRATIONS.map((migration) =>
      Object.freeze({
        id: migration.version,
        checksum: migration.checksum,
        schemaChecksum: migrationSchemaChecksum(migration.version),
      }),
    ),
  );

function migrationSchemaChecksum(version: AgentHostMigrationId): string {
  const database = new Database(":memory:");
  try {
    database.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    for (const migration of MIGRATIONS) {
      if (migration.version > version) break;
      database.exec(migration.sql);
    }
    return sqliteApplicationSchemaFingerprint(database);
  } finally {
    database.close();
  }
}

declare const AGENT_HOST_MIGRATION_PERMIT_BRAND: unique symbol;

export interface AgentHostMigrationPermit {
  readonly [AGENT_HOST_MIGRATION_PERMIT_BRAND]: true;
}

export interface AgentHostMigrationPermitInput {
  databasePath: string;
  ariStorePath: string;
  maintenanceLock: OfflineMaintenanceLock;
  ariStoreMaintenanceLock: OfflineMaintenanceLock;
  ariStorePreflight: AriStorePreflightSnapshot;
  hostDatabasePreflight: HostDatabasePreflightSnapshot;
  nowMs?: number;
  liveHeartbeatWindowMs?: number;
  maxDatabaseBytes?: number;
}

export function assertMigrationPathTopology(filePath: string): void {
  if (
    typeof filePath !== "string" ||
    filePath.trim().length === 0 ||
    isUncOrDeviceNamespacePath(filePath)
  ) {
    throw migrationPreflightRequired();
  }
  const resolved = path.resolve(filePath);
  const lexicalComponents: string[] = [];
  let current = resolved;
  while (path.dirname(current) !== current) {
    lexicalComponents.push(current);
    current = path.dirname(current);
  }
  lexicalComponents.reverse();
  try {
    for (const lexicalPath of lexicalComponents) {
      let lexical;
      try {
        lexical = lstatSync(lexicalPath, { bigint: true });
      } catch (error) {
        if (
          isMissingFileError(error) ||
          isPathMetadataAccessDenied(error)
        ) {
          // A sandbox can deny metadata on an ancestor while allowing the
          // final resource. The mandatory final realpath comparison below
          // still proves that no hidden reparse component changed the path.
          continue;
        }
        throw error;
      }
      if (lexical.isSymbolicLink()) throw migrationPreflightRequired();
      let canonical: string;
      try {
        canonical = realpathSync.native(lexicalPath);
      } catch (error) {
        if (isPathMetadataAccessDenied(error)) continue;
        throw error;
      }
      if (!sameLexicalPath(lexicalPath, canonical)) {
        throw migrationPreflightRequired();
      }
    }
    const final = lstatSync(resolved, { bigint: true });
    if (
      final.isSymbolicLink() ||
      !final.isFile() ||
      final.nlink !== 1n
    ) {
      throw migrationPreflightRequired();
    }
    if (!sameLexicalPath(resolved, realpathSync.native(resolved))) {
      throw migrationPreflightRequired();
    }
  } catch (error) {
    if (error instanceof AgentHostError) throw error;
    throw migrationPreflightRequired();
  }
}

interface AgentHostMigrationPermitRecord {
  resolvedPath: string;
  canonicalPath: string;
  maintenanceLock: OfflineMaintenanceLock;
  ariStorePath: string;
  ariStoreMaintenanceLock: OfflineMaintenanceLock;
  ariStoreState: DatabaseFileState;
  sourceSchemaVersion: 1 | 2 | 3;
  targetSchemaVersion: typeof LEGACY_COORDINATED_TARGET_SCHEMA_VERSION;
  byteCount: number;
  sha256: string;
  state: DatabaseFileState;
  sidecars: DatabaseSidecarState;
}

const migrationPermits = new WeakMap<object, AgentHostMigrationPermitRecord>();

export async function issueAgentHostMigrationPermit(
  input: AgentHostMigrationPermitInput,
): Promise<AgentHostMigrationPermit> {
  if (
    !input ||
    typeof input.databasePath !== "string" ||
    input.databasePath.trim().length === 0 ||
    typeof input.ariStorePath !== "string" ||
    input.ariStorePath.trim().length === 0 ||
    !input.maintenanceLock ||
    !input.ariStoreMaintenanceLock ||
    !input.ariStorePreflight ||
    !input.hostDatabasePreflight ||
    ![1, 2, 3].includes(input.hostDatabasePreflight.sourceSchemaVersion)
  ) {
    throw migrationPreflightRequired();
  }
  try {
    assertMigrationPathTopology(input.databasePath);
    assertMigrationPathTopology(input.ariStorePath);
    assertOfflineMaintenanceLockOwned(
      input.maintenanceLock,
      input.databasePath,
    );
    assertOfflineMaintenanceLockOwned(
      input.ariStoreMaintenanceLock,
      input.ariStorePath,
    );
  } catch {
    throw migrationPreflightRequired();
  }
  const resolvedPath = path.resolve(input.databasePath);
  const migrationManifest =
    AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
      0,
      3,
    ) as readonly HostDatabaseMigrationManifestEntry[];
  const [ariReverified, hostReverified] = await Promise.all([
    inspectAriStoreForV4Migration(input.ariStorePath),
    inspectHostDatabaseForV4Migration({
      databasePath: resolvedPath,
      migrationManifest,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.liveHeartbeatWindowMs !== undefined
        ? { liveHeartbeatWindowMs: input.liveHeartbeatWindowMs }
        : {}),
      ...(input.maxDatabaseBytes !== undefined
        ? { maxDatabaseBytes: input.maxDatabaseBytes }
        : {}),
    }),
  ]);
  const authenticAri = await consumeAriStoreMigrationPreflightProof(
    input.ariStorePreflight,
    ariReverified,
    input.ariStorePath,
  );
  const authenticHost = await consumeHostDatabaseMigrationPreflightProof(
    input.hostDatabasePreflight,
    hostReverified,
    resolvedPath,
  );
  if (
    !authenticAri ||
    !authenticHost ||
    ariReverified.pendingRuntimeChatCount !== 0 ||
    !sameMigrationIdentity(
      input.ariStorePreflight.identity,
      ariReverified.identity,
    ) ||
    hostReverified.sourceSchemaVersion !==
      input.hostDatabasePreflight.sourceSchemaVersion ||
    !sameMigrationIdentity(
      input.hostDatabasePreflight.identity,
      hostReverified.identity,
    )
  ) {
    throw migrationPreflightRequired();
  }
  const inspection = inspectExistingDatabaseBeforeWrite(resolvedPath);
  if (
    inspection.sourceSchemaVersion !== hostReverified.sourceSchemaVersion ||
    !sameMigrationIdentity(inspection.identity, hostReverified.identity)
  ) {
    throw migrationPreflightRequired();
  }
  const backupPath = `${resolvedPath}.pre-v${hostReverified.sourceSchemaVersion}-to-v${LEGACY_COORDINATED_TARGET_SCHEMA_VERSION}.bak`;
  const backupIdentityPath = `${backupPath}.identity.json`;
  if (
    !existsSync(backupPath) ||
    !existsSync(backupIdentityPath) ||
    !verifiedBackupIdentity(
      backupIdentityPath,
      backupPath,
      resolvedPath,
      hostReverified.sourceSchemaVersion,
      LEGACY_COORDINATED_TARGET_SCHEMA_VERSION,
    )
  ) {
    throw migrationPreflightRequired();
  }
  try {
    assertMigrationPathTopology(resolvedPath);
    assertMigrationPathTopology(input.ariStorePath);
    assertOfflineMaintenanceLockOwned(input.maintenanceLock, resolvedPath);
    assertOfflineMaintenanceLockOwned(
      input.ariStoreMaintenanceLock,
      input.ariStorePath,
    );
  } catch {
    throw migrationPreflightRequired();
  }
  const ariStoreState = inspectSingleLinkFileState(input.ariStorePath);
  const permit = Object.freeze({}) as AgentHostMigrationPermit;
  migrationPermits.set(permit, {
    resolvedPath,
    canonicalPath: inspection.canonicalPath,
    maintenanceLock: input.maintenanceLock,
    ariStorePath: path.resolve(input.ariStorePath),
    ariStoreMaintenanceLock: input.ariStoreMaintenanceLock,
    ariStoreState,
    sourceSchemaVersion: hostReverified.sourceSchemaVersion,
    targetSchemaVersion: LEGACY_COORDINATED_TARGET_SCHEMA_VERSION,
    byteCount: hostReverified.identity.byteCount,
    sha256: hostReverified.identity.sha256,
    state: inspection.state,
    sidecars: inspectOfflineDatabaseSidecars(resolvedPath),
  });
  return permit;
}

export interface LeaseResult {
  acquired: boolean;
  leaseName: string;
  ownerId?: string;
  epoch?: number;
  expiresAt?: string;
}

export interface StateTransitionInput {
  aggregateType: string;
  aggregateId: string;
  expectedVersion?: number;
  nextState: string;
  statePayload?: unknown;
  eventType: string;
  eventPayload?: unknown;
  idempotencyKey: string;
  commandPayload: unknown;
  /**
   * Optional caller-selected response data persisted with the durable command.
   * Callers must only use this for payloads already safe for durable storage.
   */
  resultPayload?: unknown;
  failPoint?: "after-state" | "after-outbox";
}

export interface StateTransitionResult {
  aggregateType: string;
  aggregateId: string;
  state: string;
  version: number;
  eventId: string;
  outboxSequence: number;
  replayed: boolean;
  resultPayload?: unknown;
}

export interface FencedStateTransitionInput {
  schedulerLeaseName: string;
  ownerId: string;
  schedulerEpoch: number;
  nowMs: number;
  transition: StateTransitionInput;
  queueJob?: {
    jobId: string;
    jobType: string;
    payload: unknown;
    recoveryPolicy?: QueueJobRecord["recoveryPolicy"];
    availableAtMs?: number;
  };
  /** Test-only failure points used to prove the combined transaction rolls back. */
  failPoint?: "after-transition" | "after-queue";
}

export interface FencedStateTransitionResult {
  transition: StateTransitionResult;
  job?: QueueJobRecord;
}

export interface AssistantScheduleScopeAssertion {
  projectId: string;
  threadId?: string;
  commitment?: AssistantScheduleScopeCommitment;
}

export interface AssistantScheduleScopePrepareGuard {
  scopeKind: "project" | "thread";
  scopeId: string;
  operationId: string;
  sourceProjectId?: string;
  targetProjectId?: string;
  allowDependencies?: boolean;
  nowMs: number;
}

export interface FencedStateTransitionAndClaimCompletionInput {
  schedulerLeaseName: string;
  ownerId: string;
  schedulerEpoch: number;
  nowMs: number;
  transition: StateTransitionInput;
  queueJobs?: readonly {
    jobId: string;
    jobType: string;
    payload: unknown;
    recoveryPolicy?: QueueJobRecord["recoveryPolicy"];
    availableAtMs?: number;
  }[];
  claimedJob: {
    jobId: string;
    jobType: string;
    attemptCount: number;
  };
  /** Test-only failure points proving the entire ACK boundary rolls back. */
  failPoint?:
    | "after-transition"
    | "after-first-queue"
    | "after-queue"
    | "before-claim-complete";
}

export interface FencedStateTransitionAndClaimCompletionResult {
  transition: StateTransitionResult;
  jobs: QueueJobRecord[];
  acknowledged: true;
}

export interface StateTransitionWithQueueJobsInput {
  transition: StateTransitionInput;
  queueJobs?: readonly {
    jobId: string;
    jobType: string;
    payload: unknown;
    recoveryPolicy?: QueueJobRecord["recoveryPolicy"];
    availableAtMs?: number;
  }[];
  /** Test-only failure points proving notification + deliveries are atomic. */
  failPoint?: "after-transition" | "after-first-queue" | "after-queue";
}

export interface StateTransitionWithQueueJobsResult {
  transition: StateTransitionResult;
  jobs: QueueJobRecord[];
}

export interface OutboxEventRecord {
  sequence: number;
  eventId: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  eventType: string;
  payload: unknown;
  createdAt: string;
  publishedAt?: string;
}

export interface JsonMigrationResult {
  runId?: string;
  mode: "dry-run" | "committed";
  sourceVersion: number;
  sourceHash: string;
  importedHash: string;
  sourceSizeBytes: number;
  recordCount: number;
  collectionCounts: Record<string, number>;
}

export interface QueueJobRecord {
  jobId: string;
  jobType: string;
  payload: unknown;
  state: "queued" | "running" | "completed" | "failed" | "cancelled";
  recoveryPolicy: "retry" | "interrupt";
  availableAt: string;
  leaseOwnerId?: string;
  leaseEpoch?: number;
  leaseExpiresAt?: string;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
}

export type RuntimeSessionState =
  | "queued"
  | "starting"
  | "running"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type RuntimeReasoningEffort =
  | "auto"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";

export interface RuntimeLeaseRecoveryResult {
  interrupted: RuntimeSessionRecord[];
  consumedSessionIds: string[];
}

export interface RuntimeSessionRecord {
  sessionId: string;
  runtimeKind: "codex-cli";
  resultConsumer: RuntimeResultConsumer;
  runtimeProfileId: string;
  runtimeProfileRevision: number;
  modelProfileId: string;
  modelProfileRevision: number;
  projectId: string;
  threadId: string;
  runId?: string;
  taskId?: string;
  attemptId?: string;
  agentSessionId?: string;
  workspaceBindingId: string;
  permissionPolicyId: string;
  permissionPolicyHash: string;
  effectiveSandbox: "read-only";
  requestedModel: string;
  resolvedModel: string;
  requestedReasoning: RuntimeReasoningEffort;
  resolvedReasoning: RuntimeReasoningEffort;
  promptHash: string;
  promptByteCount: number;
  ownerId: string;
  schedulerEpoch: number;
  generation: number;
  state: RuntimeSessionState;
  version: number;
  processId?: number;
  exitCode?: number;
  failureCode?: string;
  sanitizedFailureDetail?: string;
  lastOutputSequence: number;
  outputCheckpoint: {
    sequence: number;
    hash?: string;
  };
  sanitizedFinalResponse?: RuntimeFinalResponse;
  sanitizedReportedUsage?: RuntimeReportedUsage;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  cancelRequestedAt?: string;
  cancelledAt?: string;
  interruptedAt?: string;
  completedAt?: string;
}

export interface RuntimeFinalResponse {
  text: string;
  finishReason: "stop" | "length" | "error" | "cancelled";
}

export interface RuntimeReportedUsage {
  source: "cli_reported" | "unavailable";
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
}

export interface RuntimeSessionStartInput {
  sessionId: string;
  runtimeKind: "codex-cli";
  resultConsumer: Exclude<
    RuntimeResultConsumer,
    "legacy-unscoped"
  >;
  runtimeProfileId: string;
  runtimeProfileRevision: number;
  modelProfileId: string;
  modelProfileRevision: number;
  projectId: string;
  threadId: string;
  runId?: string;
  taskId?: string;
  attemptId?: string;
  agentSessionId?: string;
  workspaceBindingId: string;
  permissionPolicyId: string;
  permissionPolicyHash: string;
  toolGrant?: readonly "web-search"[];
  effectiveSandbox: "read-only";
  requestedModel: string;
  resolvedModel: string;
  requestedReasoning: RuntimeReasoningEffort;
  resolvedReasoning: RuntimeReasoningEffort;
  promptHash: string;
  promptByteCount: number;
  schedulerLeaseName: string;
  ownerId: string;
  schedulerEpoch: number;
  generation?: number;
  idempotencyKey: string;
  nowMs?: number;
}

export interface RuntimeSessionStartResult {
  session: RuntimeSessionRecord;
  jobId: string;
  eventId: string;
  outboxSequence: number;
  replayed: boolean;
}

export interface RuntimeSessionTransitionInput {
  sessionId: string;
  expectedState: RuntimeSessionState;
  nextState: RuntimeSessionState;
  schedulerLeaseName: string;
  ownerId: string;
  schedulerEpoch: number;
  generation: number;
  expectedVersion?: number;
  idempotencyKey: string;
  processId?: number;
  exitCode?: number;
  failureCode?: string;
  sanitizedFailureDetail?: string;
  lastOutputSequence?: number;
  outputCheckpoint?: {
    sequence: number;
    hash?: string;
  };
  terminalFrameSequence?: number;
  terminalFrameHash?: string;
  sanitizedFinalResponse?: RuntimeFinalResponse;
  sanitizedReportedUsage?: RuntimeReportedUsage;
  terminalJobState?: "completed" | "failed" | "cancelled";
  terminalCommitHash?: string;
  nowMs?: number;
}

export interface RuntimeSessionTransitionResult {
  session: RuntimeSessionRecord;
  eventId: string;
  outboxSequence: number;
  replayed: boolean;
}

export interface RuntimeCancellationIntentInput {
  sessionId: string;
  generation: number;
  expectedVersion: number;
  expectedAgentSessionId?: string;
  expectedPermissionPolicyHash: string;
  expectedWorkspaceBindingId: string;
  schedulerLeaseName: string;
  ownerId: string;
  schedulerEpoch: number;
  idempotencyKey: string;
  lastOutputSequence: number;
  outputCheckpoint: {
    sequence: number;
    hash?: string;
  };
  nowMs?: number;
}

export interface RuntimeCancellationIntentResult {
  session: RuntimeSessionRecord;
  intentAccepted: boolean;
  eventId?: string;
  outboxSequence?: number;
  replayed: boolean;
}

export interface RuntimeTerminalCommitInput {
  sessionId: string;
  expectedState: "starting" | "running" | "cancelling";
  nextState: "completed" | "failed" | "cancelled";
  schedulerLeaseName: string;
  ownerId: string;
  schedulerEpoch: number;
  generation: number;
  expectedVersion: number;
  exitCode: number;
  failureCode?: string;
  sanitizedFailureDetail?: string;
  lastOutputSequence: number;
  outputCheckpoint: {
    sequence: number;
    hash?: string;
  };
  terminalFrameSequence?: number;
  terminalFrameHash?: string;
  sanitizedFinalResponse?: RuntimeFinalResponse;
  sanitizedReportedUsage: RuntimeReportedUsage;
  nowMs?: number;
}

export interface RuntimeTerminalCommitRecord
  extends Omit<
    RuntimeTerminalCommitInput,
    "nowMs"
  > {
  payloadHash: string;
  state: "pending" | "committed";
  committedSessionVersion?: number;
  outboxSequence?: number;
  createdAt: string;
  updatedAt: string;
  committedAt?: string;
}

export interface RuntimeTerminalCommitSealResult {
  commit: RuntimeTerminalCommitRecord;
  replayed: boolean;
}

export interface RuntimeTerminalClaimDueInput {
  consumerId: RuntimeTerminalConsumerId;
  workerOwnerId: string;
  limit?: number;
  claimLeaseMs?: number;
  nowMs?: number;
}

export interface RuntimeTerminalClaimTupleInput {
  consumerId: RuntimeTerminalConsumerId;
  outboxSequence: number;
  eventId: string;
  aggregateId: string;
  aggregateVersion: number;
  claimOwnerId: string;
  claimNonce: string;
  deliveryVersion: number;
  nowMs?: number;
}

export interface RuntimeTerminalDeferInput
  extends RuntimeTerminalClaimTupleInput {
  failureCode: RuntimeTerminalFailureCode;
}

export interface RuntimeTerminalConsumerStatusInput {
  consumerId: RuntimeTerminalConsumerId;
  nowMs?: number;
}

interface LeaseRow {
  lease_name: string;
  owner_id: string;
  epoch: number;
  expires_at_ms: number;
}

interface CommandRow {
  payload_hash: string;
  state: "in_progress" | "completed" | "failed";
  result_json: string | null;
}

interface AggregateRow {
  state: string;
  version: number;
  payload_json: string;
}

interface OutboxRow {
  sequence: number;
  event_id: string;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: number;
  event_type: string;
  payload_json: string;
  created_at: string;
  published_at: string | null;
}

interface QueueJobRow {
  job_id: string;
  job_type: string;
  payload_json: string;
  state: QueueJobRecord["state"];
  recovery_policy: QueueJobRecord["recoveryPolicy"];
  available_at_ms: number;
  lease_owner_id: string | null;
  lease_epoch: number | null;
  lease_expires_at_ms: number | null;
  attempt_count: number;
  created_at: string;
  updated_at: string;
}

interface RuntimeSessionRow {
  session_id: string;
  runtime_kind: "codex-cli";
  result_consumer: RuntimeResultConsumer;
  runtime_profile_id: string;
  runtime_profile_revision: number;
  model_profile_id: string;
  model_profile_revision: number;
  project_id: string;
  thread_id: string;
  run_id: string | null;
  task_id: string | null;
  attempt_id: string | null;
  agent_session_id: string | null;
  workspace_binding_id: string;
  permission_policy_id: string;
  permission_policy_hash: string;
  effective_sandbox: "read-only";
  requested_model: string;
  resolved_model: string;
  requested_reasoning: RuntimeReasoningEffort;
  resolved_reasoning: RuntimeReasoningEffort;
  prompt_hash: string;
  prompt_byte_count: number;
  owner_id: string;
  scheduler_epoch: number;
  generation: number;
  state: RuntimeSessionState;
  version: number;
  process_id: number | null;
  exit_code: number | null;
  failure_code: string | null;
  failure_detail: string | null;
  last_output_sequence: number;
  output_checkpoint_sequence: number;
  output_checkpoint_hash: string | null;
  final_response_json: string | null;
  reported_usage_json: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  cancel_requested_at: string | null;
  cancelled_at: string | null;
  interrupted_at: string | null;
  completed_at: string | null;
}

interface RuntimeTerminalCommitRow {
  session_id: string;
  generation: number;
  scheduler_lease_name: string;
  owner_id: string;
  scheduler_epoch: number;
  expected_session_version: number;
  expected_state: RuntimeTerminalCommitInput["expectedState"];
  next_state: RuntimeTerminalCommitInput["nextState"];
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
  created_at: string;
  updated_at: string;
  committed_at: string | null;
}

interface RuntimeTerminalConsumerRow {
  consumer_id: RuntimeTerminalConsumerId;
  protocol_version: number;
  scan_after_sequence: number;
  state: "active" | "paused";
  version: number;
  created_at: string;
  updated_at: string;
}

interface RuntimeTerminalDeliveryRow {
  consumer_id: RuntimeTerminalConsumerId;
  outbox_sequence: number;
  event_id: string;
  aggregate_id: string;
  aggregate_version: number;
  state: "pending" | "claimed" | "deferred" | "acknowledged";
  claim_owner_id: string | null;
  claim_nonce_hash: string | null;
  claim_expires_at_ms: number | null;
  transition_owner_id: string | null;
  transition_nonce_hash: string | null;
  transition_claim_version: number | null;
  attempt_count: number;
  next_attempt_at_ms: number;
  failure_code: RuntimeTerminalFailureCode | null;
  acknowledged_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

interface RuntimeTerminalCandidateRow {
  sequence: number;
  event_id: string;
  aggregate_id: string;
  aggregate_version: number;
  event_type:
    | "runtime.session.completed"
    | "runtime.session.failed"
    | "runtime.session.cancelled"
    | "runtime.session.interrupted";
  payload_json: string | null;
  created_at: string;
}

interface RuntimeTerminalIntegrityEventRow {
  sequence: number;
  event_id: string;
  aggregate_id: string;
  aggregate_version: number;
  event_type: RuntimeTerminalCandidateRow["event_type"];
  payload_json: string;
  created_at: string;
  result_consumer: RuntimeResultConsumer;
  session_generation: number;
  session_state: RuntimeSessionState;
  session_exit_code: number | null;
  session_failure_code: string | null;
  delivery_count: number;
}

interface SqliteSchemaObjectRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

export interface AgentHostDatabaseOptions {
  migrationPermit?: AgentHostMigrationPermit;
  /** Test-only deterministic failure point used to prove coordinated rollback. */
  testMigrationFailureAfterVersion?: AgentHostMigrationId;
  /** Test-only legacy target used to construct exact migration fixtures. */
  testTargetSchemaVersion?: AgentHostMigrationId;
}

interface AssistantScheduleHistoryQueryMetrics {
  pageQueryKind: "head" | "cursor";
  pageRowCount: number;
  provenanceRowCount: number;
  provenanceSummaryRowCount: number;
  provenanceDetailRowCount: number;
  validatedActivationSegmentCount: number | null;
  validatedThroughVersion: number | null;
}

export class AgentHostDatabase {
  private readonly database: Database.Database;
  private readonly databaseLock:
    | OfflineMaintenanceLock
    | OnlineWriterLease;
  private readonly releaseDatabaseLockOnClose: boolean;
  private databaseLockReleased = false;
  private runtimeTerminationReceiptAuthority?:
    RuntimeTerminationReceiptAuthority;
  private runtimeControllerJournal?: RuntimeControllerJournalV5;
  private terminalSessionJournal?: TerminalSessionJournalV6;
  private terminalControllerJournal?: WindowsBrokerTerminalControllerJournal;
  private gitWorkspaceJournal?: GitWorkspaceJournalV7;
  private durableOrchestrationJournal?: DurableOrchestrationJournalV8;
  private durableForgeJournal?: DurableForgeJournalV8;
  private remoteAccessJournal?: RemoteAccessJournalV9;
  private lastAssistantScheduleHistoryQueryMetrics?:
    AssistantScheduleHistoryQueryMetrics;
  readonly schemaVersion: number;

  constructor(
    readonly filePath: string,
    options: AgentHostDatabaseOptions = {},
  ) {
    const resolved = path.resolve(filePath);
    mkdirSync(path.dirname(resolved), { recursive: true });
    const permitRecord = claimMigrationPermit(
      options.migrationPermit,
      resolved,
    );
    const targetSchemaVersion =
      permitRecord?.targetSchemaVersion ??
      options.testTargetSchemaVersion ??
      AGENT_HOST_SCHEMA_VERSION;
    const permittedLock = permitRecord?.maintenanceLock;
    this.databaseLock =
      permittedLock ?? acquireOnlineWriterLease(resolved);
    this.releaseDatabaseLockOnClose = permittedLock === undefined;
    try {
      const sourceExists = existsSync(resolved);
      let inspection: ExistingDatabaseInspection | undefined;
      try {
        inspection = sourceExists
          ? inspectExistingDatabaseBeforeWrite(resolved)
          : undefined;
      } catch (error) {
        if (permitRecord) throw migrationPreflightRequired();
        throw error;
      }
      if (permitRecord) {
        if (
          !inspection ||
          inspection.sourceSchemaVersion < 1 ||
          inspection.sourceSchemaVersion >= targetSchemaVersion
        ) {
          throw migrationPreflightRequired();
        }
        validateMigrationPermitRecord(
          permitRecord,
          resolved,
          inspection,
        );
      } else if (
        inspection &&
        inspection.sourceSchemaVersion >= 1 &&
        inspection.sourceSchemaVersion < targetSchemaVersion
      ) {
        throw migrationPreflightRequired();
      }
      this.database = new Database(resolved);
      try {
        this.database.function(
          "ari_assistant_schedule_pause_boundary_valid",
          { deterministic: true, directOnly: true },
          assistantSchedulePauseBoundaryValid,
        );
        this.database.function(
          "ari_assistant_schedule_lifecycle_next_state",
          { deterministic: true, directOnly: true },
          assistantScheduleLifecycleNextState,
        );
        this.database.pragma("foreign_keys = ON");
        this.database.pragma("busy_timeout = 5000");
        this.database.pragma("synchronous = FULL");
        this.database.pragma("journal_mode = WAL");
        this.database.pragma("wal_autocheckpoint = 1000");
        this.schemaVersion = this.applyMigrations(
          resolved,
          options,
          targetSchemaVersion,
        );
        this.assertIntegrity();
      } catch (error) {
        try {
          this.database.pragma("wal_checkpoint(TRUNCATE)");
        } catch {
          // Closing remains mandatory; the coordinator owns rollback.
        } finally {
          this.database.close();
        }
        throw error;
      }
    } catch (error) {
      this.releaseOwnedDatabaseLock();
      throw error;
    }
  }

  journalMode(): string {
    return String(this.database.pragma("journal_mode", { simple: true }));
  }

  get assistantScheduleHistoryQueryMetricsForTest():
    AssistantScheduleHistoryQueryMetrics | undefined {
    return this.lastAssistantScheduleHistoryQueryMetrics
      ? { ...this.lastAssistantScheduleHistoryQueryMetrics }
      : undefined;
  }

  /**
   * Stable, non-secret namespace for sidecar bytes owned by this DB lineage.
   * The database's online-writer lease is the cross-process writer fence for
   * every sidecar rooted under this namespace.
   */
  assistantScheduleRequestNamespaceId(): string {
    return this.assistantScheduleRequestNamespaceBinding().namespaceId;
  }

  assertDatabaseLineageExecutionAllowed(): void {
    const quarantined = this.database.prepare(
      `SELECT aggregate_id
       FROM aggregate_states
       WHERE aggregate_type = 'assistant-request-store-owner-quarantine'
         AND state = 'quarantined'
       ORDER BY aggregate_id
       LIMIT 1`,
    ).get() as { aggregate_id: string } | undefined;
    if (quarantined) {
      throw new AgentHostError(
        "database_lineage_quarantined",
        "This database lineage is quarantined and cannot execute Agent Host work.",
        503,
      );
    }
  }

  assistantScheduleRequestNamespaceBinding(): {
    namespaceId: string;
    legacyPathNamespaceId: string;
    databaseId: string;
  } {
    const canonical = canonicalDatabasePath(path.resolve(this.filePath));
    const normalized = process.platform === "win32"
      ? canonical.toLocaleLowerCase("en-US")
      : canonical;
    const legacyPathNamespaceId = sha256(
      `ari:assistant-schedule-request-store:v1\0${normalized}`,
    );
    const databaseId = this.database.transaction(() => {
      const existing = this.database.prepare(
        `SELECT state, version, payload_json
         FROM aggregate_states
         WHERE aggregate_type = 'assistant-request-store-owner'
           AND aggregate_id = 'database'`,
      ).get() as {
        state: string;
        version: number;
        payload_json: string;
      } | undefined;
      if (existing) {
        if (existing.state !== "active" || existing.version !== 1) {
          throw new AgentHostIntegrityError(
            "The assistant request store database identity is invalid.",
          );
        }
        return parseAssistantRequestStoreDatabaseId(existing.payload_json);
      }
      const value = randomUUID();
      const timestamp = new Date().toISOString();
      this.database.prepare(
        `INSERT INTO aggregate_states(
           aggregate_type, aggregate_id, state, version,
           payload_json, updated_at
         ) VALUES (
           'assistant-request-store-owner', 'database', 'active', 1, ?, ?
         )`,
      ).run(canonicalJson({ schemaVersion: 1, databaseId: value }), timestamp);
      return value;
    })();
    return Object.freeze({
      namespaceId: sha256(
        `ari:assistant-schedule-request-store:v2\0${databaseId}`,
      ),
      legacyPathNamespaceId,
      databaseId,
    });
  }

  runtimeControllerJournalV5(): RuntimeControllerJournalV5 {
    if (this.schemaVersion < 5 || !this.database.open) {
      throw new AgentHostIntegrityError(
        "The schema-v5 runtime controller journal is unavailable.",
      );
    }
    this.runtimeControllerJournal ??=
      new RuntimeControllerJournalV5(this.database);
    return this.runtimeControllerJournal;
  }

  terminalSessionJournalV6(): TerminalSessionJournalV6 {
    if (this.schemaVersion < 6 || !this.database.open) {
      throw new AgentHostIntegrityError(
        "The schema-v6 terminal session journal is unavailable.",
      );
    }
    this.terminalSessionJournal ??=
      new TerminalSessionJournalV6(this.database);
    return this.terminalSessionJournal;
  }

  terminalControllerJournalV6(): WindowsBrokerTerminalControllerJournal {
    if (this.schemaVersion < 6 || !this.database.open) {
      throw new AgentHostIntegrityError(
        "The schema-v6 terminal controller journal is unavailable.",
      );
    }
    this.terminalControllerJournal ??=
      new WindowsBrokerTerminalControllerJournal(this.database);
    return this.terminalControllerJournal;
  }

  gitWorkspaceJournalV7(): GitWorkspaceJournalV7 {
    if (this.schemaVersion < 7 || !this.database.open) {
      throw new AgentHostIntegrityError(
        "The schema-v7 Git workspace journal is unavailable.",
      );
    }
    this.gitWorkspaceJournal ??= new GitWorkspaceJournalV7(this.database);
    return this.gitWorkspaceJournal;
  }

  orchestrationJournalV8(): DurableOrchestrationJournalV8 {
    if (this.schemaVersion < 8 || !this.database.open) {
      throw new AgentHostIntegrityError(
        "The schema-v8 orchestration journal is unavailable.",
      );
    }
    this.durableOrchestrationJournal ??=
      new DurableOrchestrationJournalV8(this.database);
    return this.durableOrchestrationJournal;
  }

  forgeJournalV8(): DurableForgeJournalV8 {
    if (this.schemaVersion < 8 || !this.database.open) {
      throw new AgentHostIntegrityError(
        "The schema-v8 Forge journal is unavailable.",
      );
    }
    this.durableForgeJournal ??= new DurableForgeJournalV8(this.database);
    return this.durableForgeJournal;
  }

  remoteAccessJournalV9(): RemoteAccessJournalV9 {
    if (this.schemaVersion < 9 || !this.database.open) {
      throw new AgentHostIntegrityError(
        "The schema-v9 remote access journal is unavailable.",
      );
    }
    this.remoteAccessJournal ??= new RemoteAccessJournalV9(this.database);
    return this.remoteAccessJournal;
  }

  executeIdempotentHostCommand<T>(
    method: string,
    idempotencyKey: string,
    commandPayload: unknown,
    execute: () => T,
  ): T {
    assertRuntimeIdentifier(method, "Host command method");
    assertRuntimeIdempotencyKey(idempotencyKey);
    const commandKey = durableCommandKey(idempotencyKey);
    const hash = payloadHash(commandPayload);
    return this.database.transaction(() => {
      const existing = this.database
        .prepare(
          `SELECT method, payload_hash, state, result_json
           FROM durable_commands WHERE idempotency_key = ?`,
        )
        .get(commandKey) as (CommandRow & { method: string }) | undefined;
      if (existing) {
        if (existing.method !== method || existing.payload_hash !== hash) {
          throw new AgentHostConflictError(
            "The idempotency key was already used with a different payload.",
          );
        }
        if (existing.state !== "completed" || !existing.result_json) {
          throw new AgentHostConflictError(
            "The idempotent Host command is not complete.",
          );
        }
        return JSON.parse(existing.result_json) as T;
      }
      const timestamp = new Date().toISOString();
      this.database
        .prepare(
          `INSERT INTO durable_commands(
             idempotency_key, method, payload_hash, state, created_at, updated_at
           ) VALUES (?, ?, ?, 'in_progress', ?, ?)`,
        )
        .run(commandKey, method, hash, timestamp, timestamp);
      const result = execute();
      this.database
        .prepare(
          `UPDATE durable_commands
           SET state = 'completed', result_json = ?, updated_at = ?
           WHERE idempotency_key = ? AND state = 'in_progress'`,
        )
        .run(canonicalJson(result), timestamp, commandKey);
      return result;
    }).immediate();
  }

  bindRuntimeTerminationReceiptAuthority(
    authority: RuntimeTerminationReceiptAuthority,
  ): void {
    if (
      !(authority instanceof RuntimeTerminationReceiptAuthority) ||
      (
        this.runtimeTerminationReceiptAuthority !== undefined &&
        this.runtimeTerminationReceiptAuthority !== authority
      )
    ) {
      throw new AgentHostIntegrityError(
        "The runtime termination proof authority is already bound.",
      );
    }
    this.runtimeTerminationReceiptAuthority = authority;
  }

  private verifiedRuntimeTerminationReceipts(
    input: readonly RuntimeTerminationReceipt[],
  ): Map<string, RuntimeTerminationReceipt> {
    if (!Array.isArray(input) || input.length > 1_000) {
      throw new AgentHostConflictError(
        "Runtime termination receipts exceed the recovery limit.",
      );
    }
    const receipts = new Map<string, RuntimeTerminationReceipt>();
    for (const receipt of input) {
      if (
        !this.runtimeTerminationReceiptAuthority ||
        !this.runtimeTerminationReceiptAuthority.verify(receipt)
      ) {
        throw new AgentHostConflictError(
          "A runtime termination receipt is not an issued process-local capability.",
        );
      }
      assertRuntimeIdentifier(receipt.sessionId, "Runtime receipt session ID");
      assertRuntimeIdentifier(
        receipt.schedulerLeaseName,
        "Runtime receipt scheduler lease name",
      );
      assertRuntimeIdentifier(receipt.ownerId, "Runtime receipt owner ID");
      assertRuntimeIdentifier(
        receipt.treeControllerIdentity,
        "Runtime receipt tree controller identity",
      );
      assertPositiveInteger(receipt.generation, "Runtime receipt generation");
      assertPositiveInteger(
        receipt.schedulerEpoch,
        "Runtime receipt scheduler epoch",
      );
      if (receipts.has(receipt.sessionId)) {
        throw new AgentHostConflictError(
          "Duplicate runtime termination receipts are not allowed.",
        );
      }
      receipts.set(receipt.sessionId, receipt);
    }
    return receipts;
  }

  assertIntegrity(): void {
    const result = String(this.database.pragma("quick_check", { simple: true }));
    if (result !== "ok") {
      throw new AgentHostIntegrityError("Agent Host database integrity check failed.");
    }
    const foreignKeyFailures = this.database.pragma(
      "foreign_key_check",
    ) as unknown[];
    if (foreignKeyFailures.length > 0) {
      throw new AgentHostIntegrityError(
        "Agent Host database foreign-key integrity check failed.",
      );
    }
    if (this.schemaVersion >= 4) {
      this.assertSchemaFourManifest();
      this.assertRuntimeTerminalConsumerIntegrity();
      this.assertPersistedRuntimeSessionIntegrity();
      this.assertRuntimeTerminalDeliveryIntegrity();
      this.assertRuntimeTerminalGraphIntegrity();
      this.assertRuntimeTerminalCommitIntegrity();
      const invalidTerminalDeliveries = this.database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM runtime_terminal_deliveries d
           LEFT JOIN outbox_events o
             ON o.sequence = d.outbox_sequence
            AND o.event_id = d.event_id
            AND o.aggregate_id = d.aggregate_id
            AND o.aggregate_version = d.aggregate_version
           LEFT JOIN runtime_sessions s
             ON s.session_id = o.aggregate_id
           WHERE o.sequence IS NULL
              OR o.aggregate_type <> 'runtime-session'
              OR o.event_type NOT IN (
                'runtime.session.completed',
                'runtime.session.failed',
                'runtime.session.cancelled',
                'runtime.session.interrupted'
              )
              OR s.session_id IS NULL
              OR s.result_consumer <> d.consumer_id`,
        )
        .get() as { count: number };
      if (invalidTerminalDeliveries.count > 0) {
        throw new AgentHostIntegrityError(
          "Runtime terminal delivery integrity check failed.",
        );
      }
      const missingTerminalDeliveries = this.database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM outbox_events o
           JOIN runtime_sessions s
             ON s.session_id = o.aggregate_id
           LEFT JOIN runtime_terminal_deliveries d
             ON d.consumer_id = 'ari-runtime-chat-v1'
            AND d.outbox_sequence = o.sequence
           WHERE s.result_consumer = 'ari-runtime-chat-v1'
             AND o.aggregate_type = 'runtime-session'
             AND o.event_type IN (
               'runtime.session.completed',
               'runtime.session.failed',
               'runtime.session.cancelled',
               'runtime.session.interrupted'
             )
             AND d.outbox_sequence IS NULL`,
        )
        .get() as { count: number };
      if (missingTerminalDeliveries.count > 0) {
        throw new AgentHostIntegrityError(
          "A Runtime Chat terminal event is missing its durable delivery.",
        );
      }
    }
    if (this.schemaVersion >= 5) {
      this.assertSchemaFiveManifest();
    }
  }

  private assertSchemaFourManifest(): void {
    const lookup = this.database.prepare(
      `SELECT type, name, tbl_name, sql
       FROM sqlite_schema WHERE name = ?`,
    );
    for (const expected of REQUIRED_SCHEMA_FOUR_OBJECTS) {
      const row = lookup.get(expected.name) as
        | SqliteSchemaObjectRow
        | undefined;
      if (
        !row ||
        row.type !== expected.type ||
        row.tbl_name !== expected.table ||
        typeof row.sql !== "string" ||
        expected.patterns.some((pattern) => !pattern.test(row.sql!))
      ) {
        throw new AgentHostIntegrityError(
          "The Agent Host schema v4 object manifest is invalid.",
        );
      }
    }
  }

  private assertSchemaFiveManifest(): void {
    const lookup = this.database.prepare(
      `SELECT COUNT(*) AS count
       FROM sqlite_schema
       WHERE name = ? AND name NOT LIKE 'sqlite_%'`,
    );
    for (const name of RUNTIME_CONTROLLER_SCHEMA_V5_REQUIRED_OBJECTS) {
      const row = lookup.get(name) as { count: number } | undefined;
      if (!row || row.count !== 1) {
        throw new AgentHostIntegrityError(
          "The Agent Host schema v5 object manifest is invalid.",
        );
      }
    }
  }

  private assertRuntimeTerminalConsumerIntegrity(): void {
    const rows = this.database
      .prepare(
        `SELECT consumer_id, protocol_version,
                scan_after_sequence, state, version,
                created_at, updated_at
         FROM runtime_terminal_consumers`,
      )
      .all() as RuntimeTerminalConsumerRow[];
    const maximumOutboxSequence = (
      this.database
        .prepare(
          "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM outbox_events",
        )
        .get() as { sequence: number }
    ).sequence;
    const row = rows[0];
    if (
      rows.length !== 1 ||
      !row ||
      row.consumer_id !== "ari-runtime-chat-v1" ||
      row.protocol_version !==
        RUNTIME_TERMINAL_CONSUMER_PROTOCOL_VERSION ||
      !isNonnegativeSafeInteger(row.scan_after_sequence) ||
      !isPositiveSafeInteger(row.version) ||
      !isNonnegativeSafeInteger(maximumOutboxSequence) ||
      row.scan_after_sequence > maximumOutboxSequence ||
      (row.state !== "active" && row.state !== "paused") ||
      !isPersistedTimestamp(row.created_at) ||
      !isPersistedTimestamp(row.updated_at)
    ) {
      throw new AgentHostIntegrityError(
        "The Runtime terminal consumer singleton is invalid.",
      );
    }
  }

  private assertPersistedRuntimeSessionIntegrity(): void {
    const invalidBounds = this.database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM runtime_sessions
         WHERE length(session_id) NOT BETWEEN 1 AND 200
            OR length(runtime_profile_id) NOT BETWEEN 1 AND 200
            OR length(model_profile_id) NOT BETWEEN 1 AND 200
            OR length(project_id) NOT BETWEEN 1 AND 200
            OR length(thread_id) NOT BETWEEN 1 AND 200
            OR (run_id IS NOT NULL AND length(run_id) NOT BETWEEN 1 AND 200)
            OR (task_id IS NOT NULL AND length(task_id) NOT BETWEEN 1 AND 200)
            OR (attempt_id IS NOT NULL AND length(attempt_id) NOT BETWEEN 1 AND 200)
            OR (agent_session_id IS NOT NULL AND length(agent_session_id) NOT BETWEEN 1 AND 200)
            OR length(workspace_binding_id) NOT BETWEEN 1 AND 200
            OR length(permission_policy_id) NOT BETWEEN 1 AND 200
            OR length(permission_policy_hash) <> 64
            OR length(prompt_hash) <> 64
            OR length(owner_id) NOT BETWEEN 1 AND 200
            OR length(requested_model) NOT BETWEEN 1 AND 300
            OR length(resolved_model) NOT BETWEEN 1 AND 300
            OR (failure_code IS NOT NULL AND length(failure_code) NOT BETWEEN 1 AND 160)
            OR (failure_detail IS NOT NULL AND
                length(CAST(failure_detail AS BLOB)) > ?)
            OR (output_checkpoint_hash IS NOT NULL AND
                length(output_checkpoint_hash) <> 64)
            OR (final_response_json IS NOT NULL AND
                length(CAST(final_response_json AS BLOB)) > ?)
            OR (reported_usage_json IS NOT NULL AND
                length(CAST(reported_usage_json AS BLOB)) > ?)
            OR length(created_at) > 64
            OR length(updated_at) > 64
            OR (started_at IS NOT NULL AND length(started_at) > 64)
            OR (cancel_requested_at IS NOT NULL AND length(cancel_requested_at) > 64)
            OR (cancelled_at IS NOT NULL AND length(cancelled_at) > 64)
            OR (interrupted_at IS NOT NULL AND length(interrupted_at) > 64)
            OR (completed_at IS NOT NULL AND length(completed_at) > 64)`,
      )
      .get(
        MAX_RUNTIME_PERSISTED_FAILURE_DETAIL_BYTES,
        MAX_RUNTIME_PERSISTED_FINAL_RESPONSE_JSON_BYTES,
        MAX_RUNTIME_PERSISTED_USAGE_JSON_BYTES,
      ) as { count: number };
    if (invalidBounds.count > 0) {
      throw new AgentHostIntegrityError(
        "Persisted Runtime session data exceeds its safe bounds.",
      );
    }

    const rows = this.database
      .prepare(`SELECT ${RUNTIME_SESSION_COLUMNS} FROM runtime_sessions`)
      .iterate() as IterableIterator<RuntimeSessionRow>;
    for (const row of rows) {
      try {
        const record = runtimeSession(row);
        const {
          ownerId: _ownerId,
          schedulerEpoch: _schedulerEpoch,
          ...publicRecord
        } = record;
        const parsed = runtimeSessionRecordSchema.safeParse(
          publicRecord,
        );
        if (!parsed.success) {
          throw parsed.error;
        }
        if (
          !isRuntimeIdentifier(row.owner_id) ||
          !isPositiveSafeInteger(row.scheduler_epoch) ||
          (
            row.result_consumer === "ari-runtime-chat-v1" &&
            (!row.attempt_id || !row.agent_session_id)
          ) ||
          (
            row.state !== "failed" &&
            row.state !== "interrupted" &&
            row.failure_code !== null
          )
        ) {
          throw new Error("invalid persisted Runtime session");
        }
        if (record.sanitizedReportedUsage) {
          assertRuntimeReportedUsage(
            record.sanitizedReportedUsage,
          );
        }
      } catch {
        throw new AgentHostIntegrityError(
          "A persisted Runtime session is invalid.",
        );
      }
    }
  }

  private assertRuntimeTerminalDeliveryIntegrity(): void {
    const rows = this.database
      .prepare(
        `SELECT ${RUNTIME_TERMINAL_DELIVERY_COLUMNS}
         FROM runtime_terminal_deliveries`,
      )
      .iterate() as IterableIterator<RuntimeTerminalDeliveryRow>;
    for (const row of rows) {
      if (
        row.consumer_id !== "ari-runtime-chat-v1" ||
        !isPositiveSafeInteger(row.outbox_sequence) ||
        !isRuntimeTerminalIdentifier(row.event_id) ||
        !isRuntimeTerminalIdentifier(row.aggregate_id) ||
        !isPositiveSafeInteger(row.aggregate_version) ||
        !isPositiveSafeInteger(row.version) ||
        !isNonnegativeSafeInteger(row.attempt_count) ||
        !isDateRangeInteger(row.next_attempt_at_ms) ||
        (
          row.claim_owner_id !== null &&
          !isRuntimeIdentifier(row.claim_owner_id)
        ) ||
        (
          row.claim_nonce_hash !== null &&
          !isSha256Hex(row.claim_nonce_hash)
        ) ||
        (
          row.claim_expires_at_ms !== null &&
          !isDateRangeInteger(row.claim_expires_at_ms)
        ) ||
        (
          row.transition_owner_id !== null &&
          !isRuntimeIdentifier(row.transition_owner_id)
        ) ||
        (
          row.transition_nonce_hash !== null &&
          !isSha256Hex(row.transition_nonce_hash)
        ) ||
        (
          row.transition_claim_version !== null &&
          !isPositiveSafeInteger(row.transition_claim_version)
        ) ||
        !isPersistedTimestamp(row.created_at) ||
        !isPersistedTimestamp(row.updated_at) ||
        (
          row.acknowledged_at !== null &&
          !isPersistedTimestamp(row.acknowledged_at)
        )
      ) {
        throw new AgentHostIntegrityError(
          "A persisted Runtime terminal delivery is invalid.",
        );
      }
    }
  }

  private assertRuntimeTerminalGraphIntegrity(): void {
    const invalidCardinality = this.database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM runtime_sessions s
         LEFT JOIN (
           SELECT aggregate_id, COUNT(*) AS event_count
           FROM outbox_events
           WHERE aggregate_type = 'runtime-session'
             AND event_type IN (
               'runtime.session.completed',
               'runtime.session.failed',
               'runtime.session.cancelled',
               'runtime.session.interrupted'
             )
           GROUP BY aggregate_id
         ) terminal ON terminal.aggregate_id = s.session_id
         WHERE COALESCE(terminal.event_count, 0) <>
           CASE WHEN s.state IN (
             'completed', 'failed', 'cancelled', 'interrupted'
           ) THEN 1 ELSE 0 END`,
      )
      .get() as { count: number };
    const invalidEvents = this.database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM outbox_events o
         LEFT JOIN runtime_sessions s
           ON s.session_id = o.aggregate_id
         WHERE o.event_type IN (
           'runtime.session.completed',
           'runtime.session.failed',
           'runtime.session.cancelled',
           'runtime.session.interrupted'
         )
           AND (
             o.aggregate_type <> 'runtime-session'
             OR s.session_id IS NULL
             OR o.aggregate_version <> s.version
             OR o.event_type <> 'runtime.session.' || s.state
           )`,
      )
      .get() as { count: number };
    const invalidPayloadBounds = this.database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM outbox_events
         WHERE event_type IN (
           'runtime.session.completed',
           'runtime.session.failed',
           'runtime.session.cancelled',
           'runtime.session.interrupted'
         )
           AND (
             length(CAST(payload_json AS BLOB)) > ?
             OR json_valid(payload_json) <> 1
           )`,
      )
      .get(MAX_RUNTIME_TERMINAL_PAYLOAD_BYTES) as {
        count: number;
      };
    if (
      invalidCardinality.count > 0 ||
      invalidEvents.count > 0 ||
      invalidPayloadBounds.count > 0
    ) {
      throw new AgentHostIntegrityError(
        "The Runtime terminal session/outbox graph is invalid.",
      );
    }

    const rows = this.database
      .prepare(
        `SELECT o.sequence, o.event_id, o.aggregate_id,
                o.aggregate_version, o.event_type,
                o.payload_json, o.created_at,
                s.result_consumer,
                s.generation AS session_generation,
                s.state AS session_state,
                s.exit_code AS session_exit_code,
                s.failure_code AS session_failure_code,
                (
                  SELECT COUNT(*)
                  FROM runtime_terminal_deliveries d
                  WHERE d.outbox_sequence = o.sequence
                ) AS delivery_count
         FROM outbox_events o
         JOIN runtime_sessions s ON s.session_id = o.aggregate_id
         WHERE o.aggregate_type = 'runtime-session'
           AND o.event_type IN (
             'runtime.session.completed',
             'runtime.session.failed',
             'runtime.session.cancelled',
             'runtime.session.interrupted'
           )`,
      )
      .iterate() as IterableIterator<RuntimeTerminalIntegrityEventRow>;
    for (const row of rows) {
      if (
        !isPositiveSafeInteger(row.sequence) ||
        !isRuntimeTerminalIdentifier(row.event_id) ||
        !isRuntimeTerminalIdentifier(row.aggregate_id) ||
        !isPositiveSafeInteger(row.aggregate_version) ||
        !isPersistedTimestamp(row.created_at)
      ) {
        throw new AgentHostIntegrityError(
          "A persisted Runtime terminal outbox record is invalid.",
        );
      }
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        throw new AgentHostIntegrityError(
          "A persisted Runtime terminal payload is not valid JSON.",
        );
      }
      const parsed = runtimeTerminalEventPayloadSchema.safeParse(
        payload,
      );
      if (!parsed.success) {
        if (
          row.result_consumer === "ari-runtime-chat-v1" &&
          row.delivery_count === 1
        ) {
          continue;
        }
        throw new AgentHostIntegrityError(
          "A non-consumable Runtime terminal payload is invalid.",
        );
      }
      const payloadExitCode =
        "exitCode" in parsed.data
          ? parsed.data.exitCode
          : undefined;
      const payloadFailureCode =
        "failureCode" in parsed.data
          ? parsed.data.failureCode
          : undefined;
      if (
        parsed.data.sessionId !== row.aggregate_id ||
        parsed.data.generation !== row.session_generation ||
        parsed.data.state !== row.session_state ||
        payloadExitCode !==
          (row.session_exit_code ?? undefined) ||
        payloadFailureCode !==
          (row.session_failure_code ?? undefined)
      ) {
        throw new AgentHostIntegrityError(
          "A Runtime terminal payload does not match its session.",
        );
      }
    }
  }

  private assertRuntimeTerminalCommitIntegrity(): void {
    const invalidBounds = this.database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM runtime_terminal_commits
         WHERE length(session_id) NOT BETWEEN 1 AND 200
            OR length(scheduler_lease_name) NOT BETWEEN 1 AND 200
            OR length(owner_id) NOT BETWEEN 1 AND 200
            OR (failure_code IS NOT NULL AND length(failure_code) NOT BETWEEN 1 AND 160)
            OR (failure_detail IS NOT NULL AND
                length(CAST(failure_detail AS BLOB)) > ?)
            OR (output_checkpoint_hash IS NOT NULL AND
                length(output_checkpoint_hash) <> 64)
            OR (terminal_frame_hash IS NOT NULL AND
                length(terminal_frame_hash) <> 64)
            OR (final_response_json IS NOT NULL AND
                length(CAST(final_response_json AS BLOB)) > ?)
            OR length(CAST(reported_usage_json AS BLOB)) > ?
            OR length(payload_hash) <> 64
            OR length(created_at) > 64
            OR length(updated_at) > 64
            OR (committed_at IS NOT NULL AND length(committed_at) > 64)`,
      )
      .get(
        MAX_RUNTIME_PERSISTED_FAILURE_DETAIL_BYTES,
        MAX_RUNTIME_PERSISTED_FINAL_RESPONSE_JSON_BYTES,
        MAX_RUNTIME_PERSISTED_USAGE_JSON_BYTES,
      ) as { count: number };
    if (invalidBounds.count > 0) {
      throw new AgentHostIntegrityError(
        "Persisted Runtime terminal commit data exceeds its safe bounds.",
      );
    }

    const rows = this.database
      .prepare(
        `SELECT ${RUNTIME_TERMINAL_COMMIT_COLUMNS}
         FROM runtime_terminal_commits`,
      )
      .iterate() as IterableIterator<RuntimeTerminalCommitRow>;
    for (const row of rows) {
      let commit: RuntimeTerminalCommitRecord;
      try {
        commit = runtimeTerminalCommit(row);
      } catch {
        throw new AgentHostIntegrityError(
          "A persisted Runtime terminal commit is invalid.",
        );
      }
      const session = this.runtimeSessionRow(commit.sessionId);
      if (
        !session ||
        !isPersistedTimestamp(commit.createdAt) ||
        !isPersistedTimestamp(commit.updatedAt) ||
        (
          commit.committedAt !== undefined &&
          !isPersistedTimestamp(commit.committedAt)
        ) ||
        session.generation !== commit.generation ||
        session.owner_id !== commit.ownerId ||
        session.scheduler_epoch !== commit.schedulerEpoch
      ) {
        throw new AgentHostIntegrityError(
          "A Runtime terminal commit does not match its session.",
        );
      }
      if (commit.state === "pending") {
        if (
          session.state !== commit.expectedState ||
          session.version !== commit.expectedVersion
        ) {
          throw new AgentHostIntegrityError(
            "A pending Runtime terminal commit lost its session fence.",
          );
        }
        continue;
      }
      if (
        commit.committedSessionVersion === undefined ||
        commit.outboxSequence === undefined ||
        !isPositiveSafeInteger(commit.committedSessionVersion) ||
        !isPositiveSafeInteger(commit.outboxSequence) ||
        commit.committedSessionVersion !==
          commit.expectedVersion + 1 ||
        session.state !== commit.nextState ||
        session.version !== commit.committedSessionVersion
      ) {
        throw new AgentHostIntegrityError(
          "A committed Runtime terminal result lost its session fence.",
        );
      }
      const outbox = this.database
        .prepare(
          `SELECT aggregate_type, aggregate_id,
                  aggregate_version, event_type
           FROM outbox_events WHERE sequence = ?`,
        )
        .get(commit.outboxSequence) as
          | {
              aggregate_type: string;
              aggregate_id: string;
              aggregate_version: number;
              event_type: string;
            }
          | undefined;
      if (
        !outbox ||
        outbox.aggregate_type !== "runtime-session" ||
        outbox.aggregate_id !== commit.sessionId ||
        outbox.aggregate_version !==
          commit.committedSessionVersion ||
        outbox.event_type !==
          `runtime.session.${commit.nextState}`
      ) {
        throw new AgentHostIntegrityError(
          "A committed Runtime terminal result lost its outbox event.",
        );
      }
    }
  }

  registerHost(hostId: string, processId: number, startedAt: string): void {
    this.database
      .prepare(
        `INSERT INTO host_instances(host_id, process_id, started_at, heartbeat_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(host_id) DO UPDATE SET
           process_id = excluded.process_id,
           started_at = excluded.started_at,
           heartbeat_at = excluded.heartbeat_at`,
      )
      .run(hostId, processId, startedAt, startedAt);
  }

  heartbeatHost(hostId: string, timestamp = new Date().toISOString()): boolean {
    const result = this.database
      .prepare("UPDATE host_instances SET heartbeat_at = ? WHERE host_id = ?")
      .run(timestamp, hostId);
    return result.changes === 1;
  }

  acquireLease(
    leaseName: string,
    ownerId: string,
    ttlMs: number,
    nowMs = Date.now(),
  ): LeaseResult {
    assertPositiveDuration(ttlMs);
    return this.database.transaction(() => {
      const current = this.database
        .prepare("SELECT lease_name, owner_id, epoch, expires_at_ms FROM scheduler_leases WHERE lease_name = ?")
        .get(leaseName) as LeaseRow | undefined;

      if (current && current.owner_id !== ownerId && current.expires_at_ms > nowMs) {
        return leaseResult(current, false);
      }

      const epoch = current
        ? current.owner_id === ownerId && current.expires_at_ms > nowMs
          ? current.epoch
          : current.epoch + 1
        : 1;
      const expiresAtMs = nowMs + ttlMs;
      const updatedAt = new Date(nowMs).toISOString();
      this.database
        .prepare(
          `INSERT INTO scheduler_leases(lease_name, owner_id, epoch, expires_at_ms, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(lease_name) DO UPDATE SET
             owner_id = excluded.owner_id,
             epoch = excluded.epoch,
             expires_at_ms = excluded.expires_at_ms,
             updated_at = excluded.updated_at`,
        )
        .run(leaseName, ownerId, epoch, expiresAtMs, updatedAt);
      return leaseResult(
        { lease_name: leaseName, owner_id: ownerId, epoch, expires_at_ms: expiresAtMs },
        true,
      );
    }).immediate();
  }

  /**
   * Acquires a lease without extending an already-held lease. This makes a
   * retried recovery-begin RPC return the exact same fence and expiry.
   */
  acquireStableLease(
    leaseName: string,
    ownerId: string,
    ttlMs: number,
    nowMs = Date.now(),
  ): LeaseResult {
    assertPositiveDuration(ttlMs);
    return this.database.transaction(() => {
      const current = this.database
        .prepare(
          "SELECT lease_name, owner_id, epoch, expires_at_ms FROM scheduler_leases WHERE lease_name = ?",
        )
        .get(leaseName) as LeaseRow | undefined;
      if (current?.owner_id === ownerId && current.expires_at_ms > nowMs) {
        return leaseResult(current, true);
      }
      if (current && current.expires_at_ms > nowMs) {
        return { acquired: false, leaseName };
      }

      const epoch = current ? current.epoch + 1 : 1;
      const expiresAtMs = nowMs + ttlMs;
      this.database
        .prepare(
          `INSERT INTO scheduler_leases(lease_name, owner_id, epoch, expires_at_ms, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(lease_name) DO UPDATE SET
             owner_id = excluded.owner_id,
             epoch = excluded.epoch,
             expires_at_ms = excluded.expires_at_ms,
             updated_at = excluded.updated_at`,
        )
        .run(
          leaseName,
          ownerId,
          epoch,
          expiresAtMs,
          new Date(nowMs).toISOString(),
        );
      return leaseResult(
        { lease_name: leaseName, owner_id: ownerId, epoch, expires_at_ms: expiresAtMs },
        true,
      );
    }).immediate();
  }

  renewLease(
    leaseName: string,
    ownerId: string,
    epoch: number,
    ttlMs: number,
    nowMs = Date.now(),
  ): LeaseResult {
    assertPositiveDuration(ttlMs);
    const expiresAtMs = nowMs + ttlMs;
    const result = this.database
      .prepare(
        `UPDATE scheduler_leases
         SET expires_at_ms = ?, updated_at = ?
         WHERE lease_name = ? AND owner_id = ? AND epoch = ? AND expires_at_ms > ?`,
      )
      .run(expiresAtMs, new Date(nowMs).toISOString(), leaseName, ownerId, epoch, nowMs);
    if (result.changes !== 1) {
      return { acquired: false, leaseName };
    }
    return leaseResult(
      { lease_name: leaseName, owner_id: ownerId, epoch, expires_at_ms: expiresAtMs },
      true,
    );
  }

  releaseLease(leaseName: string, ownerId: string, epoch: number): boolean {
    return (
      this.database
        .prepare(
          `UPDATE scheduler_leases
           SET expires_at_ms = 0, updated_at = ?
           WHERE lease_name = ? AND owner_id = ? AND epoch = ?`,
        )
        .run(new Date().toISOString(), leaseName, ownerId, epoch)
        .changes === 1
    );
  }

  currentLease(leaseName: string, nowMs = Date.now()): LeaseResult {
    const row = this.database
      .prepare("SELECT lease_name, owner_id, epoch, expires_at_ms FROM scheduler_leases WHERE lease_name = ?")
      .get(leaseName) as LeaseRow | undefined;
    return row && row.expires_at_ms > nowMs
      ? leaseResult(row, true)
      : { acquired: false, leaseName };
  }

  enqueueJob(input: {
    jobId: string;
    jobType: string;
    payload: unknown;
    recoveryPolicy?: QueueJobRecord["recoveryPolicy"];
    availableAtMs?: number;
  }): QueueJobRecord {
    const nowMs = Date.now();
    const availableAtMs = input.availableAtMs ?? nowMs;
    const recoveryPolicy = input.recoveryPolicy ?? "retry";
    const payload = canonicalJson(input.payload);
    return this.database.transaction(() => {
      const current = this.database
        .prepare(
          `SELECT job_id, job_type, payload_json, state, recovery_policy,
                  available_at_ms,
                  lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                  created_at, updated_at
           FROM queue_jobs WHERE job_id = ?`,
        )
        .get(input.jobId) as QueueJobRow | undefined;
      if (current) {
        if (
          current.job_type !== input.jobType ||
          current.payload_json !== payload ||
          current.recovery_policy !== recoveryPolicy
        ) {
          throw new AgentHostConflictError("The queue job ID was already used with a different payload.");
        }
        return queueJob(current);
      }
      const now = new Date(nowMs).toISOString();
      this.database
        .prepare(
          `INSERT INTO queue_jobs(
             job_id, job_type, payload_json, state, recovery_policy,
             available_at_ms, created_at, updated_at
           ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`,
        )
        .run(
          input.jobId,
          input.jobType,
          payload,
          recoveryPolicy,
          availableAtMs,
          now,
          now,
        );
      return queueJob(
        this.database
          .prepare(
            `SELECT job_id, job_type, payload_json, state, recovery_policy,
                    available_at_ms,
                    lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                    created_at, updated_at
             FROM queue_jobs WHERE job_id = ?`,
          )
          .get(input.jobId) as QueueJobRow,
      );
    }).immediate();
  }

  claimJobs(input: {
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    limit?: number;
    jobLeaseMs?: number;
    nowMs?: number;
  }): QueueJobRecord[] {
    const nowMs = input.nowMs ?? Date.now();
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 1)));
    const leaseMs = input.jobLeaseMs ?? 30_000;
    assertPositiveDuration(leaseMs);
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      const rows = this.database
        .prepare(
          `SELECT job_id, job_type, payload_json, state, recovery_policy,
                  available_at_ms,
                  lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                  created_at, updated_at
           FROM queue_jobs
           WHERE state = 'queued' AND available_at_ms <= ?
           ORDER BY available_at_ms ASC, created_at ASC, job_id ASC
           LIMIT ?`,
        )
        .all(nowMs, limit) as QueueJobRow[];
      const expiresAtMs = nowMs + leaseMs;
      const now = new Date(nowMs).toISOString();
      const update = this.database.prepare(
        `UPDATE queue_jobs
         SET state = 'running', lease_owner_id = ?, lease_epoch = ?,
             lease_expires_at_ms = ?, attempt_count = attempt_count + 1, updated_at = ?
         WHERE job_id = ? AND state = 'queued'`,
      );
      const claimed: QueueJobRecord[] = [];
      for (const row of rows) {
        if (update.run(input.ownerId, input.epoch, expiresAtMs, now, row.job_id).changes !== 1) {
          continue;
        }
        claimed.push(
          queueJob({
            ...row,
            state: "running",
            lease_owner_id: input.ownerId,
            lease_epoch: input.epoch,
            lease_expires_at_ms: expiresAtMs,
            attempt_count: row.attempt_count + 1,
            updated_at: now,
          }),
        );
      }
      return claimed;
    }).immediate();
  }

  claimJobsByType(input: {
    jobType: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    limit?: number;
    jobLeaseMs?: number;
    nowMs?: number;
  }): QueueJobRecord[] {
    assertRuntimeIdentifier(input.jobType, "Queue job type");
    const nowMs = input.nowMs ?? Date.now();
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 1)));
    const leaseMs = input.jobLeaseMs ?? 30_000;
    assertPositiveDuration(leaseMs);
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      const rows = this.database
        .prepare(
          `SELECT job_id, job_type, payload_json, state, recovery_policy,
                  available_at_ms, lease_owner_id, lease_epoch,
                  lease_expires_at_ms, attempt_count, created_at, updated_at
           FROM queue_jobs
           WHERE state = 'queued' AND job_type = ? AND available_at_ms <= ?
           ORDER BY available_at_ms ASC, created_at ASC, job_id ASC
           LIMIT ?`,
        )
        .all(input.jobType, nowMs, limit) as QueueJobRow[];
      const expiresAtMs = nowMs + leaseMs;
      const now = new Date(nowMs).toISOString();
      const update = this.database.prepare(
        `UPDATE queue_jobs
         SET state = 'running', lease_owner_id = ?, lease_epoch = ?,
             lease_expires_at_ms = ?, attempt_count = attempt_count + 1,
             updated_at = ?
         WHERE job_id = ? AND state = 'queued' AND job_type = ?`,
      );
      return rows.flatMap((row) =>
        update.run(
          input.ownerId,
          input.epoch,
          expiresAtMs,
          now,
          row.job_id,
          input.jobType,
        ).changes === 1
          ? [queueJob({
              ...row,
              state: "running",
              lease_owner_id: input.ownerId,
              lease_epoch: input.epoch,
              lease_expires_at_ms: expiresAtMs,
              attempt_count: row.attempt_count + 1,
              updated_at: now,
            })]
          : [],
      );
    }).immediate();
  }

  claimJob(input: {
    jobId: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    jobLeaseMs?: number;
    nowMs?: number;
  }): QueueJobRecord | undefined {
    const nowMs = input.nowMs ?? Date.now();
    const leaseMs = input.jobLeaseMs ?? 30_000;
    assertPositiveDuration(leaseMs);
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      const expiresAtMs = nowMs + leaseMs;
      const now = new Date(nowMs).toISOString();
      const result = this.database
        .prepare(
          `UPDATE queue_jobs
           SET state = 'running', lease_owner_id = ?, lease_epoch = ?,
               lease_expires_at_ms = ?, attempt_count = attempt_count + 1,
               updated_at = ?
           WHERE job_id = ? AND state = 'queued' AND available_at_ms <= ?`,
        )
        .run(
          input.ownerId,
          input.epoch,
          expiresAtMs,
          now,
          input.jobId,
          nowMs,
        );
      if (result.changes !== 1) return undefined;
      const row = this.database
        .prepare(
          `SELECT job_id, job_type, payload_json, state, recovery_policy,
                  available_at_ms,
                  lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                  created_at, updated_at
           FROM queue_jobs WHERE job_id = ?`,
        )
        .get(input.jobId) as QueueJobRow;
      return queueJob(row);
    }).immediate();
  }

  renewRuntimeJobClaim(input: {
    jobId: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    jobLeaseMs: number;
    nowMs?: number;
  }): QueueJobRecord | undefined {
    const nowMs = input.nowMs ?? Date.now();
    assertPositiveDuration(input.jobLeaseMs);
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      const now = new Date(nowMs).toISOString();
      const expiresAtMs = nowMs + input.jobLeaseMs;
      const renewed = this.database
        .prepare(
          `UPDATE queue_jobs
           SET lease_expires_at_ms = ?, updated_at = ?
           WHERE job_id = ? AND job_type = 'runtime.session.start'
             AND recovery_policy = 'interrupt' AND state = 'running'
             AND lease_owner_id = ? AND lease_epoch = ?`,
        )
        .run(
          expiresAtMs,
          now,
          input.jobId,
          input.ownerId,
          input.epoch,
        );
      if (renewed.changes !== 1) return undefined;
      const row = this.database
        .prepare(
          `SELECT job_id, job_type, payload_json, state, recovery_policy,
                  available_at_ms,
                  lease_owner_id, lease_epoch, lease_expires_at_ms,
                  attempt_count, created_at, updated_at
           FROM queue_jobs WHERE job_id = ?`,
        )
        .get(input.jobId) as QueueJobRow;
      return queueJob(row);
    }).immediate();
  }

  completeJob(input: {
    jobId: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    nowMs?: number;
  }): boolean {
    return this.finishJob({ ...input, nextState: "completed" });
  }

  renewClaimedJob(input: {
    jobId: string;
    jobType: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    attemptCount: number;
    jobLeaseMs: number;
    nowMs?: number;
  }): QueueJobRecord | undefined {
    assertRuntimeIdentifier(input.jobType, "Queue job type");
    assertPositiveInteger(input.attemptCount, "Queue job attempt count");
    assertPositiveDuration(input.jobLeaseMs);
    const nowMs = input.nowMs ?? Date.now();
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      const expiresAtMs = nowMs + input.jobLeaseMs;
      const now = new Date(nowMs).toISOString();
      const renewed = this.database
        .prepare(
          `UPDATE queue_jobs
           SET lease_expires_at_ms = ?, updated_at = ?
           WHERE job_id = ? AND job_type = ? AND state = 'running'
             AND lease_owner_id = ? AND lease_epoch = ?
             AND attempt_count = ? AND lease_expires_at_ms > ?`,
        )
        .run(
          expiresAtMs,
          now,
          input.jobId,
          input.jobType,
          input.ownerId,
          input.epoch,
          input.attemptCount,
          nowMs,
        );
      if (renewed.changes !== 1) return undefined;
      const row = this.database
        .prepare(
          `SELECT job_id, job_type, payload_json, state, recovery_policy,
                  available_at_ms, lease_owner_id, lease_epoch,
                  lease_expires_at_ms, attempt_count, created_at, updated_at
           FROM queue_jobs WHERE job_id = ?`,
        )
        .get(input.jobId) as QueueJobRow;
      return queueJob(row);
    }).immediate();
  }

  completeClaimedJob(input: {
    jobId: string;
    jobType: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    attemptCount: number;
    nowMs?: number;
  }): boolean {
    assertRuntimeIdentifier(input.jobType, "Queue job type");
    assertPositiveInteger(input.attemptCount, "Queue job attempt count");
    const nowMs = input.nowMs ?? Date.now();
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      return this.database
        .prepare(
          `UPDATE queue_jobs
           SET state = 'completed', lease_owner_id = NULL,
               lease_epoch = NULL, lease_expires_at_ms = NULL, updated_at = ?
           WHERE job_id = ? AND job_type = ? AND state = 'running'
             AND lease_owner_id = ? AND lease_epoch = ?
             AND attempt_count = ? AND lease_expires_at_ms > ?`,
        )
        .run(
          new Date(nowMs).toISOString(),
          input.jobId,
          input.jobType,
          input.ownerId,
          input.epoch,
          input.attemptCount,
          nowMs,
        ).changes === 1;
    }).immediate();
  }

  deferClaimedJob(input: {
    jobId: string;
    jobType: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    attemptCount: number;
    retryDelayMs: number;
    nowMs?: number;
  }): boolean {
    assertRuntimeIdentifier(input.jobType, "Queue job type");
    assertPositiveInteger(input.attemptCount, "Queue job attempt count");
    assertPositiveDuration(input.retryDelayMs);
    const nowMs = input.nowMs ?? Date.now();
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      return this.database
        .prepare(
          `UPDATE queue_jobs
           SET state = 'queued', available_at_ms = ?, lease_owner_id = NULL,
               lease_epoch = NULL, lease_expires_at_ms = NULL, updated_at = ?
           WHERE job_id = ? AND job_type = ? AND state = 'running'
             AND recovery_policy = 'retry' AND lease_owner_id = ?
             AND lease_epoch = ? AND attempt_count = ?
             AND lease_expires_at_ms > ?`,
        )
        .run(
          nowMs + input.retryDelayMs,
          new Date(nowMs).toISOString(),
          input.jobId,
          input.jobType,
          input.ownerId,
          input.epoch,
          input.attemptCount,
          nowMs,
        ).changes === 1;
    }).immediate();
  }

  failJob(input: {
    jobId: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    retryDelayMs?: number;
    nowMs?: number;
  }): boolean {
    const nowMs = input.nowMs ?? Date.now();
    if (input.retryDelayMs !== undefined && input.retryDelayMs < 0) {
      throw new AgentHostConflictError("Retry delay cannot be negative.");
    }
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      const retry = input.retryDelayMs !== undefined;
      const result = this.database
        .prepare(
          `UPDATE queue_jobs
           SET state = CASE
                 WHEN ? = 1 AND recovery_policy = 'retry' THEN 'queued'
                 ELSE 'failed'
               END,
               available_at_ms = CASE
                 WHEN ? = 1 AND recovery_policy = 'retry' THEN ?
                 ELSE ?
               END,
               lease_owner_id = NULL,
               lease_epoch = NULL, lease_expires_at_ms = NULL, updated_at = ?
           WHERE job_id = ? AND state = 'running'
             AND lease_owner_id = ? AND lease_epoch = ? AND lease_expires_at_ms > ?`,
        )
        .run(
          retry ? 1 : 0,
          retry ? 1 : 0,
          retry ? nowMs + input.retryDelayMs! : nowMs,
          nowMs,
          new Date(nowMs).toISOString(),
          input.jobId,
          input.ownerId,
          input.epoch,
          nowMs,
        );
      return result.changes === 1;
    }).immediate();
  }

  recoverExpiredJobs(input: {
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    nowMs?: number;
  }): number {
    assertRuntimeIdentifier(input.schedulerLeaseName, "Scheduler lease name");
    assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
    assertPositiveInteger(input.epoch, "Scheduler epoch");
    const nowMs = input.nowMs ?? Date.now();
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      return this.database
        .prepare(
          `UPDATE queue_jobs
           SET state = CASE recovery_policy
                 WHEN 'retry' THEN 'queued'
                 ELSE 'failed'
               END,
               available_at_ms = ?, lease_owner_id = NULL,
               lease_epoch = NULL, lease_expires_at_ms = NULL,
               updated_at = ?
           WHERE state = 'running' AND lease_expires_at_ms <= ?
             AND NOT EXISTS (
               SELECT 1
               FROM runtime_sessions
               WHERE queue_jobs.job_id =
                 'runtime:' || runtime_sessions.session_id
                AND runtime_sessions.state IN ('queued', 'starting', 'running', 'cancelling')
             )`,
        )
        .run(
          nowMs,
          new Date(nowMs).toISOString(),
          nowMs,
        ).changes;
    }).immediate();
  }

  getJob(jobId: string): QueueJobRecord | undefined {
    const row = this.database
      .prepare(
        `SELECT job_id, job_type, payload_json, state, recovery_policy,
                available_at_ms,
                lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                created_at, updated_at
         FROM queue_jobs WHERE job_id = ?`,
      )
      .get(jobId) as QueueJobRow | undefined;
    return row ? queueJob(row) : undefined;
  }

  createRuntimeSession(
    input: RuntimeSessionStartInput,
  ): RuntimeSessionStartResult {
    assertRuntimeSessionStartInput(input);
    const toolGrant = normalizedRuntimeToolGrant(input.toolGrant);
    const generation = input.generation ?? 1;
    const commandPayload = {
      sessionId: input.sessionId,
      runtimeKind: input.runtimeKind,
      resultConsumer: input.resultConsumer,
      runtimeProfileId: input.runtimeProfileId,
      runtimeProfileRevision: input.runtimeProfileRevision,
      modelProfileId: input.modelProfileId,
      modelProfileRevision: input.modelProfileRevision,
      projectId: input.projectId,
      threadId: input.threadId,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      ...(input.agentSessionId ? { agentSessionId: input.agentSessionId } : {}),
      workspaceBindingId: input.workspaceBindingId,
      permissionPolicyId: input.permissionPolicyId,
      permissionPolicyHash: input.permissionPolicyHash,
      toolGrant,
      effectiveSandbox: input.effectiveSandbox,
      requestedModel: input.requestedModel,
      resolvedModel: input.resolvedModel,
      requestedReasoning: input.requestedReasoning,
      resolvedReasoning: input.resolvedReasoning,
      promptHash: input.promptHash,
      promptByteCount: input.promptByteCount,
      generation,
    };
    const jobId = runtimeSessionJobId(input.sessionId);
    const queuePayload = {
      sessionId: input.sessionId,
      runtimeKind: input.runtimeKind,
      resultConsumer: input.resultConsumer,
      runtimeProfileId: input.runtimeProfileId,
      runtimeProfileRevision: input.runtimeProfileRevision,
      modelProfileId: input.modelProfileId,
      modelProfileRevision: input.modelProfileRevision,
      projectId: input.projectId,
      threadId: input.threadId,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      ...(input.agentSessionId ? { agentSessionId: input.agentSessionId } : {}),
      workspaceBindingId: input.workspaceBindingId,
      permissionPolicyId: input.permissionPolicyId,
      permissionPolicyHash: input.permissionPolicyHash,
      toolGrant,
      effectiveSandbox: input.effectiveSandbox,
      requestedModel: input.requestedModel,
      resolvedModel: input.resolvedModel,
      requestedReasoning: input.requestedReasoning,
      resolvedReasoning: input.resolvedReasoning,
      promptHash: input.promptHash,
      promptByteCount: input.promptByteCount,
      ownerId: input.ownerId,
      schedulerEpoch: input.schedulerEpoch,
      generation,
    };
    const hash = payloadHash(commandPayload);
    return this.database.transaction(() => {
      const replay = this.replayRuntimeCommand<RuntimeSessionStartResult>(
        input.idempotencyKey,
        hash,
      );
      if (replay) return { ...replay, replayed: true };

      const nowMs = input.nowMs ?? Date.now();
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        nowMs,
      );
      const existingSession = this.runtimeSessionRow(input.sessionId);
      if (existingSession) {
        throw new AgentHostConflictError(
          "The runtime session ID is already in use.",
        );
      }
      const activeRuntimeCount = this.database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM runtime_sessions
           WHERE state IN ('queued', 'starting', 'running', 'cancelling')`,
        )
        .get() as { count: number };
      if (activeRuntimeCount.count >= MAX_ACTIVE_RUNTIME_SESSIONS) {
        throw new AgentHostError(
          "runtime_capacity_exceeded",
          "The Agent Host active runtime session limit was reached.",
          503,
        );
      }

      const now = new Date(nowMs).toISOString();
      this.insertRuntimeCommand(
        "runtime.session.start",
        input.idempotencyKey,
        hash,
        now,
      );
      this.database
        .prepare(
          `INSERT INTO runtime_sessions(
             session_id, runtime_kind, result_consumer,
             runtime_profile_id, runtime_profile_revision,
             model_profile_id, model_profile_revision,
              project_id, thread_id, run_id, task_id, attempt_id, agent_session_id,
              workspace_binding_id, permission_policy_id, permission_policy_hash,
              effective_sandbox,
              requested_model, resolved_model, requested_reasoning, resolved_reasoning,
             prompt_hash, prompt_byte_count,
             owner_id, scheduler_epoch, generation, state, version, created_at, updated_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?,
             ?, ?, ?, 'queued', 1, ?, ?
           )`,
        )
        .run(
          input.sessionId,
          input.runtimeKind,
          input.resultConsumer,
          input.runtimeProfileId,
          input.runtimeProfileRevision,
          input.modelProfileId,
          input.modelProfileRevision,
          input.projectId,
          input.threadId,
          input.runId ?? null,
          input.taskId ?? null,
          input.attemptId ?? null,
          input.agentSessionId ?? null,
          input.workspaceBindingId,
          input.permissionPolicyId,
          input.permissionPolicyHash,
          input.effectiveSandbox,
          input.requestedModel,
          input.resolvedModel,
          input.requestedReasoning,
          input.resolvedReasoning,
          input.promptHash,
          input.promptByteCount,
          input.ownerId,
          input.schedulerEpoch,
          generation,
          now,
          now,
        );
      this.database
        .prepare(
          `INSERT INTO queue_jobs(
             job_id, job_type, payload_json, state, recovery_policy,
             available_at_ms, created_at, updated_at
           ) VALUES (?, 'runtime.session.start', ?, 'queued', 'interrupt', ?, ?, ?)`,
        )
        .run(jobId, canonicalJson(queuePayload), nowMs, now, now);
      const event = this.appendRuntimeSessionEvent(
        input.sessionId,
        1,
        "runtime.session.queued",
        {
          sessionId: input.sessionId,
          jobId,
          state: "queued",
          generation,
          toolGrant,
        },
        now,
      );
      const result: RuntimeSessionStartResult = {
        session: runtimeSession(this.runtimeSessionRow(input.sessionId)!),
        jobId,
        eventId: event.eventId,
        outboxSequence: event.sequence,
        replayed: false,
      };
      this.completeRuntimeCommand(input.idempotencyKey, result, now);
      return result;
    }).immediate();
  }

  getRuntimeSession(sessionId: string): RuntimeSessionRecord | undefined {
    assertRuntimeIdentifier(sessionId, "Runtime session ID");
    const row = this.runtimeSessionRow(sessionId);
    return row ? runtimeSession(row) : undefined;
  }

  replayRuntimeCancellation(
    input: RuntimeCancellationIntentInput,
  ): RuntimeCancellationIntentResult | undefined {
    assertRuntimeCancellationIntentInput(input);
    const hash = payloadHash(runtimeCancellationIntentPayload(input));
    return this.database.transaction(() => {
      const replay =
        this.replayRuntimeCommand<RuntimeCancellationIntentResult>(
          input.idempotencyKey,
          hash,
        );
      return replay
        ? this.authoritativeRuntimeCancellationReplay(
            input,
            replay,
          )
        : undefined;
    })();
  }

  requestRuntimeCancellation(
    input: RuntimeCancellationIntentInput,
  ): RuntimeCancellationIntentResult {
    assertRuntimeCancellationIntentInput(input);
    const commandPayload =
      runtimeCancellationIntentPayload(input);
    const hash = payloadHash(commandPayload);
    return this.database.transaction(() => {
      const replay =
        this.replayRuntimeCommand<RuntimeCancellationIntentResult>(
          input.idempotencyKey,
          hash,
        );
      if (replay) {
        return this.authoritativeRuntimeCancellationReplay(
          input,
          replay,
        );
      }

      const nowMs = input.nowMs ?? Date.now();
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        nowMs,
      );
      const current = this.runtimeSessionRow(input.sessionId);
      if (!current) {
        throw new AgentHostConflictError(
          "The runtime session does not exist.",
        );
      }
      if (
        current.owner_id !== input.ownerId ||
        current.scheduler_epoch !== input.schedulerEpoch ||
        current.generation !== input.generation ||
        current.version < input.expectedVersion
      ) {
        throw new AgentHostConflictError(
          "The runtime cancellation fence is stale.",
        );
      }
      if (
        (current.agent_session_id ?? undefined) !==
          input.expectedAgentSessionId ||
        current.permission_policy_hash !==
          input.expectedPermissionPolicyHash ||
        current.workspace_binding_id !==
          input.expectedWorkspaceBindingId
      ) {
        throw new AgentHostConflictError(
          "The runtime cancellation provenance changed.",
        );
      }
      if (this.runtimeTerminalCommitRow(input.sessionId)) {
        throw new AgentHostConflictError(
          "A sealed runtime terminal result blocks cancellation.",
        );
      }
      if (
        current.state !== "starting" &&
        current.state !== "running" &&
        current.state !== "cancelling"
      ) {
        throw new AgentHostConflictError(
          "The runtime session cannot accept cancellation.",
        );
      }

      const now = new Date(nowMs).toISOString();
      this.insertRuntimeCommand(
        "runtime.session.cancel-intent",
        input.idempotencyKey,
        hash,
        now,
      );
      if (current.state === "cancelling") {
        if (
          input.lastOutputSequence !==
            current.last_output_sequence ||
          input.outputCheckpoint.sequence !==
            current.output_checkpoint_sequence ||
          (input.outputCheckpoint.hash ?? null) !==
            current.output_checkpoint_hash
        ) {
          throw new AgentHostConflictError(
            "The runtime cancellation checkpoint changed.",
          );
        }
        const result: RuntimeCancellationIntentResult = {
          session: runtimeSession(current),
          intentAccepted: false,
          replayed: false,
        };
        this.completeRuntimeCommand(
          input.idempotencyKey,
          result,
          now,
        );
        return result;
      }

      const transition: RuntimeSessionTransitionInput = {
        sessionId: input.sessionId,
        expectedState: current.state,
        nextState: "cancelling",
        schedulerLeaseName: input.schedulerLeaseName,
        ownerId: input.ownerId,
        schedulerEpoch: input.schedulerEpoch,
        generation: input.generation,
        expectedVersion: current.version,
        idempotencyKey: input.idempotencyKey,
        lastOutputSequence: input.lastOutputSequence,
        outputCheckpoint: input.outputCheckpoint,
      };
      assertRuntimeTransition(current, transition);
      if (
        this.database
          .prepare(
            `UPDATE runtime_sessions
             SET state = 'cancelling', version = version + 1,
                 last_output_sequence = ?,
                 output_checkpoint_sequence = ?,
                 output_checkpoint_hash = ?,
                 cancel_requested_at = COALESCE(cancel_requested_at, ?),
                 updated_at = ?
             WHERE session_id = ? AND state = ? AND owner_id = ?
               AND scheduler_epoch = ? AND generation = ? AND version = ?`,
          )
          .run(
            input.lastOutputSequence,
            input.outputCheckpoint.sequence,
            input.outputCheckpoint.hash ?? null,
            now,
            now,
            input.sessionId,
            current.state,
            input.ownerId,
            input.schedulerEpoch,
            input.generation,
            current.version,
          ).changes !== 1
      ) {
        throw new AgentHostConflictError(
          "The runtime session changed before cancellation intent.",
        );
      }
      const session = runtimeSession(
        this.runtimeSessionRow(input.sessionId)!,
      );
      const event = this.appendRuntimeSessionEvent(
        input.sessionId,
        session.version,
        "runtime.session.cancelling",
        {
          sessionId: input.sessionId,
          state: "cancelling",
          generation: input.generation,
        },
        now,
      );
      const result: RuntimeCancellationIntentResult = {
        session,
        intentAccepted: true,
        eventId: event.eventId,
        outboxSequence: event.sequence,
        replayed: false,
      };
      this.completeRuntimeCommand(
        input.idempotencyKey,
        result,
        now,
      );
      return result;
    }).immediate();
  }

  private authoritativeRuntimeCancellationReplay(
    input: RuntimeCancellationIntentInput,
    replay: RuntimeCancellationIntentResult,
  ): RuntimeCancellationIntentResult {
    const nowMs = input.nowMs ?? Date.now();
    this.assertLeaseFence(
      input.schedulerLeaseName,
      input.ownerId,
      input.schedulerEpoch,
      nowMs,
    );
    const current = this.runtimeSessionRow(input.sessionId);
    if (!current) {
      throw new AgentHostConflictError(
        "The runtime session does not exist.",
      );
    }
    if (
      current.owner_id !== input.ownerId ||
      current.scheduler_epoch !== input.schedulerEpoch ||
      current.generation !== input.generation ||
      current.version < input.expectedVersion
    ) {
      throw new AgentHostConflictError(
        "The runtime cancellation fence is stale.",
      );
    }
    if (
      (current.agent_session_id ?? undefined) !==
        input.expectedAgentSessionId ||
      current.permission_policy_hash !==
        input.expectedPermissionPolicyHash ||
      current.workspace_binding_id !==
        input.expectedWorkspaceBindingId
    ) {
      throw new AgentHostConflictError(
        "The runtime cancellation provenance changed.",
      );
    }
    if (
      current.state !== "cancelling" &&
      !isTerminalRuntimeState(current.state)
    ) {
      throw new AgentHostConflictError(
        "The replayed cancellation no longer matches the runtime session state.",
      );
    }

    const session = runtimeSession(current);
    return {
      ...replay,
      session,
      intentAccepted:
        current.state === "cancelling" &&
        replay.intentAccepted,
      replayed: true,
    };
  }

  sealRuntimeTerminalCommit(
    input: RuntimeTerminalCommitInput,
  ): RuntimeTerminalCommitSealResult {
    assertRuntimeTerminalCommitInput(input);
    const commitPayload = runtimeTerminalCommitPayload(input);
    const hash = payloadHash(commitPayload);
    return this.database.transaction(() => {
      const nowMs = input.nowMs ?? Date.now();
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        nowMs,
      );
      const current = this.runtimeSessionRow(input.sessionId);
      if (!current) {
        throw new AgentHostConflictError(
          "The runtime session does not exist.",
        );
      }
      if (
        current.owner_id !== input.ownerId ||
        current.scheduler_epoch !== input.schedulerEpoch ||
        current.generation !== input.generation ||
        current.version !== input.expectedVersion
      ) {
        throw new AgentHostConflictError(
          "The runtime terminal commit fence is stale.",
        );
      }
      if (current.state !== input.expectedState) {
        throw new AgentHostConflictError(
          "The runtime session state changed before terminal sealing.",
        );
      }
      assertRuntimeTransition(current, terminalTransitionInput(input));
      const claimedJob = this.database
        .prepare(
          `SELECT job_id FROM queue_jobs
           WHERE job_id = ? AND job_type = 'runtime.session.start'
             AND recovery_policy = 'interrupt'
             AND state = 'running'
             AND lease_owner_id = ? AND lease_epoch = ?
             AND lease_expires_at_ms > ?`,
        )
        .get(
          runtimeSessionJobId(input.sessionId),
          input.ownerId,
          input.schedulerEpoch,
          nowMs,
        ) as { job_id: string } | undefined;
      if (!claimedJob) {
        throw new AgentHostConflictError(
          "The runtime job fence changed before terminal sealing.",
        );
      }

      const existing = this.runtimeTerminalCommitRow(input.sessionId);
      if (existing) {
        const commit = runtimeTerminalCommit(existing);
        if (commit.payloadHash !== hash) {
          throw new AgentHostConflictError(
            "A different runtime terminal result is already sealed.",
          );
        }
        return { commit, replayed: true };
      }

      const now = new Date(nowMs).toISOString();
      this.database
        .prepare(
          `INSERT INTO runtime_terminal_commits(
             session_id, generation, scheduler_lease_name,
             owner_id, scheduler_epoch, expected_session_version,
             expected_state, next_state, exit_code,
             failure_code, failure_detail, last_output_sequence,
             output_checkpoint_sequence, output_checkpoint_hash,
             terminal_frame_sequence, terminal_frame_hash,
             final_response_json,
             reported_usage_json, payload_hash, created_at, updated_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           )`,
        )
        .run(
          input.sessionId,
          input.generation,
          input.schedulerLeaseName,
          input.ownerId,
          input.schedulerEpoch,
          input.expectedVersion,
          input.expectedState,
          input.nextState,
          input.exitCode,
          input.failureCode ?? null,
          input.sanitizedFailureDetail ?? null,
          input.lastOutputSequence,
          input.outputCheckpoint.sequence,
          input.outputCheckpoint.hash ?? null,
          input.terminalFrameSequence ?? null,
          input.terminalFrameHash ?? null,
          input.sanitizedFinalResponse
            ? canonicalJson(input.sanitizedFinalResponse)
            : null,
          canonicalJson(input.sanitizedReportedUsage),
          hash,
          now,
          now,
        );
      return {
        commit: runtimeTerminalCommit(
          this.runtimeTerminalCommitRow(input.sessionId)!,
        ),
        replayed: false,
      };
    }).immediate();
  }

  getRuntimeTerminalCommit(
    sessionId: string,
  ): RuntimeTerminalCommitRecord | undefined {
    assertRuntimeIdentifier(sessionId, "Runtime session ID");
    const row = this.runtimeTerminalCommitRow(sessionId);
    return row ? runtimeTerminalCommit(row) : undefined;
  }

  transitionRuntimeSession(
    input: RuntimeSessionTransitionInput,
  ): RuntimeSessionTransitionResult {
    assertRuntimeSessionTransitionInput(input);
    const commandPayload = {
      sessionId: input.sessionId,
      expectedState: input.expectedState,
      nextState: input.nextState,
      schedulerLeaseName: input.schedulerLeaseName,
      ownerId: input.ownerId,
      schedulerEpoch: input.schedulerEpoch,
      generation: input.generation,
      ...(input.expectedVersion !== undefined
        ? { expectedVersion: input.expectedVersion }
        : {}),
      ...(input.processId !== undefined ? { processId: input.processId } : {}),
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(input.failureCode ? { failureCode: input.failureCode } : {}),
      ...(input.sanitizedFailureDetail
        ? { sanitizedFailureDetail: input.sanitizedFailureDetail }
        : {}),
      ...(input.lastOutputSequence !== undefined
        ? { lastOutputSequence: input.lastOutputSequence }
        : {}),
      ...(input.outputCheckpoint
        ? { outputCheckpoint: input.outputCheckpoint }
        : {}),
      ...(input.terminalFrameSequence !== undefined
        ? {
            terminalFrameSequence:
              input.terminalFrameSequence,
          }
        : {}),
      ...(input.terminalFrameHash !== undefined
        ? { terminalFrameHash: input.terminalFrameHash }
        : {}),
      ...(input.sanitizedFinalResponse
        ? { sanitizedFinalResponse: input.sanitizedFinalResponse }
        : {}),
      ...(input.sanitizedReportedUsage
        ? { sanitizedReportedUsage: input.sanitizedReportedUsage }
        : {}),
      ...(input.terminalJobState
        ? { terminalJobState: input.terminalJobState }
        : {}),
      ...(input.terminalCommitHash
        ? { terminalCommitHash: input.terminalCommitHash }
        : {}),
    };
    const hash = payloadHash(commandPayload);
    return this.database.transaction(() => {
      const replay = this.replayRuntimeCommand<RuntimeSessionTransitionResult>(
        input.idempotencyKey,
        hash,
      );
      if (replay) return { ...replay, replayed: true };

      const nowMs = input.nowMs ?? Date.now();
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        nowMs,
      );
      const current = this.runtimeSessionRow(input.sessionId);
      if (!current) {
        throw new AgentHostConflictError("The runtime session does not exist.");
      }
      if (
        current.owner_id !== input.ownerId ||
        current.scheduler_epoch !== input.schedulerEpoch ||
        current.generation !== input.generation
      ) {
        throw new AgentHostConflictError(
          "The runtime session fence is stale.",
        );
      }
      if (current.state !== input.expectedState) {
        throw new AgentHostConflictError(
          "The runtime session state changed before transition.",
        );
      }
      if (
        input.expectedVersion !== undefined &&
        current.version !== input.expectedVersion
      ) {
        throw new AgentHostConflictError(
          "The runtime session version changed before transition.",
        );
      }
      assertRuntimeTransition(current, input);
      if (input.terminalCommitHash) {
        this.assertMatchingRuntimeTerminalCommit(
          current,
          input,
          input.terminalCommitHash,
        );
      } else if (this.runtimeTerminalCommitRow(input.sessionId)) {
        throw new AgentHostConflictError(
          "A sealed runtime terminal result blocks further state changes.",
        );
      }

      const now = new Date(nowMs).toISOString();
      this.insertRuntimeCommand(
        "runtime.session.transition",
        input.idempotencyKey,
        hash,
        now,
      );
      const processId =
        input.nextState === "running"
          ? input.processId!
          : current.process_id;
      const terminal = isTerminalRuntimeState(input.nextState);
      const lastOutputSequence =
        input.lastOutputSequence ?? current.last_output_sequence;
      const checkpointSequence =
        input.outputCheckpoint?.sequence ??
        current.output_checkpoint_sequence;
      const checkpointHash =
        input.outputCheckpoint?.hash ??
        current.output_checkpoint_hash;
      const result = this.database
        .prepare(
          `UPDATE runtime_sessions
           SET state = ?, version = version + 1,
               process_id = ?, exit_code = ?, failure_code = ?, failure_detail = ?,
               last_output_sequence = ?, output_checkpoint_sequence = ?,
               output_checkpoint_hash = ?, final_response_json = ?,
               reported_usage_json = ?,
               updated_at = ?,
               started_at = CASE WHEN ? = 'running' THEN COALESCE(started_at, ?) ELSE started_at END,
               cancel_requested_at = CASE WHEN ? = 'cancelling'
                 THEN COALESCE(cancel_requested_at, ?) ELSE cancel_requested_at END,
               cancelled_at = CASE WHEN ? = 'cancelled'
                 THEN COALESCE(cancelled_at, ?) ELSE cancelled_at END,
               interrupted_at = CASE WHEN ? = 'interrupted'
                 THEN COALESCE(interrupted_at, ?) ELSE interrupted_at END,
               completed_at = CASE WHEN ? = 1 THEN COALESCE(completed_at, ?) ELSE completed_at END
           WHERE session_id = ? AND state = ? AND owner_id = ?
             AND scheduler_epoch = ? AND generation = ?
             AND (? IS NULL OR version = ?)`,
        )
        .run(
          input.nextState,
          processId,
          terminal ? input.exitCode ?? null : null,
          terminal ? input.failureCode ?? null : null,
          terminal ? input.sanitizedFailureDetail ?? null : null,
          lastOutputSequence,
          checkpointSequence,
          checkpointHash,
          terminal && input.sanitizedFinalResponse
            ? canonicalJson(input.sanitizedFinalResponse)
            : current.final_response_json,
          terminal && input.sanitizedReportedUsage
            ? canonicalJson(input.sanitizedReportedUsage)
            : current.reported_usage_json,
          now,
          input.nextState,
          now,
          input.nextState,
          now,
          input.nextState,
          now,
          input.nextState,
          now,
          terminal ? 1 : 0,
          now,
          input.sessionId,
          input.expectedState,
          input.ownerId,
          input.schedulerEpoch,
          input.generation,
          input.expectedVersion ?? null,
          input.expectedVersion ?? null,
        );
      if (result.changes !== 1) {
        throw new AgentHostConflictError(
          "The runtime session changed before transition.",
        );
      }
      if (
        input.terminalJobState &&
        !this.finishClaimedJob({
          jobId: runtimeSessionJobId(input.sessionId),
          ownerId: input.ownerId,
          epoch: input.schedulerEpoch,
          nextState: input.terminalJobState,
          nowMs,
        })
      ) {
        throw new AgentHostConflictError(
          "The runtime session job changed before terminal transition.",
        );
      }
      const updated = runtimeSession(this.runtimeSessionRow(input.sessionId)!);
      const event = this.appendRuntimeSessionEvent(
        input.sessionId,
        updated.version,
        `runtime.session.${input.nextState}`,
        {
          sessionId: input.sessionId,
          state: input.nextState,
          generation: input.generation,
          ...(terminal && input.exitCode !== undefined
            ? { exitCode: input.exitCode }
            : {}),
          ...(terminal && input.failureCode
            ? { failureCode: input.failureCode }
            : {}),
        },
        now,
      );
      if (input.terminalCommitHash) {
        const committed = this.database
          .prepare(
            `UPDATE runtime_terminal_commits
             SET commit_state = 'committed',
                 committed_session_version = ?,
                 outbox_sequence = ?,
                 committed_at = ?, updated_at = ?
             WHERE session_id = ? AND payload_hash = ?
               AND commit_state = 'pending'`,
          )
          .run(
            updated.version,
            event.sequence,
            now,
            now,
            input.sessionId,
            input.terminalCommitHash,
          );
        if (committed.changes !== 1) {
          throw new AgentHostConflictError(
            "The sealed runtime terminal result changed before commit.",
          );
        }
      }
      const transition: RuntimeSessionTransitionResult = {
        session: updated,
        eventId: event.eventId,
        outboxSequence: event.sequence,
        replayed: false,
      };
      this.completeRuntimeCommand(input.idempotencyKey, transition, now);
      return transition;
    }).immediate();
  }

  listPendingRuntimeTerminalCommits(
    schedulerLeaseName: string,
    limit = 100,
  ): RuntimeTerminalCommitRecord[] {
    assertRuntimeIdentifier(schedulerLeaseName, "Scheduler lease name");
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      throw new AgentHostConflictError(
        "The runtime terminal recovery page size is invalid.",
      );
    }
    return (
      this.database
        .prepare(
          `SELECT ${RUNTIME_TERMINAL_COMMIT_COLUMNS}
           FROM runtime_terminal_commits
           WHERE commit_state = 'pending'
             AND scheduler_lease_name = ?
           ORDER BY created_at ASC, session_id ASC
           LIMIT ?`,
        )
        .all(
          schedulerLeaseName,
          limit,
        ) as RuntimeTerminalCommitRow[]
    ).map(runtimeTerminalCommit);
  }

  recoverSealedRuntimeTerminalCommit(input: {
    sessionId: string;
    generation: number;
    payloadHash: string;
    schedulerLeaseName: string;
    ownerId: string;
    schedulerEpoch: number;
    nowMs?: number;
  }): RuntimeSessionRecord {
    assertRuntimeIdentifier(input.sessionId, "Runtime session ID");
    assertPositiveInteger(input.generation, "Runtime generation");
    assertRuntimeHash(input.payloadHash, "Runtime terminal commit hash");
    assertRuntimeIdentifier(input.schedulerLeaseName, "Scheduler lease name");
    assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
    assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
    const nowMs = input.nowMs ?? Date.now();
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        nowMs,
      );
      const row = this.database
        .prepare(
          `SELECT ${RUNTIME_TERMINAL_COMMIT_COLUMNS}
           FROM runtime_terminal_commits
           WHERE session_id = ? AND generation = ?
             AND payload_hash = ? AND commit_state = 'pending'`,
        )
        .get(
          input.sessionId,
          input.generation,
          input.payloadHash,
        ) as RuntimeTerminalCommitRow | undefined;
      if (!row) {
        throw new AgentHostConflictError(
          "The sealed runtime terminal result is unavailable.",
        );
      }
      const commit = runtimeTerminalCommit(row);
      const current = this.runtimeSessionRow(commit.sessionId);
      if (!current) {
        throw new AgentHostIntegrityError(
          "A sealed runtime terminal result has no session.",
        );
      }
      if (
        input.schedulerEpoch <= commit.schedulerEpoch ||
        commit.schedulerLeaseName !== input.schedulerLeaseName ||
        current.owner_id !== commit.ownerId ||
        current.scheduler_epoch !== commit.schedulerEpoch ||
        current.generation !== commit.generation ||
        current.state !== commit.expectedState ||
        current.version !== commit.expectedVersion
      ) {
        throw new AgentHostIntegrityError(
          "A sealed runtime terminal result does not match its session fence.",
        );
      }
      assertRuntimeTransition(
        current,
        terminalTransitionInput(commit),
      );
      const now = new Date(nowMs).toISOString();
      if (
        this.database
          .prepare(
            `UPDATE runtime_sessions
             SET state = ?, version = version + 1,
                 exit_code = ?, failure_code = ?, failure_detail = ?,
                 last_output_sequence = ?,
                 output_checkpoint_sequence = ?,
                 output_checkpoint_hash = ?,
                 final_response_json = ?,
                 reported_usage_json = ?,
                 updated_at = ?,
                 cancelled_at = CASE WHEN ? = 'cancelled'
                   THEN COALESCE(cancelled_at, ?) ELSE cancelled_at END,
                 completed_at = COALESCE(completed_at, ?)
             WHERE session_id = ? AND state = ? AND owner_id = ?
               AND scheduler_epoch = ? AND generation = ? AND version = ?`,
          )
          .run(
            commit.nextState,
            commit.exitCode,
            commit.failureCode ?? null,
            commit.sanitizedFailureDetail ?? null,
            commit.lastOutputSequence,
            commit.outputCheckpoint.sequence,
            commit.outputCheckpoint.hash ?? null,
            commit.sanitizedFinalResponse
              ? canonicalJson(commit.sanitizedFinalResponse)
              : null,
            canonicalJson(commit.sanitizedReportedUsage),
            now,
            commit.nextState,
            now,
            now,
            commit.sessionId,
            commit.expectedState,
            commit.ownerId,
            commit.schedulerEpoch,
            commit.generation,
            commit.expectedVersion,
          ).changes !== 1
      ) {
        throw new AgentHostConflictError(
          "The runtime session changed during terminal recovery.",
        );
      }
      if (
        this.database
          .prepare(
            `UPDATE queue_jobs
             SET state = ?, lease_owner_id = NULL, lease_epoch = NULL,
                 lease_expires_at_ms = NULL, updated_at = ?
             WHERE job_id = ? AND state = 'running'
               AND job_type = 'runtime.session.start'
               AND recovery_policy = 'interrupt'
               AND lease_owner_id = ? AND lease_epoch = ?`,
          )
          .run(
            commit.nextState,
            now,
            runtimeSessionJobId(commit.sessionId),
            commit.ownerId,
            commit.schedulerEpoch,
          ).changes !== 1
      ) {
        throw new AgentHostConflictError(
          "The runtime job changed during terminal recovery.",
        );
      }
      const updated = runtimeSession(
        this.runtimeSessionRow(commit.sessionId)!,
      );
      const event = this.appendRuntimeSessionEvent(
        commit.sessionId,
        updated.version,
        `runtime.session.${commit.nextState}`,
        {
          sessionId: commit.sessionId,
          state: commit.nextState,
          generation: commit.generation,
          exitCode: commit.exitCode,
          ...(commit.failureCode
            ? { failureCode: commit.failureCode }
            : {}),
        },
        now,
      );
      if (
        this.database
          .prepare(
            `UPDATE runtime_terminal_commits
             SET commit_state = 'committed',
                 committed_session_version = ?,
                 outbox_sequence = ?,
                 committed_at = ?, updated_at = ?
             WHERE session_id = ? AND generation = ?
               AND payload_hash = ? AND commit_state = 'pending'`,
          )
          .run(
            updated.version,
            event.sequence,
            now,
            now,
            commit.sessionId,
            commit.generation,
            commit.payloadHash,
          ).changes !== 1
      ) {
        throw new AgentHostConflictError(
          "The sealed runtime terminal result changed during recovery.",
        );
      }
      return updated;
    }).immediate();
  }

  interruptStaleRuntimeSessions(input: {
    schedulerLeaseName: string;
    ownerId: string;
    schedulerEpoch: number;
    nowMs?: number;
  }): RuntimeSessionRecord[] {
    return this.reconcileStaleRuntimeSessions({
      ...input,
      receipts: [],
    }).interrupted;
  }

  reconcileOwnedTerminatedRuntimeSessions(input: {
    schedulerLeaseName: string;
    ownerId: string;
    schedulerEpoch: number;
    receipts: readonly RuntimeTerminationReceipt[];
    nowMs?: number;
  }): RuntimeLeaseRecoveryResult {
    assertRuntimeIdentifier(input.schedulerLeaseName, "Scheduler lease name");
    assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
    assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
    const receipts = this.verifiedRuntimeTerminationReceipts(
      input.receipts,
    );
    const nowMs = input.nowMs ?? Date.now();
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        nowMs,
      );
      const recoverable: Array<{
        row: RuntimeSessionRow;
        job: QueueJobRow;
      }> = [];
      for (const receipt of receipts.values()) {
        const row = this.runtimeSessionRow(receipt.sessionId);
        if (
          !row ||
          receipt.schedulerLeaseName !== input.schedulerLeaseName ||
          receipt.ownerId !== input.ownerId ||
          receipt.schedulerEpoch !== input.schedulerEpoch ||
          row.owner_id !== input.ownerId ||
          row.scheduler_epoch !== input.schedulerEpoch ||
          row.generation !== receipt.generation ||
          (
            row.state !== "starting" &&
            row.state !== "running" &&
            row.state !== "cancelling"
          )
        ) {
          throw new AgentHostConflictError(
            "A current-fence runtime termination receipt does not match durable ownership.",
          );
        }
        const pendingTerminal = this.database
          .prepare(
            `SELECT 1 AS present
             FROM runtime_terminal_commits
             WHERE session_id = ? AND generation = ?
               AND commit_state = 'pending'`,
          )
          .get(row.session_id, row.generation) as
            | { present: number }
            | undefined;
        if (pendingTerminal) {
          throw new AgentHostConflictError(
            "A sealed runtime terminal result must be committed before receipt recovery.",
          );
        }
        const job = this.database
          .prepare(
            `SELECT job_id, job_type, payload_json, state, recovery_policy,
                    available_at_ms, lease_owner_id, lease_epoch,
                    lease_expires_at_ms, attempt_count, created_at, updated_at
             FROM queue_jobs WHERE job_id = ?`,
          )
          .get(runtimeSessionJobId(row.session_id)) as
            | QueueJobRow
            | undefined;
        if (
          !job ||
          job.job_type !== "runtime.session.start" ||
          job.recovery_policy !== "interrupt" ||
          job.state !== "running" ||
          job.lease_owner_id !== input.ownerId ||
          job.lease_epoch !== input.schedulerEpoch
        ) {
          throw new AgentHostConflictError(
            "A current-fence runtime job does not match its termination receipt.",
          );
        }
        recoverable.push({ row, job });
      }

      const now = new Date(nowMs).toISOString();
      const updateSession = this.database.prepare(
        `UPDATE runtime_sessions
         SET state = 'interrupted', version = version + 1,
             failure_code = 'runtime_terminal_commit_unavailable',
             failure_detail = ?,
             updated_at = ?, interrupted_at = COALESCE(interrupted_at, ?),
             completed_at = COALESCE(completed_at, ?)
         WHERE session_id = ? AND state = ? AND owner_id = ?
           AND scheduler_epoch = ? AND generation = ? AND version = ?`,
      );
      const failJob = this.database.prepare(
        `UPDATE queue_jobs
         SET state = 'failed', lease_owner_id = NULL, lease_epoch = NULL,
             lease_expires_at_ms = NULL, updated_at = ?
         WHERE job_id = ? AND state = 'running'
           AND job_type = 'runtime.session.start'
           AND recovery_policy = 'interrupt'
           AND lease_owner_id = ? AND lease_epoch = ?`,
      );
      const interrupted: RuntimeSessionRecord[] = [];
      for (const { row, job } of recoverable) {
        const failureDetail =
          "The runtime process tree is empty, but no authoritative terminal result could be committed.";
        if (
          updateSession.run(
            failureDetail,
            now,
            now,
            now,
            row.session_id,
            row.state,
            input.ownerId,
            input.schedulerEpoch,
            row.generation,
            row.version,
          ).changes !== 1 ||
          failJob.run(
            now,
            job.job_id,
            input.ownerId,
            input.schedulerEpoch,
          ).changes !== 1
        ) {
          throw new AgentHostConflictError(
            "A current-fence runtime changed during receipt recovery.",
          );
        }
        const updated = runtimeSession(
          this.runtimeSessionRow(row.session_id)!,
        );
        this.appendRuntimeSessionEvent(
          row.session_id,
          updated.version,
          "runtime.session.interrupted",
          {
            sessionId: row.session_id,
            state: "interrupted",
            generation: row.generation,
            failureCode:
              "runtime_terminal_commit_unavailable",
          },
          now,
        );
        interrupted.push(updated);
      }
      return {
        interrupted,
        consumedSessionIds: [...receipts.keys()].sort(),
      };
    }).immediate();
  }

  reconcileStaleRuntimeSessions(input: {
    schedulerLeaseName: string;
    ownerId: string;
    schedulerEpoch: number;
    receipts: readonly RuntimeTerminationReceipt[];
    nowMs?: number;
  }): RuntimeLeaseRecoveryResult {
    assertRuntimeIdentifier(input.schedulerLeaseName, "Scheduler lease name");
    assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
    assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
    const receipts = this.verifiedRuntimeTerminationReceipts(
      input.receipts,
    );
    const nowMs = input.nowMs ?? Date.now();
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        nowMs,
      );
      const rows = this.database
        .prepare(
          `SELECT ${RUNTIME_SESSION_COLUMNS}
           FROM runtime_sessions
           WHERE state IN ('queued', 'starting', 'running', 'cancelling')
             AND (owner_id <> ? OR scheduler_epoch <> ?)
           ORDER BY created_at ASC, session_id ASC`,
        )
        .all(input.ownerId, input.schedulerEpoch) as RuntimeSessionRow[];

      const rowBySession = new Map(
        rows.map((row) => [row.session_id, row] as const),
      );
      for (const receipt of receipts.values()) {
        const row = rowBySession.get(receipt.sessionId);
        if (!row) {
          const consumed = this.runtimeSessionRow(
            receipt.sessionId,
          );
          if (
            consumed &&
            consumed.state === "interrupted" &&
            consumed.failure_code ===
              "runtime_tree_termination_confirmed" &&
            consumed.generation === receipt.generation &&
            receipt.schedulerLeaseName ===
              input.schedulerLeaseName &&
            consumed.owner_id === receipt.ownerId &&
            consumed.scheduler_epoch ===
              receipt.schedulerEpoch
          ) {
            continue;
          }
        }
        if (
          !row ||
          row.generation !== receipt.generation ||
          receipt.schedulerLeaseName !== input.schedulerLeaseName ||
          row.owner_id !== receipt.ownerId ||
          row.scheduler_epoch !== receipt.schedulerEpoch ||
          row.state === "queued"
        ) {
          throw new AgentHostConflictError(
            "A runtime termination receipt does not match durable ownership.",
          );
        }
      }

      const jobs = new Map<string, QueueJobRow>();
      for (const row of rows) {
        const receipt = receipts.get(row.session_id);
        if (
          row.state !== "queued" &&
          (!receipt ||
            receipt.generation !== row.generation ||
            receipt.schedulerLeaseName !==
              input.schedulerLeaseName ||
            receipt.ownerId !== row.owner_id ||
            receipt.schedulerEpoch !== row.scheduler_epoch)
        ) {
          throw new AgentHostError(
            "runtime_process_recovery_required",
            "A stale runtime process lacks process-tree termination proof.",
            503,
          );
        }
        const job = this.database
          .prepare(
            `SELECT job_id, job_type, payload_json, state, recovery_policy,
                    available_at_ms, lease_owner_id, lease_epoch,
                    lease_expires_at_ms, attempt_count, created_at, updated_at
             FROM queue_jobs WHERE job_id = ?`,
          )
          .get(runtimeSessionJobId(row.session_id)) as QueueJobRow | undefined;
        if (
          !job ||
          job.job_type !== "runtime.session.start" ||
          job.recovery_policy !== "interrupt" ||
          (row.state === "queued"
            ? !(
                (job.state === "queued" &&
                  job.lease_owner_id === null &&
                  job.lease_epoch === null) ||
                (job.state === "running" &&
                  job.lease_owner_id === row.owner_id &&
                  job.lease_epoch === row.scheduler_epoch)
              )
            : job.state !== "running" ||
              job.lease_owner_id !== row.owner_id ||
              job.lease_epoch !== row.scheduler_epoch)
        ) {
          throw new AgentHostConflictError(
            "A stale runtime job does not match its session ownership.",
          );
        }
        jobs.set(row.session_id, job);
      }

      const now = new Date(nowMs).toISOString();
      const update = this.database.prepare(
        `UPDATE runtime_sessions
         SET state = 'interrupted', version = version + 1,
             failure_code = ?,
             failure_detail = ?,
             updated_at = ?, interrupted_at = COALESCE(interrupted_at, ?),
             completed_at = COALESCE(completed_at, ?)
         WHERE session_id = ? AND state = ? AND owner_id = ?
           AND scheduler_epoch = ? AND generation = ? AND version = ?`,
      );
      const failRuntimeJob = this.database.prepare(
        `UPDATE queue_jobs
         SET state = 'failed', lease_owner_id = NULL, lease_epoch = NULL,
             lease_expires_at_ms = NULL, updated_at = ?
         WHERE job_id = ? AND recovery_policy = 'interrupt'
           AND state = ? AND
             ((? IS NULL AND lease_owner_id IS NULL AND lease_epoch IS NULL)
              OR (lease_owner_id = ? AND lease_epoch = ?))`,
      );
      const interrupted: RuntimeSessionRecord[] = [];
      for (const row of rows) {
        const queued = row.state === "queued";
        const failureCode = queued
          ? "host_restarted_before_start"
          : "runtime_tree_termination_confirmed";
        const failureDetail = queued
          ? "The owning Agent Host stopped before the runtime process started."
          : "The prior Host confirmed process-tree termination after losing its lease.";
        if (
          update.run(
            failureCode,
            failureDetail,
            now,
            now,
            now,
            row.session_id,
            row.state,
            row.owner_id,
            row.scheduler_epoch,
            row.generation,
            row.version,
          ).changes !== 1
        ) {
          throw new AgentHostConflictError(
            "A runtime session changed during startup reconciliation.",
          );
        }
        const job = jobs.get(row.session_id)!;
        const jobWasLeased = job.state === "running";
        if (
          failRuntimeJob.run(
            now,
            job.job_id,
            job.state,
            jobWasLeased ? row.owner_id : null,
            jobWasLeased ? row.owner_id : null,
            jobWasLeased ? row.scheduler_epoch : null,
          ).changes !== 1
        ) {
          throw new AgentHostConflictError(
            "A runtime job changed during lease-loss reconciliation.",
          );
        }
        const updated = runtimeSession(this.runtimeSessionRow(row.session_id)!);
        this.appendRuntimeSessionEvent(
          row.session_id,
          updated.version,
          "runtime.session.interrupted",
          {
            sessionId: row.session_id,
            state: "interrupted",
            generation: row.generation,
            failureCode,
          },
          now,
        );
        interrupted.push(updated);
      }
      return {
        interrupted,
        consumedSessionIds: [...receipts.keys()].sort(),
      };
    }).immediate();
  }

  stalePreSpawnRuntimeSessionsAfterBrokerReplacement(input: {
    schedulerLeaseName: string;
    ownerId: string;
    schedulerEpoch: number;
    brokerStartedAtMs: number;
    observedAtMs: number;
  }): Array<{
    sessionId: string;
    generation: number;
    ownerId: string;
    schedulerEpoch: number;
  }> {
    assertRuntimeIdentifier(input.schedulerLeaseName, "Scheduler lease name");
    assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
    assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
    if (
      !Number.isSafeInteger(input.brokerStartedAtMs) ||
      input.brokerStartedAtMs < 0 ||
      !Number.isSafeInteger(input.observedAtMs) ||
      input.observedAtMs < input.brokerStartedAtMs ||
      input.observedAtMs > MAX_JAVASCRIPT_DATE_MS
    ) {
      throw new AgentHostIntegrityError(
        "The Runtime Broker replacement barrier is invalid.",
      );
    }
    this.assertLeaseFence(
      input.schedulerLeaseName,
      input.ownerId,
      input.schedulerEpoch,
      input.observedAtMs,
    );
    const brokerStartedAt =
      new Date(input.brokerStartedAtMs).toISOString();
    const rows = this.database
      .prepare(
        `SELECT s.session_id, s.generation, s.owner_id,
                s.scheduler_epoch
           FROM runtime_sessions s
           JOIN queue_jobs q
             ON q.job_id = 'runtime:' || s.session_id
          WHERE s.state = 'starting'
            AND (s.owner_id <> ? OR s.scheduler_epoch <> ?)
            AND s.process_id IS NULL
            AND s.last_output_sequence = 0
            AND s.output_checkpoint_sequence = 0
            AND s.output_checkpoint_hash IS NULL
            AND s.final_response_json IS NULL
            AND s.reported_usage_json IS NULL
            AND s.failure_code IS NULL
            AND s.started_at IS NULL
            AND s.updated_at < ?
            AND q.job_type = 'runtime.session.start'
            AND q.recovery_policy = 'interrupt'
            AND q.state = 'running'
            AND q.lease_owner_id = s.owner_id
            AND q.lease_epoch = s.scheduler_epoch
            AND NOT EXISTS (
              SELECT 1
                FROM runtime_terminal_commits t
               WHERE t.session_id = s.session_id
            )
            AND NOT EXISTS (
              SELECT 1
                FROM runtime_controllers c
               WHERE c.session_id = s.session_id
                 AND c.generation = s.generation
            )
            AND NOT EXISTS (
              SELECT 1
                FROM scheduler_leases l
               WHERE l.lease_name = ?
                 AND l.owner_id = s.owner_id
                 AND l.epoch = s.scheduler_epoch
                 AND l.expires_at_ms > ?
            )
          ORDER BY s.created_at, s.session_id
          LIMIT ?`,
      )
      .all(
        input.ownerId,
        input.schedulerEpoch,
        brokerStartedAt,
        input.schedulerLeaseName,
        input.observedAtMs,
        MAX_ACTIVE_RUNTIME_SESSIONS,
      ) as Array<{
        session_id: string;
        generation: number;
        owner_id: string;
        scheduler_epoch: number;
      }>;
    return rows.map((row) => ({
      sessionId: row.session_id,
      generation: row.generation,
      ownerId: row.owner_id,
      schedulerEpoch: row.scheduler_epoch,
    }));
  }

  staleUnsafeRuntimeSessionCount(
    ownerId: string,
    schedulerEpoch: number,
  ): number {
    assertRuntimeIdentifier(ownerId, "Runtime owner ID");
    assertPositiveInteger(schedulerEpoch, "Scheduler epoch");
    const row = this.database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM runtime_sessions
         WHERE state IN ('starting', 'running', 'cancelling')
           AND (owner_id <> ? OR scheduler_epoch <> ?)`,
      )
      .get(ownerId, schedulerEpoch) as { count: number };
    return row.count;
  }

  staleRuntimeCancellationCount(
    ownerId: string,
    schedulerEpoch: number,
  ): number {
    assertRuntimeIdentifier(ownerId, "Runtime owner ID");
    assertPositiveInteger(schedulerEpoch, "Scheduler epoch");
    const row = this.database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM runtime_sessions
         WHERE state = 'cancelling'
           AND (owner_id <> ? OR scheduler_epoch <> ?)`,
      )
      .get(ownerId, schedulerEpoch) as { count: number };
    return row.count;
  }

  transitionState(input: StateTransitionInput): StateTransitionResult {
    return this.transitionStateInternal(input, false);
  }

  transitionAssistantScheduleState(
    input: StateTransitionInput,
    scope: AssistantScheduleScopeAssertion,
  ): StateTransitionResult {
    return this.transitionStateInternal(
      input,
      false,
      false,
      true,
      () => this.assertAssistantScheduleScopeOpen(scope),
    );
  }

  transitionAssistantScheduleReleaseState(
    input: StateTransitionInput,
  ): StateTransitionResult {
    const replay = this.replayCompletedStateTransition(
      input.idempotencyKey,
      input.commandPayload,
    );
    if (replay) return replay;
    const release = input.eventType === "assistant.schedule.paused" &&
        input.nextState === "paused"
      ? "pause" as const
      : input.eventType === "assistant.schedule.archived" &&
          input.nextState === "archived"
        ? "archive" as const
        : undefined;
    if (release) {
      return this.transitionStateInternal(
        input,
        false,
        false,
        true,
        () => this.assertAssistantScheduleReleaseTransition(input, release),
      );
    }
    throw new AgentHostConflictError(
      "The assistant schedule changed or is not in the required state.",
    );
  }

  transitionAssistantScheduleScopeState(
    input: StateTransitionInput,
  ): StateTransitionResult {
    return this.transitionStateInternal(input, false, true, false);
  }

  prepareAssistantScheduleScopeState(
    input: StateTransitionInput,
    guard: AssistantScheduleScopePrepareGuard,
  ): StateTransitionResult {
    return this.transitionStateInternal(
      input,
      false,
      true,
      false,
      () => this.assertAssistantScheduleScopePrepareAllowed(guard),
    );
  }

  /**
   * Read-only exact replay probe for an already completed state transition.
   * A miss never allocates a durable command or changes aggregate/outbox state.
   */
  replayCompletedStateTransition(
    idempotencyKey: string,
    commandPayload: unknown,
  ): StateTransitionResult | undefined {
    assertRuntimeIdempotencyKey(idempotencyKey);
    const commandKey = durableCommandKey(idempotencyKey);
    const hash = payloadHash(commandPayload);
    const existing = this.database
      .prepare(
        `SELECT method, payload_hash, state, result_json
         FROM durable_commands WHERE idempotency_key = ?`,
      )
      .get(commandKey) as (CommandRow & { method: string }) | undefined;
    if (!existing) return undefined;
    if (existing.method !== "state.transition" || existing.payload_hash !== hash) {
      throw new AgentHostConflictError(
        "The idempotency key was already used with a different payload.",
      );
    }
    if (existing.state !== "completed" || !existing.result_json) {
      throw new AgentHostConflictError(
        "The idempotent command is not complete.",
      );
    }
    return {
      ...(JSON.parse(existing.result_json) as Omit<
        StateTransitionResult,
        "replayed"
      >),
      replayed: true,
    };
  }

  transitionAssistantNotificationState(
    input: StateTransitionInput,
  ): StateTransitionResult {
    return this.transitionStateInternal(input, true);
  }

  private transitionStateInternal(
    input: StateTransitionInput,
    assistantNotificationScope: boolean,
    assistantScheduleScope = false,
    assistantScheduleAggregate = false,
    beforeTransition?: () => void,
  ): StateTransitionResult {
    assertRuntimeIdempotencyKey(input.idempotencyKey);
    if (
      input.aggregateType === "runtime-session" ||
      input.eventType.startsWith("runtime.session.")
    ) {
      throw new AgentHostConflictError(
        "The Runtime session aggregate and event namespace is reserved.",
      );
    }
    if (input.aggregateType === "assistant-request-store-owner") {
      throw new AgentHostConflictError(
        "The assistant request store owner namespace is reserved.",
      );
    }
    const notificationAggregate =
      input.aggregateType === "assistant-notification" ||
      input.aggregateType === "assistant-notification-policy";
    const notificationEvent = input.eventType.startsWith(
      "assistant.notification.",
    );
    if (
      assistantNotificationScope
        ? !notificationAggregate || !notificationEvent
        : notificationAggregate || notificationEvent
    ) {
      throw new AgentHostConflictError(
        "The assistant notification aggregate and event namespace is reserved.",
      );
    }
    const scheduleScopeAggregate =
      input.aggregateType === "assistant-schedule-scope";
    const scheduleScopeEvent = input.eventType.startsWith(
      "assistant.schedule.scope.",
    );
    if (
      assistantScheduleScope
        ? !scheduleScopeAggregate || !scheduleScopeEvent
        : scheduleScopeAggregate || scheduleScopeEvent
    ) {
      throw new AgentHostConflictError(
        "The assistant Schedule scope aggregate and event namespace is reserved.",
      );
    }
    const scheduleAggregate = input.aggregateType === "assistant-schedule";
    const scheduleEvent =
      input.eventType.startsWith("assistant.schedule.") &&
      !scheduleScopeEvent;
    if (
      assistantScheduleAggregate
        ? !scheduleAggregate || !scheduleEvent
        : scheduleAggregate || scheduleEvent
    ) {
      throw new AgentHostConflictError(
        "The assistant Schedule aggregate and event namespace is reserved.",
      );
    }
    const method = "state.transition";
    const hash = payloadHash(input.commandPayload);
    const commandKey = durableCommandKey(input.idempotencyKey);
    return this.database.transaction(() => {
      const existing = this.database
        .prepare(
          "SELECT method, payload_hash, state, result_json FROM durable_commands WHERE idempotency_key = ?",
        )
        .get(commandKey) as (CommandRow & { method: string }) | undefined;
      if (existing) {
        if (existing.method !== method || existing.payload_hash !== hash) {
          throw new AgentHostConflictError(
            "The idempotency key was already used with a different payload.",
          );
        }
        if (existing.state !== "completed" || !existing.result_json) {
          throw new AgentHostConflictError("The idempotent command is not complete.");
        }
        return {
          ...(JSON.parse(existing.result_json) as Omit<StateTransitionResult, "replayed">),
          replayed: true,
        };
      }

      const now = new Date().toISOString();
      this.database
        .prepare(
          `INSERT INTO durable_commands(
             idempotency_key, method, payload_hash, state, created_at, updated_at
           ) VALUES (?, ?, ?, 'in_progress', ?, ?)`,
        )
        .run(commandKey, method, hash, now, now);

      const current = this.database
        .prepare(
          `SELECT state, version, payload_json FROM aggregate_states
           WHERE aggregate_type = ? AND aggregate_id = ?`,
        )
        .get(input.aggregateType, input.aggregateId) as AggregateRow | undefined;
      const currentVersion = current?.version ?? 0;
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== currentVersion
      ) {
        throw new AgentHostConflictError("The aggregate version changed before transition.");
      }
      beforeTransition?.();
      const version = currentVersion + 1;
      this.database
        .prepare(
          `INSERT INTO aggregate_states(
             aggregate_type, aggregate_id, state, version, payload_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(aggregate_type, aggregate_id) DO UPDATE SET
             state = excluded.state,
             version = excluded.version,
             payload_json = excluded.payload_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.aggregateType,
          input.aggregateId,
          input.nextState,
          version,
          canonicalJson(input.statePayload ?? {}),
          now,
        );
      if (input.failPoint === "after-state") {
        throw new Error("Injected failure after aggregate state update.");
      }

      const eventId = randomUUID();
      const eventResult = this.database
        .prepare(
          `INSERT INTO outbox_events(
             event_id, aggregate_type, aggregate_id, aggregate_version,
             event_type, payload_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          eventId,
          input.aggregateType,
          input.aggregateId,
          version,
          input.eventType,
          canonicalJson(input.eventPayload ?? {}),
          now,
        );
      if (input.failPoint === "after-outbox") {
        throw new Error("Injected failure after outbox append.");
      }

      const result: StateTransitionResult = {
        aggregateType: input.aggregateType,
        aggregateId: input.aggregateId,
        state: input.nextState,
        version,
        eventId,
        outboxSequence: Number(eventResult.lastInsertRowid),
        replayed: false,
        ...(input.resultPayload === undefined
          ? {}
          : { resultPayload: input.resultPayload }),
      };
      this.database
        .prepare(
          `UPDATE durable_commands
           SET state = 'completed', result_json = ?, updated_at = ?
           WHERE idempotency_key = ?`,
        )
        .run(canonicalJson({ ...result, replayed: false }), now, commandKey);
      return result;
    }).immediate();
  }

  transitionStateWithQueueJob(
    input: FencedStateTransitionInput,
  ): FencedStateTransitionResult {
    assertRuntimeIdentifier(
      input.schedulerLeaseName,
      "Scheduler lease name",
    );
    assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
    assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
    assertNonnegativeInteger(input.nowMs, "Scheduler timestamp");
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        input.nowMs,
      );
      const transition = this.transitionState(input.transition);
      if (input.failPoint === "after-transition") {
        throw new Error("Injected failure after fenced state transition.");
      }
      const job = input.queueJob
        ? this.enqueueJob(input.queueJob)
        : undefined;
      if (input.failPoint === "after-queue") {
        throw new Error("Injected failure after fenced queue insertion.");
      }
      return {
        transition,
        ...(job ? { job } : {}),
      };
    }).immediate();
  }

  transitionAssistantScheduleStateWithQueueJob(
    input: FencedStateTransitionInput,
    scope: AssistantScheduleScopeAssertion,
  ): FencedStateTransitionResult {
    assertRuntimeIdentifier(
      input.schedulerLeaseName,
      "Scheduler lease name",
    );
    assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
    assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
    assertNonnegativeInteger(input.nowMs, "Scheduler timestamp");
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        input.nowMs,
      );
      const transition = this.transitionAssistantScheduleState(
        input.transition,
        scope,
      );
      if (input.failPoint === "after-transition") {
        throw new Error("Injected failure after fenced state transition.");
      }
      const job = input.queueJob
        ? this.enqueueJob(input.queueJob)
        : undefined;
      if (input.failPoint === "after-queue") {
        throw new Error("Injected failure after fenced queue insertion.");
      }
      return {
        transition,
        ...(job ? { job } : {}),
      };
    }).immediate();
  }

  transitionAssistantScheduleScopeBlockedState(
    input: FencedStateTransitionInput,
  ): FencedStateTransitionResult {
    assertRuntimeIdentifier(
      input.schedulerLeaseName,
      "Scheduler lease name",
    );
    assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
    assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
    assertNonnegativeInteger(input.nowMs, "Scheduler timestamp");
    if (
      input.queueJob ||
      input.transition.eventType !== "assistant.schedule.scope-blocked" ||
      input.transition.nextState !== "paused"
    ) {
      throw new AgentHostConflictError(
        "A scope-blocked Schedule transition may only pause without enqueueing work.",
      );
    }
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        input.nowMs,
      );
      const transition = this.transitionStateInternal(
        input.transition,
        false,
        false,
        true,
        () => this.assertAssistantScheduleReleaseTransition(
          input.transition,
          "scope-blocked",
        ),
      );
      if (input.failPoint === "after-transition") {
        throw new Error("Injected failure after fenced state transition.");
      }
      if (input.failPoint === "after-queue") {
        throw new Error("Injected failure after fenced queue insertion.");
      }
      return { transition };
    }).immediate();
  }

  transitionStateWithQueueJobsAndCompleteClaim(
    input: FencedStateTransitionAndClaimCompletionInput,
  ): FencedStateTransitionAndClaimCompletionResult {
    assertRuntimeIdentifier(
      input.schedulerLeaseName,
      "Scheduler lease name",
    );
    assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
    assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
    assertNonnegativeInteger(input.nowMs, "Scheduler timestamp");
    assertRuntimeIdentifier(input.claimedJob.jobId, "Claimed job ID");
    assertRuntimeIdentifier(input.claimedJob.jobType, "Claimed job type");
    assertPositiveInteger(
      input.claimedJob.attemptCount,
      "Claimed job attempt count",
    );
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        input.nowMs,
      );
      const transition = this.transitionAssistantNotificationState(
        input.transition,
      );
      if (input.failPoint === "after-transition") {
        throw new Error("Injected failure after notification transition.");
      }
      const jobs: QueueJobRecord[] = [];
      for (const [index, job] of (input.queueJobs ?? []).entries()) {
        jobs.push(this.enqueueJob(job));
        if (input.failPoint === "after-first-queue" && index === 0) {
          throw new Error(
            "Injected failure after the first notification delivery queue insertion.",
          );
        }
      }
      if (input.failPoint === "after-queue") {
        throw new Error("Injected failure after notification delivery queue insertion.");
      }
      if (input.failPoint === "before-claim-complete") {
        throw new Error("Injected failure before scheduled execution ACK.");
      }
      const acknowledged = this.database
        .prepare(
          `UPDATE queue_jobs
           SET state = 'completed', lease_owner_id = NULL,
               lease_epoch = NULL, lease_expires_at_ms = NULL, updated_at = ?
           WHERE job_id = ? AND job_type = ? AND state = 'running'
             AND lease_owner_id = ? AND lease_epoch = ?
             AND attempt_count = ? AND lease_expires_at_ms > ?`,
        )
        .run(
          new Date(input.nowMs).toISOString(),
          input.claimedJob.jobId,
          input.claimedJob.jobType,
          input.ownerId,
          input.schedulerEpoch,
          input.claimedJob.attemptCount,
          input.nowMs,
        );
      if (acknowledged.changes !== 1) {
        throw new AgentHostConflictError(
          "The claimed queue job changed before its atomic completion.",
        );
      }
      return { transition, jobs, acknowledged: true as const };
    }).immediate();
  }

  transitionStateWithQueueJobs(
    input: StateTransitionWithQueueJobsInput,
  ): StateTransitionWithQueueJobsResult {
    return this.database.transaction(() => {
      const transition = this.transitionAssistantNotificationState(
        input.transition,
      );
      if (input.failPoint === "after-transition") {
        throw new Error("Injected failure after notification transition.");
      }
      const jobs: QueueJobRecord[] = [];
      for (const [index, job] of (input.queueJobs ?? []).entries()) {
        jobs.push(this.enqueueJob(job));
        if (input.failPoint === "after-first-queue" && index === 0) {
          throw new Error(
            "Injected failure after the first notification delivery queue insertion.",
          );
        }
      }
      if (input.failPoint === "after-queue") {
        throw new Error("Injected failure after notification delivery queue insertion.");
      }
      return { transition, jobs };
    }).immediate();
  }

  aggregateState(
    aggregateType: string,
    aggregateId: string,
  ): { state: string; version: number; payload: unknown } | undefined {
    const row = this.database
      .prepare(
        `SELECT state, version, payload_json FROM aggregate_states
         WHERE aggregate_type = ? AND aggregate_id = ?`,
      )
      .get(aggregateType, aggregateId) as AggregateRow | undefined;
    return row
      ? { state: row.state, version: row.version, payload: JSON.parse(row.payload_json) }
      : undefined;
  }

  private assertAssistantScheduleScopeOpen(
    assertion: AssistantScheduleScopeAssertion,
  ): void {
    const project = this.readAssistantScheduleScope(
      "project",
      assertion.projectId,
    );
    const thread = assertion.threadId
      ? this.readAssistantScheduleScope("thread", assertion.threadId)
      : undefined;
    const commitment = assertion.commitment;
    if (!commitment) {
      throw new AgentHostScheduleScopeConflictError(
        "The assistant Schedule scope commitment is missing.",
      );
    }
    this.assertAssistantScheduleScopeCommitment(
      project,
      commitment.project.version,
      commitment.project.eligibilityHash,
      undefined,
    );
    if (!assertion.threadId) {
      if (commitment.thread) {
        throw new AgentHostScheduleScopeConflictError(
          "A project-only Schedule cannot use a Thread scope commitment.",
        );
      }
      return;
    }
    if (!commitment.thread) {
      throw new AgentHostScheduleScopeConflictError(
        "The assistant Schedule Thread scope commitment is missing.",
      );
    }
    this.assertAssistantScheduleScopeCommitment(
      thread,
      commitment.thread.version,
      commitment.thread.eligibilityHash,
      assertion.projectId,
    );
    if (commitment.thread.projectId !== assertion.projectId) {
      throw new AgentHostScheduleScopeConflictError(
        "The assistant Schedule Thread relationship changed.",
      );
    }
  }

  private assertAssistantScheduleReleaseTransition(
    input: StateTransitionInput,
    release: "pause" | "archive" | "scope-blocked",
  ): void {
    const currentAggregate = this.aggregateState(
      "assistant-schedule",
      input.aggregateId,
    );
    const current = currentAggregate
      ? assistantScheduleSchema.safeParse(currentAggregate.payload)
      : undefined;
    const next = assistantScheduleSchema.safeParse(input.statePayload);
    if (
      !currentAggregate ||
      !current?.success ||
      !next.success ||
      current.data.scheduleId !== input.aggregateId ||
      next.data.scheduleId !== input.aggregateId ||
      current.data.version !== currentAggregate.version ||
      next.data.version !== current.data.version + 1
    ) {
      throw new AgentHostIntegrityError(
        "An assistant Schedule dependency release is invalid.",
      );
    }
    const validState = release === "pause"
      ? current.data.state === "active" && next.data.state === "paused"
      : release === "archive"
        ? (current.data.state === "paused" ||
            current.data.state === "completed") &&
          next.data.state === "archived"
        : current.data.state === "active" &&
          next.data.state === "paused" &&
          next.data.lastOutcome === "scope-blocked" &&
          next.data.lastEvaluatedFor === current.data.nextRunAt;
    const mutable = release === "scope-blocked"
      ? [
          "version",
          "state",
          "nextRunAt",
          "lastEvaluatedFor",
          "lastOutcome",
          "updatedAt",
        ]
      : ["version", "state", "nextRunAt", "updatedAt"];
    if (
      !validState ||
      canonicalJson(assistantScheduleWithoutKeys(current.data, mutable)) !==
        canonicalJson(assistantScheduleWithoutKeys(next.data, mutable))
    ) {
      throw new AgentHostConflictError(
        "The assistant Schedule dependency release changed execution bindings.",
      );
    }
  }

  private assertAssistantScheduleScopeCommitment(
    scope: ReturnType<AgentHostDatabase["readAssistantScheduleScope"]>,
    expectedVersion: number,
    expectedEligibilityHash: string,
    expectedProjectId: string | undefined,
  ): void {
    if (!scope) {
      if (expectedVersion !== 0) {
        throw new AgentHostScheduleScopeConflictError(
          "The assistant Schedule scope generation changed.",
        );
      }
      return;
    }
    if (
      scope.state !== "active" ||
      !scope.eligible ||
      scope.version !== expectedVersion ||
      scope.eligibilityHash !== expectedEligibilityHash ||
      (expectedProjectId !== undefined &&
        scope.projectId !== expectedProjectId)
    ) {
      throw new AgentHostScheduleScopeConflictError(
        "The assistant Schedule scope is unavailable or changed.",
      );
    }
  }

  private readAssistantScheduleScope(
    scopeKind: "project" | "thread",
    scopeId: string,
  ) {
    const aggregateId = assistantScheduleScopeAggregateId(
      scopeKind,
      scopeId,
    );
    const aggregate = this.aggregateState(
      "assistant-schedule-scope",
      aggregateId,
    );
    if (!aggregate) return undefined;
    const parsed = assistantScheduleScopeSchema.safeParse(aggregate.payload);
    if (
      !parsed.success ||
      parsed.data.scopeKind !== scopeKind ||
      parsed.data.scopeId !== scopeId ||
      parsed.data.version !== aggregate.version ||
      parsed.data.state !== aggregate.state
    ) {
      throw new AgentHostIntegrityError(
        "An assistant Schedule scope aggregate is invalid.",
      );
    }
    return parsed.data;
  }

  private assertAssistantScheduleScopePrepareAllowed(
    guard: AssistantScheduleScopePrepareGuard,
  ): void {
    if (
      this.currentLease(
        ASSISTANT_SCHEDULE_SCOPE_RECOVERY_LEASE_NAME,
        guard.nowMs,
      ).acquired
    ) {
      throw new AgentHostError(
        "assistant_schedule_scope_recovery_active",
        "Schedule lifecycle recovery is active. Retry the operation after recovery completes.",
        503,
      );
    }
    const priorOperation = this.database.prepare(
      `SELECT 1
       FROM outbox_events
       WHERE aggregate_type = 'assistant-schedule-scope'
         AND event_type = 'assistant.schedule.scope.prepared'
         AND json_extract(payload_json, '$.operationId') = ?
       LIMIT 1`,
    ).get(guard.operationId);
    if (priorOperation) {
      throw new AgentHostConflictError(
        "The lifecycle operation ID was already used.",
      );
    }

    const pendingRows = this.database.prepare(
      `SELECT aggregate_id, state, version, payload_json
       FROM aggregate_states
       WHERE aggregate_type = 'assistant-schedule-scope'
         AND state = 'preparing'`,
    ).all() as Array<AggregateRow & { aggregate_id: string }>;
    for (const row of pendingRows) {
      const parsed = assistantScheduleScopeSchema.safeParse(
        JSON.parse(row.payload_json),
      );
      if (
        !parsed.success ||
        parsed.data.version !== row.version ||
        parsed.data.state !== row.state
      ) {
        throw new AgentHostIntegrityError(
          "A preparing assistant Schedule scope is invalid.",
        );
      }
      const pending = parsed.data.pending!;
      if (pending.operationId === guard.operationId) {
        throw new AgentHostConflictError(
          "The lifecycle operation is already bound to another pending scope command.",
        );
      }
      const overlaps = guard.scopeKind === "project"
        ? parsed.data.scopeKind === "thread" &&
          (
            pending.sourceProjectId === guard.scopeId ||
            pending.targetProjectId === guard.scopeId
          )
        : parsed.data.scopeKind === "project" &&
          (
            parsed.data.scopeId === guard.sourceProjectId ||
            parsed.data.scopeId === guard.targetProjectId
          );
      if (overlaps) {
        throw new AgentHostConflictError(
          "An overlapping Project or Thread lifecycle operation is pending.",
        );
      }
    }

    if (guard.scopeKind === "thread" && guard.targetProjectId) {
      const target = this.readAssistantScheduleScope(
        "project",
        guard.targetProjectId,
      );
      if (
        target &&
        (
          target.state !== "active" ||
          !target.eligible
        )
      ) {
        throw new AgentHostConflictError(
          "The target Project Schedule scope is unavailable.",
        );
      }
    }
    if (guard.allowDependencies) return;

    const scheduleRows = this.database.prepare(
      `SELECT aggregate_id, state, version, payload_json
       FROM aggregate_states
       WHERE aggregate_type = 'assistant-schedule'
         AND state IN ('active', 'paused')
         AND (
           (? = 'project' AND json_extract(payload_json, '$.projectId') = ?)
           OR
           (? = 'thread' AND json_extract(payload_json, '$.threadId') = ?)
         )`,
    ).all(
      guard.scopeKind,
      guard.scopeId,
      guard.scopeKind,
      guard.scopeId,
    ) as Array<AggregateRow & { aggregate_id: string }>;
    for (const row of scheduleRows) {
      const parsed = assistantScheduleSchema.safeParse(
        JSON.parse(row.payload_json),
      );
      if (
        !parsed.success ||
        parsed.data.scheduleId !== row.aggregate_id ||
        parsed.data.version !== row.version ||
        parsed.data.state !== row.state
      ) {
        throw new AgentHostIntegrityError(
          "A blocking assistant Schedule aggregate is invalid.",
        );
      }
    }
    if (scheduleRows.length > 0) {
      throw new AgentHostConflictError(
        "The Project or Thread has active or paused assistant Schedules.",
      );
    }

    const jobRows = this.database.prepare(
      `SELECT job_type, payload_json
       FROM queue_jobs
       WHERE job_type IN (
           'assistant.schedule.dispatch',
           'assistant.schedule.execute'
         )
         AND state IN ('queued', 'running')
         AND (
           (? = 'project' AND json_extract(payload_json, '$.projectId') = ?)
           OR
           (? = 'thread' AND json_extract(payload_json, '$.threadId') = ?)
         )`,
    ).all(
      guard.scopeKind,
      guard.scopeId,
      guard.scopeKind,
      guard.scopeId,
    ) as Array<{ job_type: string; payload_json: string }>;
    for (const row of jobRows) {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload_json);
      } catch (error) {
        throw new AgentHostIntegrityError(
          "A blocking assistant Schedule job payload is invalid.",
          { cause: error },
        );
      }
      if (
        !payload ||
        typeof payload !== "object" ||
        typeof (payload as { projectId?: unknown }).projectId !== "string" ||
        (
          guard.scopeKind === "thread" &&
          typeof (payload as { threadId?: unknown }).threadId !== "string"
        )
      ) {
        throw new AgentHostIntegrityError(
          "A blocking assistant Schedule job is invalid.",
        );
      }
    }
    if (jobRows.length > 0) {
      throw new AgentHostConflictError(
        "The Project or Thread has queued or running assistant Schedule work.",
      );
    }
  }

  listAggregateStates(
    aggregateType: string,
    limit = 500,
  ): Array<{ aggregateId: string; state: string; version: number; payload: unknown }> {
    assertRuntimeIdentifier(aggregateType, "Aggregate type");
    const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.database
      .prepare(
        `SELECT aggregate_id, state, version, payload_json
         FROM aggregate_states
         WHERE aggregate_type = ?
         ORDER BY aggregate_id ASC
         LIMIT ?`,
      )
      .all(aggregateType, boundedLimit) as Array<AggregateRow & { aggregate_id: string }>;
    return rows.map((row) => ({
      aggregateId: row.aggregate_id,
      state: row.state,
      version: row.version,
      payload: JSON.parse(row.payload_json),
    }));
  }

  listAssistantScheduleScopeAggregateStates(
    input: {
      state: "preparing";
      limit?: number;
      afterScopeKey?: string;
    },
  ): Array<{
    aggregateId: string;
    state: string;
    version: number;
    payload: unknown;
  }> {
    const boundedLimit = Math.max(
      1,
      Math.min(501, Math.trunc(input.limit ?? 100)),
    );
    const rows = this.database.prepare(
      `SELECT aggregate_id, state, version, payload_json
       FROM aggregate_states
       WHERE aggregate_type = 'assistant-schedule-scope'
         AND state = ?
         AND (? IS NULL OR aggregate_id > ?)
       ORDER BY aggregate_id ASC
       LIMIT ?`,
    ).all(
      input.state,
      input.afterScopeKey ?? null,
      input.afterScopeKey ?? null,
      boundedLimit,
    ) as Array<AggregateRow & {
      aggregate_id: string;
    }>;
    return rows.map((row) => ({
      aggregateId: row.aggregate_id,
      state: row.state,
      version: row.version,
      payload: JSON.parse(row.payload_json),
    }));
  }

  assistantScheduleScopeOperationRecords(operationId: string): Array<{
    eventType: string;
    aggregateId: string;
    aggregateVersion: number;
    eventPayload: unknown;
    resultPayload: unknown;
  }> {
    const rows = this.database.prepare(
      `SELECT e.event_type, e.aggregate_id, e.aggregate_version,
              e.payload_json AS event_payload_json,
              c.result_json
       FROM outbox_events e
       JOIN durable_commands c
         ON c.method = 'state.transition'
        AND c.state = 'completed'
        AND json_extract(c.result_json, '$.eventId') = e.event_id
       WHERE e.aggregate_type = 'assistant-schedule-scope'
         AND e.event_type IN (
           'assistant.schedule.scope.prepared',
           'assistant.schedule.scope.committed',
           'assistant.schedule.scope.aborted'
         )
         AND json_extract(e.payload_json, '$.operationId') = ?
       ORDER BY e.sequence ASC`,
    ).all(operationId) as Array<{
      event_type: string;
      aggregate_id: string;
      aggregate_version: number;
      event_payload_json: string;
      result_json: string;
    }>;
    return rows.map((row) => {
      let eventPayload: unknown;
      let result: unknown;
      try {
        eventPayload = JSON.parse(row.event_payload_json);
        result = JSON.parse(row.result_json);
      } catch (error) {
        throw new AgentHostIntegrityError(
          "An assistant Schedule scope operation record is invalid.",
          { cause: error },
        );
      }
      if (!result || typeof result !== "object") {
        throw new AgentHostIntegrityError(
          "An assistant Schedule scope operation result is invalid.",
        );
      }
      return {
        eventType: row.event_type,
        aggregateId: row.aggregate_id,
        aggregateVersion: row.aggregate_version,
        eventPayload,
        resultPayload: (result as { resultPayload?: unknown }).resultPayload,
      };
    });
  }

  listAssistantNotificationAggregateStates(input: {
    projectId?: string;
    state?: "unread" | "read" | "archived";
    limit?: number;
    cursor?: { createdAt: string; notificationId: string };
  }): Array<{
    aggregateId: string;
    state: string;
    version: number;
    payload: unknown;
    createdAt: string;
  }> {
    const limit = Math.max(
      2,
      Math.min(501, Math.trunc(input.limit ?? 100) + 1),
    );
    const indexName = input.projectId
      ? input.state
        ? "aggregate_states_assistant_notification_project_state_v11"
        : "aggregate_states_assistant_notification_project_v11"
      : input.state
        ? "aggregate_states_assistant_notification_state_v11"
        : "aggregate_states_assistant_notification_created_v11";
    const conditions = ["aggregate_type = 'assistant-notification'"];
    const parameters: Array<string | number> = [];
    if (input.projectId) {
      conditions.push(
        "json_extract(payload_json, '$.source.projectId') = ?",
      );
      parameters.push(input.projectId);
    }
    if (input.state) {
      conditions.push("state = ?");
      parameters.push(input.state);
    }
    if (input.cursor) {
      conditions.push(
        `(json_extract(payload_json, '$.createdAt') < ? OR
          (json_extract(payload_json, '$.createdAt') = ? AND aggregate_id < ?))`,
      );
      parameters.push(
        input.cursor.createdAt,
        input.cursor.createdAt,
        input.cursor.notificationId,
      );
    }
    parameters.push(limit);
    const rows = this.database
      .prepare(
        `SELECT aggregate_id, state, version, payload_json,
                json_extract(payload_json, '$.createdAt') AS created_at
         FROM aggregate_states INDEXED BY ${indexName}
         WHERE ${conditions.join(" AND ")}
         ORDER BY json_extract(payload_json, '$.createdAt') DESC,
                  aggregate_id DESC
         LIMIT ?`,
      )
      .all(...parameters) as Array<
        AggregateRow & { aggregate_id: string; created_at: unknown }
      >;
    return rows.map((row) => {
      if (typeof row.created_at !== "string") {
        throw new AgentHostIntegrityError(
          "An assistant notification list aggregate is missing its creation timestamp.",
        );
      }
      return {
        aggregateId: row.aggregate_id,
        state: row.state,
        version: row.version,
        payload: JSON.parse(row.payload_json),
        createdAt: row.created_at,
      };
    });
  }

  listAssistantScheduleAggregateStates(input: {
    projectId?: string;
    states: readonly ("paused" | "active" | "completed" | "archived")[];
    limit?: number;
    cursor?: { createdAt: string; scheduleId: string };
  }): Array<{
    aggregateId: string;
    state: string;
    version: number;
    payload: unknown;
    createdAt: string;
  }> {
    const limit = Math.max(
      2,
      Math.min(501, Math.trunc(input.limit ?? 100) + 1),
    );
    const rows = this.database
      .prepare(
        `SELECT aggregate_id, state, version, payload_json,
                json_extract(payload_json, '$.createdAt') AS schedule_created_at
         FROM aggregate_states
         WHERE aggregate_type = 'assistant-schedule'
           AND (? IS NULL OR json_extract(payload_json, '$.projectId') = ?)
           AND state IN (SELECT value FROM json_each(?))
           AND (
             ? IS NULL
             OR json_extract(payload_json, '$.createdAt') < ?
             OR (
               json_extract(payload_json, '$.createdAt') = ?
               AND aggregate_id < ?
             )
           )
         ORDER BY json_extract(payload_json, '$.createdAt') DESC,
                  aggregate_id DESC
         LIMIT ?`,
      )
      .all(
        input.projectId ?? null,
        input.projectId ?? null,
        JSON.stringify(input.states),
        input.cursor?.createdAt ?? null,
        input.cursor?.createdAt ?? null,
        input.cursor?.createdAt ?? null,
        input.cursor?.scheduleId ?? null,
        limit,
      ) as Array<AggregateRow & {
        aggregate_id: string;
        schedule_created_at: unknown;
      }>;
    return rows.map((row) => {
      if (typeof row.schedule_created_at !== "string") {
        throw new AgentHostIntegrityError(
          "An assistant schedule list aggregate is missing its creation timestamp.",
        );
      }
      return {
        aggregateId: row.aggregate_id,
        state: row.state,
        version: row.version,
        payload: JSON.parse(row.payload_json),
        createdAt: row.schedule_created_at,
      };
    });
  }

  listDueAssistantScheduleAggregateStates(input: {
    now: string;
    limit: number;
  }): Array<{
    aggregateId: string;
    state: string;
    version: number;
    payload: unknown;
  }> {
    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(input.limit)));
    const rows = this.database.prepare(
      `SELECT aggregate_id, state, version, payload_json
       FROM aggregate_states
       WHERE aggregate_type = 'assistant-schedule'
         AND state = 'active'
         AND json_type(payload_json, '$.nextRunAt') = 'text'
         AND json_extract(payload_json, '$.nextRunAt') <= ?
       ORDER BY json_extract(payload_json, '$.nextRunAt') ASC,
                aggregate_id ASC
       LIMIT ?`,
    ).all(input.now, boundedLimit) as Array<AggregateRow & {
      aggregate_id: string;
    }>;
    return rows.map((row) => ({
      aggregateId: row.aggregate_id,
      state: row.state,
      version: row.version,
      payload: JSON.parse(row.payload_json),
    }));
  }

  /**
   * Exact durable references that protect Schedule request blobs from GC.
   * Command replay results are intentionally excluded: they retain immutable
   * request metadata for integrity, but never read historical request bytes.
   */
  assistantScheduleRequestBlobReferences(): ReadonlySet<string> {
    const rows = this.database
      .prepare(
        `SELECT 'aggregate' AS source, payload_json
         FROM aggregate_states
         WHERE aggregate_type = 'assistant-schedule'
         UNION ALL
         SELECT 'job' AS source, payload_json
         FROM queue_jobs
         WHERE job_type IN (
           'assistant.schedule.dispatch',
           'assistant.schedule.execute'
         )
           AND state IN ('queued', 'running')`,
      )
      .all() as Array<{ source: "aggregate" | "job"; payload_json: string }>;
    const references = new Set<string>();
    for (const row of rows) {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload_json);
      } catch (error) {
        throw new AgentHostIntegrityError(
          `An assistant schedule ${row.source} request reference is invalid.`,
          { cause: error },
        );
      }
      const request = typeof payload === "object" && payload !== null
        ? (payload as { request?: unknown }).request
        : undefined;
      const blobRef = typeof request === "object" && request !== null
        ? (request as { blobRef?: unknown }).blobRef
        : undefined;
      const digest = typeof request === "object" && request !== null
        ? (request as { sha256?: unknown }).sha256
        : undefined;
      const byteCount = typeof request === "object" && request !== null
        ? (request as { byteCount?: unknown }).byteCount
        : undefined;
      if (
        typeof blobRef !== "string" ||
        !ASSISTANT_SCHEDULE_REQUEST_BLOB_REFERENCE.test(blobRef) ||
        typeof digest !== "string" ||
        !ASSISTANT_SCHEDULE_REQUEST_DIGEST.test(digest) ||
        blobRef.slice(-64) !== digest ||
        blobRef.slice("blobs/sha256/".length, "blobs/sha256/".length + 2) !==
          digest.slice(0, 2) ||
        typeof byteCount !== "number" ||
        !Number.isSafeInteger(byteCount) ||
        byteCount < 1 ||
        byteCount > MAX_ASSISTANT_SCHEDULE_REQUEST_BYTES
      ) {
        throw new AgentHostIntegrityError(
          `An assistant schedule ${row.source} request reference is invalid.`,
        );
      }
      references.add(blobRef);
    }
    return references;
  }

  listAssistantScheduleHistory(input: {
    scheduleId: string;
    limit?: number;
    beforeVersion?: number;
  }): Array<{
    aggregateVersion: number;
    eventType: string;
    payload: unknown;
    createdAt: string;
    activationFacts?: {
      activationOrdinal: number;
      previousActivationVersion?: number;
      versionSequenceValid: boolean;
      cumulativeInvalidSegmentCount: number;
      pauseBoundaryCount: number;
      archiveRestorePairCount: number;
      invalidIntervalEventCount: number;
      createdEventCount: number;
      pauseBoundary?: {
        pauseVersion: number;
        eventType:
          | "assistant.schedule.paused"
          | "assistant.schedule.scope-blocked";
        createdAt: string;
        payload: unknown;
      };
      archiveRestoreBoundary?: {
        archiveVersion: number;
        archivedAt: string;
        restoreVersion: number;
        restoredAt: string;
      };
    };
  }> {
    assertRuntimeIdentifier(input.scheduleId, "Assistant schedule ID");
    const limit = Math.max(
      2,
      Math.min(501, Math.trunc(input.limit ?? 100) + 1),
    );
    const pageQueryKind = input.beforeVersion === undefined
      ? "head" as const
      : "cursor" as const;
    const rows = (input.beforeVersion === undefined
      ? this.database.prepare(
          `SELECT sequence, aggregate_version, event_type, payload_json, created_at
           FROM outbox_events
           WHERE aggregate_type = 'assistant-schedule'
             AND aggregate_id = ?
           ORDER BY aggregate_version DESC, sequence DESC
           LIMIT ?`,
        ).all(input.scheduleId, limit)
      : this.database.prepare(
          `SELECT sequence, aggregate_version, event_type, payload_json, created_at
           FROM outbox_events
           WHERE aggregate_type = 'assistant-schedule'
             AND aggregate_id = ?
             AND aggregate_version < ?
           ORDER BY aggregate_version DESC, sequence DESC
           LIMIT ?`,
        ).all(input.scheduleId, input.beforeVersion, limit)) as Array<{
        sequence: number;
        aggregate_version: number;
        event_type: string;
        payload_json: string;
        created_at: string;
      }>;
    const records = rows.map((row) => {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        // JSON.parse error messages can include a prefix of the source text.
        // Keep corrupted durable payload bytes out of errors and logs.
        throw new AgentHostIntegrityError(
          "An assistant schedule history payload is invalid.",
        );
      }
      return {
        aggregateVersion: row.aggregate_version,
        eventType: row.event_type,
        payload,
        createdAt: row.created_at,
      };
    });
    const requestedActivations = rows
      .filter((row) => row.event_type === "assistant.schedule.activated")
      .map((row) => ({
        sequence: row.sequence,
        aggregateVersion: row.aggregate_version,
      }));
    const activatedVersions = requestedActivations.map(
      (activation) => activation.aggregateVersion,
    );
    const activatedVersionSet = new Set(activatedVersions);

    // A pause/archive/restore boundary or corrupt lifecycle transition may
    // live on an older history page. Materialize the complete Schedule prefix
    // once, validate every state and activation segment through the durable
    // aggregate's current version, and mark only requested rows for projection.
    // The summary row is present even when this page (or the entire ledger) has
    // no activation, so non-activation tails cannot bypass version or earlier-
    // segment validation. This remains two set reads total (page + provenance),
    // independent of activation count.
    //
    // Schema v10's partial history index keeps both this complete-ledger read
    // and the split head/cursor page reads scoped to one Schedule. The SQL may
    // inspect every segment for integrity, but only one summary row plus the
    // requested page activation details cross the SQLite/Node boundary.
    const provenanceRows = this.database.prepare(
      `WITH RECURSIVE requested_versions AS MATERIALIZED (
         SELECT DISTINCT
                json_extract(value, '$.sequence') AS sequence,
                json_extract(value, '$.aggregateVersion') AS aggregate_version
         FROM json_each(?)
         WHERE json_type(value, '$.sequence') = 'integer'
           AND json_type(value, '$.aggregateVersion') IN ('integer', 'real')
       ),
       current_schedule AS MATERIALIZED (
         SELECT COUNT(state.version) AS current_schedule_count,
                MAX(state.version) AS current_version,
                MAX(typeof(state.version)) AS current_version_storage_class,
                MAX(state.state) AS current_state
         FROM aggregate_states AS state
         WHERE state.aggregate_type = 'assistant-schedule'
           AND state.aggregate_id = ?
       ),
       schedule_events AS MATERIALIZED (
         SELECT event.sequence,
                event.aggregate_version,
                typeof(event.aggregate_version) AS version_storage_class,
                event.event_type,
                event.payload_json,
                event.created_at
         FROM outbox_events AS event
         WHERE event.aggregate_type = 'assistant-schedule'
           AND event.aggregate_id = ?
       ),
       ordered AS MATERIALIZED (
         SELECT schedule_events.*,
                ROW_NUMBER() OVER (
                  ORDER BY aggregate_version, sequence
                ) AS version_row_number
         FROM schedule_events
       ),
       versioned AS MATERIALIZED (
         SELECT ordered.*,
                COUNT(*) OVER (
                  PARTITION BY aggregate_version
                ) AS version_multiplicity
         FROM ordered
       ),
       lifecycle_walk(version_row_number, derived_state) AS (
         SELECT versioned.version_row_number,
                ari_assistant_schedule_lifecycle_next_state(
                  versioned.event_type,
                  versioned.payload_json,
                  'none'
                ) AS derived_state
         FROM versioned
         WHERE versioned.version_row_number = 1
         UNION ALL
         SELECT next_event.version_row_number,
                ari_assistant_schedule_lifecycle_next_state(
                  next_event.event_type,
                  next_event.payload_json,
                  lifecycle_walk.derived_state
                ) AS derived_state
         FROM lifecycle_walk
         INNER JOIN versioned AS next_event
           ON next_event.version_row_number =
              lifecycle_walk.version_row_number + 1
       ),
       lifecycle_summary AS MATERIALIZED (
         SELECT COUNT(*) AS lifecycle_event_count,
                COALESCE(
                  SUM(CASE WHEN derived_state = 'invalid' THEN 1 ELSE 0 END),
                  0
                ) AS invalid_lifecycle_event_count,
                MAX(CASE
                      WHEN version_row_number = (
                        SELECT MAX(version_row_number) FROM versioned
                      )
                      THEN derived_state
                    END) AS final_lifecycle_state
         FROM lifecycle_walk
       ),
       ledger_summary AS MATERIALIZED (
         SELECT COUNT(*) AS ledger_event_count,
                COALESCE(MIN(aggregate_version), 0) AS ledger_min_version,
                COALESCE(MAX(aggregate_version), 0) AS ledger_max_version,
                COALESCE(
                  SUM(CASE WHEN version_multiplicity = 1 THEN 0 ELSE 1 END),
                  0
                ) AS ledger_duplicate_version_row_count,
                COALESCE(
                  SUM(CASE
                    WHEN version_storage_class = 'integer'
                     AND version_row_number = aggregate_version
                    THEN 0 ELSE 1
                  END),
                  0
                ) AS ledger_invalid_version_row_count
         FROM versioned
       ),
       annotated AS MATERIALIZED (
         SELECT versioned.*,
                COALESCE(
                  SUM(CASE WHEN event_type = 'assistant.schedule.activated'
                           THEN 1 ELSE 0 END)
                    OVER (
                      ORDER BY aggregate_version, sequence
                      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                    ),
                  0
                ) AS activations_before,
                SUM(CASE WHEN event_type = 'assistant.schedule.activated'
                         THEN 1 ELSE 0 END)
                  OVER (
                    ORDER BY aggregate_version, sequence
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                  ) AS activation_ordinal,
                MAX(CASE WHEN event_type = 'assistant.schedule.activated'
                         THEN aggregate_version END)
                  OVER (
                    ORDER BY aggregate_version, sequence
                    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                  ) AS previous_activation_version,
                COUNT(*) OVER (
                  ORDER BY aggregate_version, sequence
                  ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS prefix_event_count,
                MIN(aggregate_version) OVER (
                  ORDER BY aggregate_version, sequence
                  ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS prefix_min_version,
                SUM(CASE WHEN version_multiplicity = 1 THEN 0 ELSE 1 END)
                  OVER (
                    ORDER BY aggregate_version, sequence
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                  ) AS duplicate_version_row_count,
                SUM(CASE
                      WHEN version_storage_class = 'integer'
                       AND version_row_number = aggregate_version
                      THEN 0 ELSE 1
                    END) OVER (
                      ORDER BY aggregate_version, sequence
                      ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                    ) AS prefix_invalid_version_row_count
         FROM versioned
       ),
       segment_boundaries AS MATERIALIZED (
         SELECT activations_before,
                SUM(CASE WHEN event_type IN (
                           'assistant.schedule.paused',
                           'assistant.schedule.scope-blocked'
                         ) THEN 1 ELSE 0 END) AS pause_boundary_count,
                MAX(CASE WHEN event_type IN (
                           'assistant.schedule.paused',
                           'assistant.schedule.scope-blocked'
                         ) THEN aggregate_version END) AS pause_version,
                SUM(CASE WHEN event_type = 'assistant.schedule.archived'
                         THEN 1 ELSE 0 END) AS archive_boundary_count,
                SUM(CASE WHEN event_type = 'assistant.schedule.restored'
                         THEN 1 ELSE 0 END) AS restore_boundary_count,
                MAX(CASE WHEN event_type = 'assistant.schedule.archived'
                         THEN aggregate_version END) AS archive_version,
                MAX(CASE WHEN event_type = 'assistant.schedule.restored'
                         THEN aggregate_version END) AS restore_version
         FROM annotated
         GROUP BY activations_before
       ),
       activation_segments AS MATERIALIZED (
         SELECT activation.sequence,
                activation.aggregate_version,
                activation.activation_ordinal,
                activation.previous_activation_version,
                activation.prefix_event_count,
                activation.prefix_min_version,
                activation.duplicate_version_row_count,
                activation.prefix_invalid_version_row_count,
                boundary.pause_boundary_count,
                boundary.pause_version,
                boundary.archive_boundary_count,
                boundary.restore_boundary_count,
                boundary.archive_version,
                boundary.restore_version,
                MAX(CASE
                      WHEN member.aggregate_version = boundary.pause_version
                       AND member.event_type IN (
                         'assistant.schedule.paused',
                         'assistant.schedule.scope-blocked'
                       )
                      THEN member.event_type
                    END) AS pause_event_type,
                MAX(CASE
                      WHEN member.aggregate_version = boundary.pause_version
                       AND member.event_type IN (
                         'assistant.schedule.paused',
                         'assistant.schedule.scope-blocked'
                       )
                      THEN member.payload_json
                    END) AS pause_payload_json,
                MAX(CASE
                      WHEN member.aggregate_version = boundary.pause_version
                       AND member.event_type IN (
                         'assistant.schedule.paused',
                         'assistant.schedule.scope-blocked'
                       )
                      THEN member.created_at
                    END) AS paused_at,
                MAX(CASE
                      WHEN member.aggregate_version = boundary.archive_version
                       AND member.event_type = 'assistant.schedule.archived'
                      THEN member.created_at
                    END) AS archived_at,
                MAX(CASE
                      WHEN member.aggregate_version = boundary.restore_version
                       AND member.event_type = 'assistant.schedule.restored'
                      THEN member.created_at
                    END) AS restored_at,
                SUM(CASE
                      WHEN member.aggregate_version >= activation.aggregate_version
                        THEN 0
                      WHEN activation.activation_ordinal = 1
                        THEN CASE WHEN member.event_type IN (
                          'assistant.schedule.created',
                          'assistant.schedule.updated'
                        ) THEN 0 ELSE 1 END
                      WHEN boundary.pause_version IS NULL
                        THEN 0
                      WHEN member.aggregate_version < boundary.pause_version
                        THEN CASE WHEN member.event_type IN (
                          'assistant.schedule.dispatched',
                          'assistant.schedule.misfire-skipped',
                          'assistant.schedule.overlap-skipped'
                        ) THEN 0 ELSE 1 END
                      WHEN member.aggregate_version = boundary.pause_version
                        THEN CASE WHEN member.event_type IN (
                          'assistant.schedule.paused',
                          'assistant.schedule.scope-blocked'
                        ) THEN 0 ELSE 1 END
                      ELSE CASE WHEN member.event_type = 'assistant.schedule.updated'
                                THEN 0 ELSE 1 END
                    END) AS invalid_interval_event_count,
                SUM(CASE
                      WHEN activation.activation_ordinal = 1
                       AND member.aggregate_version < activation.aggregate_version
                       AND member.event_type = 'assistant.schedule.created'
                      THEN 1 ELSE 0
                    END) AS created_event_count
         FROM annotated AS activation
         INNER JOIN segment_boundaries AS boundary
           ON boundary.activations_before = activation.activations_before
         INNER JOIN annotated AS member
           ON member.activations_before = activation.activations_before
         WHERE activation.event_type = 'assistant.schedule.activated'
         GROUP BY activation.sequence,
                  activation.aggregate_version,
                  activation.activation_ordinal,
                  activation.previous_activation_version,
                  activation.prefix_event_count,
                  activation.prefix_min_version,
                  activation.duplicate_version_row_count,
                  activation.prefix_invalid_version_row_count,
                  boundary.pause_boundary_count,
                  boundary.pause_version,
                  boundary.archive_boundary_count,
                  boundary.restore_boundary_count,
                  boundary.archive_version,
                  boundary.restore_version
       ),
       validated_segments AS MATERIALIZED (
         SELECT activation_segments.*,
                CASE
                  WHEN prefix_event_count <> aggregate_version
                    OR prefix_min_version <> 1
                    OR duplicate_version_row_count <> 0
                    OR prefix_invalid_version_row_count <> 0
                    THEN 1
                  WHEN archive_boundary_count > 0
                    OR restore_boundary_count > 0
                    THEN CASE
                      WHEN archive_boundary_count = restore_boundary_count
                       AND archive_boundary_count > 0
                       AND archive_version IS NOT NULL
                       AND restore_version IS NOT NULL
                       AND archived_at IS NOT NULL
                       AND restored_at IS NOT NULL
                       AND archive_version < restore_version
                       AND restore_version < aggregate_version
                      THEN 0 ELSE 1
                    END
                  WHEN activation_ordinal = 1
                    THEN CASE
                      WHEN previous_activation_version IS NULL
                       AND pause_boundary_count = 0
                       AND pause_version IS NULL
                       AND pause_event_type IS NULL
                       AND pause_payload_json IS NULL
                       AND paused_at IS NULL
                       AND invalid_interval_event_count = 0
                       AND created_event_count = 1
                      THEN 0 ELSE 1
                    END
                  WHEN activation_ordinal >= 2
                    THEN CASE
                      WHEN previous_activation_version IS NOT NULL
                       AND pause_boundary_count = 1
                       AND pause_version IS NOT NULL
                       AND pause_event_type IS NOT NULL
                       AND pause_payload_json IS NOT NULL
                       AND paused_at IS NOT NULL
                       AND invalid_interval_event_count = 0
                       AND created_event_count = 0
                       AND previous_activation_version < pause_version
                       AND pause_version < aggregate_version
                       AND ari_assistant_schedule_pause_boundary_valid(
                         pause_event_type,
                         pause_payload_json
                       ) = 1
                      THEN 0 ELSE 1
                    END
                  ELSE 1
                END AS invalid_segment_count
         FROM activation_segments
       ),
       integrity_summary AS MATERIALIZED (
         SELECT current_schedule.current_schedule_count,
                current_schedule.current_version,
                current_schedule.current_version_storage_class,
                current_schedule.current_state,
                lifecycle_summary.lifecycle_event_count,
                lifecycle_summary.invalid_lifecycle_event_count,
                lifecycle_summary.final_lifecycle_state,
                ledger_summary.ledger_event_count,
                ledger_summary.ledger_min_version,
                ledger_summary.ledger_max_version,
                ledger_summary.ledger_duplicate_version_row_count,
                ledger_summary.ledger_invalid_version_row_count,
                COUNT(validated_segments.sequence) AS activation_segment_count,
                COALESCE(
                  SUM(validated_segments.invalid_segment_count),
                  0
                ) AS invalid_activation_segment_count
         FROM current_schedule
         CROSS JOIN ledger_summary
         CROSS JOIN lifecycle_summary
         LEFT JOIN validated_segments ON TRUE
         GROUP BY current_schedule.current_schedule_count,
                  current_schedule.current_version,
                  current_schedule.current_version_storage_class,
                  current_schedule.current_state,
                  lifecycle_summary.lifecycle_event_count,
                  lifecycle_summary.invalid_lifecycle_event_count,
                  lifecycle_summary.final_lifecycle_state,
                  ledger_summary.ledger_event_count,
                  ledger_summary.ledger_min_version,
                  ledger_summary.ledger_max_version,
                  ledger_summary.ledger_duplicate_version_row_count,
                  ledger_summary.ledger_invalid_version_row_count
       ),
       requested_segments AS MATERIALIZED (
         SELECT validated_segments.*,
                0 AS cumulative_invalid_segment_count
         FROM validated_segments
         INNER JOIN requested_versions USING (sequence, aggregate_version)
       )
       SELECT 0 AS row_order,
              'summary' AS row_kind,
              NULL AS sequence,
              NULL AS aggregate_version,
              NULL AS activation_ordinal,
              NULL AS previous_activation_version,
              NULL AS prefix_event_count,
              NULL AS prefix_min_version,
              NULL AS duplicate_version_row_count,
              NULL AS prefix_invalid_version_row_count,
              NULL AS pause_boundary_count,
              NULL AS pause_version,
              NULL AS pause_event_type,
              NULL AS pause_payload_json,
              NULL AS paused_at,
              NULL AS archive_boundary_count,
              NULL AS restore_boundary_count,
              NULL AS archive_version,
              NULL AS archived_at,
              NULL AS restore_version,
              NULL AS restored_at,
              NULL AS invalid_interval_event_count,
              NULL AS created_event_count,
              NULL AS invalid_segment_count,
              NULL AS cumulative_invalid_segment_count,
              integrity_summary.ledger_event_count,
              integrity_summary.ledger_min_version,
              integrity_summary.ledger_max_version,
              integrity_summary.ledger_duplicate_version_row_count,
              integrity_summary.ledger_invalid_version_row_count,
              integrity_summary.current_schedule_count,
              integrity_summary.current_version,
              integrity_summary.current_version_storage_class,
              integrity_summary.current_state,
              integrity_summary.lifecycle_event_count,
              integrity_summary.invalid_lifecycle_event_count,
              integrity_summary.final_lifecycle_state,
              integrity_summary.activation_segment_count,
              integrity_summary.invalid_activation_segment_count
       FROM integrity_summary
       UNION ALL
       SELECT 1 AS row_order,
              'activation' AS row_kind,
              requested_segments.sequence,
              requested_segments.aggregate_version,
              requested_segments.activation_ordinal,
              requested_segments.previous_activation_version,
              requested_segments.prefix_event_count,
              requested_segments.prefix_min_version,
              requested_segments.duplicate_version_row_count,
              requested_segments.prefix_invalid_version_row_count,
              requested_segments.pause_boundary_count,
              requested_segments.pause_version,
              requested_segments.pause_event_type,
              requested_segments.pause_payload_json,
              requested_segments.paused_at,
              requested_segments.archive_boundary_count,
              requested_segments.restore_boundary_count,
              requested_segments.archive_version,
              requested_segments.archived_at,
              requested_segments.restore_version,
              requested_segments.restored_at,
              requested_segments.invalid_interval_event_count,
              requested_segments.created_event_count,
              requested_segments.invalid_segment_count,
              requested_segments.cumulative_invalid_segment_count,
              NULL AS ledger_event_count,
              NULL AS ledger_min_version,
              NULL AS ledger_max_version,
              NULL AS ledger_duplicate_version_row_count,
              NULL AS ledger_invalid_version_row_count,
              NULL AS current_schedule_count,
              NULL AS current_version,
              NULL AS current_version_storage_class,
              NULL AS current_state,
              NULL AS lifecycle_event_count,
              NULL AS invalid_lifecycle_event_count,
              NULL AS final_lifecycle_state,
              NULL AS activation_segment_count,
              NULL AS invalid_activation_segment_count
       FROM requested_segments
       ORDER BY row_order ASC, aggregate_version ASC, sequence ASC`,
    ).all(
      JSON.stringify(requestedActivations),
      input.scheduleId,
      input.scheduleId,
    ) as Array<{
      row_order: 0 | 1;
      row_kind: "summary" | "activation";
      aggregate_version: number | null;
      sequence: number | null;
      activation_ordinal: number | null;
      previous_activation_version: number | null;
      prefix_event_count: number | null;
      prefix_min_version: number | null;
      duplicate_version_row_count: number | null;
      prefix_invalid_version_row_count: number | null;
      pause_boundary_count: number | null;
      pause_version: number | null;
      pause_event_type:
        | "assistant.schedule.paused"
        | "assistant.schedule.scope-blocked"
        | null;
      pause_payload_json: string | null;
      paused_at: string | null;
      archive_boundary_count: number | null;
      restore_boundary_count: number | null;
      archive_version: number | null;
      archived_at: string | null;
      restore_version: number | null;
      restored_at: string | null;
      invalid_interval_event_count: number | null;
      created_event_count: number | null;
      invalid_segment_count: number | null;
      cumulative_invalid_segment_count: number | null;
      ledger_event_count: number | null;
      ledger_min_version: number | null;
      ledger_max_version: number | null;
      ledger_duplicate_version_row_count: number | null;
      ledger_invalid_version_row_count: number | null;
      current_schedule_count: number | null;
      current_version: number | null;
      current_version_storage_class: string | null;
      current_state: string | null;
      lifecycle_event_count: number | null;
      invalid_lifecycle_event_count: number | null;
      final_lifecycle_state: string | null;
      activation_segment_count: number | null;
      invalid_activation_segment_count: number | null;
    }>;
    const summaryRows = provenanceRows.filter(
      (row) => row.row_kind === "summary",
    );
    const detailRows = provenanceRows.filter(
      (row) => row.row_kind === "activation",
    );
    const summary = summaryRows[0];
    this.lastAssistantScheduleHistoryQueryMetrics = {
      pageQueryKind,
      pageRowCount: rows.length,
      provenanceRowCount: provenanceRows.length,
      provenanceSummaryRowCount: summaryRows.length,
      provenanceDetailRowCount: detailRows.length,
      validatedActivationSegmentCount:
        summary?.activation_segment_count ?? null,
      validatedThroughVersion: summary?.current_version ?? null,
    };
    const currentVersion = summary?.current_version;
    const ledgerVersionSequenceValid =
      summaryRows.length === 1 &&
      summary !== undefined &&
      detailRows.length === requestedActivations.length &&
      summary.current_schedule_count === 1 &&
      summary.current_version_storage_class === "integer" &&
      currentVersion !== null &&
      Number.isSafeInteger(currentVersion) &&
      currentVersion > 0 &&
      summary.ledger_event_count === currentVersion &&
      summary.ledger_min_version === 1 &&
      summary.ledger_max_version === currentVersion &&
      summary.ledger_duplicate_version_row_count === 0 &&
      summary.ledger_invalid_version_row_count === 0 &&
      summary.lifecycle_event_count === currentVersion &&
      summary.invalid_lifecycle_event_count === 0 &&
      summary.final_lifecycle_state === summary.current_state &&
      summary.invalid_activation_segment_count === 0;
    if (!ledgerVersionSequenceValid) {
      throw new AgentHostIntegrityError(
        "An assistant schedule activation history boundary is invalid.",
      );
    }
    const factsByVersion = new Map<number, {
      activationOrdinal: number;
      previousActivationVersion?: number;
      versionSequenceValid: boolean;
      cumulativeInvalidSegmentCount: number;
      pauseBoundaryCount: number;
      archiveRestorePairCount: number;
      invalidIntervalEventCount: number;
      createdEventCount: number;
      pauseBoundary?: {
        pauseVersion: number;
        eventType:
          | "assistant.schedule.paused"
          | "assistant.schedule.scope-blocked";
        createdAt: string;
        payload: unknown;
      };
      archiveRestoreBoundary?: {
        archiveVersion: number;
        archivedAt: string;
        restoreVersion: number;
        restoredAt: string;
      };
    }>();
    for (const provenance of detailRows) {
      if (provenance.aggregate_version === null) continue;
      const versionSequenceValid =
        provenance.prefix_event_count === provenance.aggregate_version &&
        provenance.prefix_min_version === 1 &&
        provenance.duplicate_version_row_count === 0 &&
        provenance.prefix_invalid_version_row_count === 0;
      if (
        !versionSequenceValid ||
        provenance.invalid_segment_count !== 0 ||
        provenance.cumulative_invalid_segment_count !== 0
      ) {
        throw new AgentHostIntegrityError(
          "An assistant schedule activation history boundary is invalid.",
        );
      }
      if (
        activatedVersionSet.has(provenance.aggregate_version) &&
        factsByVersion.has(provenance.aggregate_version)
      ) {
        throw new AgentHostIntegrityError(
          "An assistant schedule activation history version is duplicated.",
        );
      }
      const hasBoundary =
        provenance.pause_version !== null ||
        provenance.pause_event_type !== null ||
        provenance.pause_payload_json !== null ||
        provenance.paused_at !== null;
      let pauseBoundary: {
        pauseVersion: number;
        eventType:
          | "assistant.schedule.paused"
          | "assistant.schedule.scope-blocked";
        createdAt: string;
        payload: unknown;
      } | undefined;
      if (hasBoundary) {
        if (
          provenance.pause_version === null ||
          provenance.pause_event_type === null ||
          provenance.pause_payload_json === null ||
          provenance.paused_at === null
        ) {
          throw new AgentHostIntegrityError(
            "An assistant schedule pause history boundary is incomplete.",
          );
        }
        let payload: unknown;
        try {
          payload = JSON.parse(provenance.pause_payload_json);
        } catch (error) {
          throw new AgentHostIntegrityError(
            "An assistant schedule pause history payload is invalid.",
            { cause: error },
          );
        }
        pauseBoundary = {
          pauseVersion: provenance.pause_version,
          eventType: provenance.pause_event_type,
          createdAt: provenance.paused_at,
          payload,
        };
        const payloadResult = provenance.pause_event_type ===
            "assistant.schedule.paused"
          ? assistantSchedulePausedHistoryPayloadSchema.safeParse(payload)
          : assistantScheduleScopeBlockedHistoryPayloadSchema.safeParse(
              payload,
            );
        if (!payloadResult.success) {
          throw new AgentHostIntegrityError(
            "An assistant schedule pause history payload is invalid.",
          );
        }
      }
      if (!activatedVersionSet.has(provenance.aggregate_version)) continue;
      const archiveBoundaryCount = provenance.archive_boundary_count;
      const restoreBoundaryCount = provenance.restore_boundary_count;
      if (archiveBoundaryCount === null || restoreBoundaryCount === null) {
        throw new AgentHostIntegrityError(
          "An assistant schedule archive restore history boundary is incomplete.",
        );
      }
      const hasArchiveRestoreBoundary =
        archiveBoundaryCount > 0 || restoreBoundaryCount > 0;
      let archiveRestoreBoundary: {
        archiveVersion: number;
        archivedAt: string;
        restoreVersion: number;
        restoredAt: string;
      } | undefined;
      if (hasArchiveRestoreBoundary) {
        if (
          archiveBoundaryCount !== restoreBoundaryCount ||
          archiveBoundaryCount < 1 ||
          provenance.archive_version === null ||
          provenance.archived_at === null ||
          provenance.restore_version === null ||
          provenance.restored_at === null ||
          provenance.archive_version >= provenance.restore_version ||
          provenance.restore_version >= provenance.aggregate_version
        ) {
          throw new AgentHostIntegrityError(
            "An assistant schedule archive restore history boundary is invalid.",
          );
        }
        archiveRestoreBoundary = {
          archiveVersion: provenance.archive_version,
          archivedAt: provenance.archived_at,
          restoreVersion: provenance.restore_version,
          restoredAt: provenance.restored_at,
        };
      }
      factsByVersion.set(provenance.aggregate_version, {
        activationOrdinal: provenance.activation_ordinal!,
        ...(provenance.previous_activation_version === null
          ? {}
          : {
              previousActivationVersion:
                provenance.previous_activation_version,
            }),
        versionSequenceValid,
        cumulativeInvalidSegmentCount:
          provenance.cumulative_invalid_segment_count!,
        pauseBoundaryCount: provenance.pause_boundary_count!,
        archiveRestorePairCount: restoreBoundaryCount,
        invalidIntervalEventCount: provenance.invalid_interval_event_count!,
        createdEventCount: provenance.created_event_count!,
        ...(pauseBoundary ? { pauseBoundary } : {}),
        ...(archiveRestoreBoundary ? { archiveRestoreBoundary } : {}),
      });
    }
    return records.map((record) => {
      if (record.eventType !== "assistant.schedule.activated") return record;
      const activationFacts = factsByVersion.get(record.aggregateVersion);
      return {
        ...record,
        ...(activationFacts ? { activationFacts } : {}),
      };
    });
  }

  listOutbox(afterSequence = 0, limit = 100): OutboxEventRecord[] {
    const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.database
      .prepare(
        `SELECT sequence, event_id, aggregate_type, aggregate_id, aggregate_version,
                event_type, payload_json, created_at, published_at
         FROM outbox_events
         WHERE sequence > ?
         ORDER BY sequence ASC
         LIMIT ?`,
      )
      .all(afterSequence, boundedLimit) as OutboxRow[];
    return rows.map((row) => ({
      sequence: row.sequence,
      eventId: row.event_id,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      aggregateVersion: row.aggregate_version,
      eventType: row.event_type,
      payload: JSON.parse(row.payload_json),
      createdAt: row.created_at,
      ...(row.published_at ? { publishedAt: row.published_at } : {}),
    }));
  }

  listTerminalRuntimeOutbox(
    afterSequence = 0,
    limit = 100,
  ): OutboxEventRecord[] {
    const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.database
      .prepare(
        `SELECT sequence, event_id, aggregate_type, aggregate_id, aggregate_version,
                event_type, payload_json, created_at, published_at
         FROM outbox_events
         WHERE sequence > ?
           AND aggregate_type = 'runtime-session'
           AND event_type IN (
             'runtime.session.completed',
             'runtime.session.failed',
             'runtime.session.cancelled',
             'runtime.session.interrupted'
           )
         ORDER BY sequence ASC
         LIMIT ?`,
      )
      .all(afterSequence, boundedLimit) as OutboxRow[];
    return rows.map((row) => ({
      sequence: row.sequence,
      eventId: row.event_id,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      aggregateVersion: row.aggregate_version,
      eventType: row.event_type,
      payload: JSON.parse(row.payload_json),
      createdAt: row.created_at,
      ...(row.published_at ? { publishedAt: row.published_at } : {}),
    }));
  }

  claimRuntimeTerminalDeliveries(
    input: RuntimeTerminalClaimDueInput,
  ): RuntimeTerminalClaimDueResult {
    assertRuntimeTerminalConsumerId(input.consumerId);
    assertRuntimeIdentifier(
      input.workerOwnerId,
      "Runtime terminal worker owner ID",
    );
    const limit = input.limit ?? 25;
    if (!Number.isSafeInteger(limit) || limit < 2 || limit > 100) {
      throw new AgentHostConflictError(
        "The runtime terminal claim page size is invalid.",
      );
    }
    const claimLeaseMs = input.claimLeaseMs ?? 30_000;
    if (
      !Number.isSafeInteger(claimLeaseMs) ||
      claimLeaseMs < 1_000 ||
      claimLeaseMs > 5 * 60 * 1_000
    ) {
      throw new AgentHostConflictError(
        "The runtime terminal claim lease is invalid.",
      );
    }
    const nowMs = input.nowMs ?? Date.now();
    assertNonnegativeInteger(
      nowMs,
      "Runtime terminal claim timestamp",
    );

    return this.database.transaction(() => {
      const consumer = this.runtimeTerminalConsumerRow(
        input.consumerId,
      );
      if (!consumer) {
        throw new AgentHostIntegrityError(
          "The runtime terminal consumer is unavailable.",
        );
      }
      if (consumer.state !== "active") {
        throw new AgentHostConflictError(
          "The runtime terminal consumer is paused.",
        );
      }

      const scanLimit = Math.min(
        1_000,
        Math.max(100, limit * 8),
      );
      const candidates = this.runtimeTerminalCandidates(
        input.consumerId,
        consumer.scan_after_sequence,
        scanLimit,
        nowMs,
      );
      const claims: RuntimeTerminalClaimDueResult["deliveries"] = [];
      let scanAfterSequence = consumer.scan_after_sequence;
      const now = new Date(nowMs).toISOString();

      for (const candidate of candidates) {
        scanAfterSequence = candidate.sequence;
        const delivery = this.runtimeTerminalDeliveryRow(
          input.consumerId,
          candidate.sequence,
        );
        if (!delivery) {
          throw new AgentHostIntegrityError(
            "The runtime terminal delivery could not be materialized.",
          );
        }
        assertRuntimeTerminalTuple(
          delivery,
          candidate,
        );
        assertPersistedRuntimeTerminalClaimStructure(
          delivery,
          candidate,
        );
        const claimable =
          (
            (
              delivery.state === "pending" ||
              delivery.state === "deferred"
            ) &&
            delivery.next_attempt_at_ms <= nowMs
          ) ||
          (
            delivery.state === "claimed" &&
            delivery.claim_expires_at_ms !== null &&
            delivery.claim_expires_at_ms <= nowMs
          );
        if (!claimable) continue;

        let safePayload: RuntimeTerminalClaimDueResult["deliveries"][number]["payload"];
        try {
          const parsed =
            runtimeTerminalEventPayloadSchema.parse(
              candidate.payload_json === null
                ? undefined
                : JSON.parse(candidate.payload_json),
            );
          if (
            candidate.event_type !==
              `runtime.session.${parsed.state}` ||
            candidate.aggregate_id !== parsed.sessionId
          ) {
            throw new Error("terminal tuple mismatch");
          }
          safePayload = parsed;
        } catch {
          this.quarantineMalformedRuntimeTerminalDelivery(
            delivery,
            nowMs,
            now,
          );
          continue;
        }

        const claimNonce = randomUUID();
        const claimNonceHash = runtimeTerminalClaimNonceHash(
          claimNonce,
        );
        const claimExpiresAtMs = nowMs + claimLeaseMs;
        const updated = this.database
          .prepare(
            `UPDATE runtime_terminal_deliveries
             SET state = 'claimed',
                 claim_owner_id = ?,
                 claim_nonce_hash = ?,
                 claim_expires_at_ms = ?,
                 transition_owner_id = NULL,
                 transition_nonce_hash = NULL,
                 transition_claim_version = NULL,
                 attempt_count = MIN(attempt_count + 1, 1000000),
                 next_attempt_at_ms = 0,
                 failure_code = NULL,
                 acknowledged_at = NULL,
                 updated_at = ?,
                 version = version + 1
             WHERE consumer_id = ?
               AND outbox_sequence = ?
               AND version = ?
               AND (
                 (
                   state IN ('pending', 'deferred')
                   AND next_attempt_at_ms <= ?
                 )
                 OR
                 (
                   state = 'claimed'
                   AND claim_expires_at_ms <= ?
                 )
               )`,
          )
          .run(
            input.workerOwnerId,
            claimNonceHash,
            claimExpiresAtMs,
            now,
            input.consumerId,
            candidate.sequence,
            delivery.version,
            nowMs,
            nowMs,
          );
        if (updated.changes !== 1) {
          continue;
        }
        const claimed = this.runtimeTerminalDeliveryRow(
          input.consumerId,
          candidate.sequence,
        );
        if (
          !claimed ||
          claimed.state !== "claimed" ||
          claimed.claim_owner_id !== input.workerOwnerId ||
          claimed.claim_nonce_hash !== claimNonceHash ||
          claimed.claim_expires_at_ms !== claimExpiresAtMs
        ) {
          throw new AgentHostIntegrityError(
            "The runtime terminal claim could not be verified.",
          );
        }
        claims.push({
          protocolVersion:
            RUNTIME_TERMINAL_CONSUMER_PROTOCOL_VERSION,
          consumerId: input.consumerId,
          outboxSequence: candidate.sequence,
          eventId: candidate.event_id,
          aggregateId: candidate.aggregate_id,
          aggregateVersion: candidate.aggregate_version,
          claimOwnerId: input.workerOwnerId,
          claimNonce,
          deliveryVersion: claimed.version,
          eventType: candidate.event_type,
          payload: safePayload,
          resultConsumer: "ari-runtime-chat-v1",
          claimExpiresAt: new Date(claimExpiresAtMs).toISOString(),
          attemptCount: claimed.attempt_count,
        });
        if (claims.length >= limit) break;
      }

      let consumerVersion = consumer.version;
      if (scanAfterSequence !== consumer.scan_after_sequence) {
        const advanced = this.database
          .prepare(
            `UPDATE runtime_terminal_consumers
             SET scan_after_sequence = ?,
                 version = version + 1,
                 updated_at = ?
             WHERE consumer_id = ? AND version = ?`,
          )
          .run(
            scanAfterSequence,
            now,
            input.consumerId,
            consumer.version,
          );
        if (advanced.changes !== 1) {
          throw new AgentHostConflictError(
            "The runtime terminal consumer cursor changed.",
          );
        }
        consumerVersion += 1;
      }
      return {
        protocolVersion:
          RUNTIME_TERMINAL_CONSUMER_PROTOCOL_VERSION,
        consumerId: input.consumerId,
        consumerVersion,
        deliveries: claims,
      };
    }).immediate();
  }

  acknowledgeRuntimeTerminalDelivery(
    input: RuntimeTerminalClaimTupleInput,
  ): RuntimeTerminalAckResult {
    assertRuntimeTerminalClaimTupleInput(input);
    const nowMs = input.nowMs ?? Date.now();
    assertNonnegativeInteger(
      nowMs,
      "Runtime terminal acknowledgement timestamp",
    );
    const nonceHash = runtimeTerminalClaimNonceHash(
      input.claimNonce,
    );
    return this.database.transaction(() => {
      const current = this.requiredRuntimeTerminalDelivery(
        input.consumerId,
        input.outboxSequence,
      );
      assertExactRuntimeTerminalClaimTuple(current, input);
      if (current.state === "acknowledged") {
        assertRuntimeTerminalTransitionReplay(
          current,
          input,
          nonceHash,
        );
        return {
          acknowledged: true as const,
          replayed: true,
          deliveryVersion: current.version,
        };
      }
      assertCurrentRuntimeTerminalClaim(
        current,
        input,
        nowMs,
      );
      const now = new Date(nowMs).toISOString();
      const updated = this.database
        .prepare(
          `UPDATE runtime_terminal_deliveries
           SET state = 'acknowledged',
               claim_owner_id = NULL,
               claim_nonce_hash = NULL,
               claim_expires_at_ms = NULL,
               transition_owner_id = ?,
               transition_nonce_hash = ?,
               transition_claim_version = ?,
               next_attempt_at_ms = 0,
               failure_code = NULL,
               acknowledged_at = ?,
               updated_at = ?,
               version = version + 1
           WHERE consumer_id = ?
             AND outbox_sequence = ?
             AND state = 'claimed'
             AND version = ?
             AND claim_owner_id = ?
             AND claim_nonce_hash = ?
             AND claim_expires_at_ms > ?`,
        )
        .run(
          input.claimOwnerId,
          nonceHash,
          input.deliveryVersion,
          now,
          now,
          input.consumerId,
          input.outboxSequence,
          input.deliveryVersion,
          input.claimOwnerId,
          nonceHash,
          nowMs,
        );
      if (updated.changes !== 1) {
        throw new AgentHostConflictError(
          "The runtime terminal claim changed before acknowledgement.",
        );
      }
      return {
        acknowledged: true as const,
        replayed: false,
        deliveryVersion: input.deliveryVersion + 1,
      };
    }).immediate();
  }

  deferRuntimeTerminalDelivery(
    input: RuntimeTerminalDeferInput,
  ): RuntimeTerminalDeferResult {
    assertRuntimeTerminalClaimTupleInput(input);
    assertRuntimeTerminalFailureCode(input.failureCode);
    const nowMs = input.nowMs ?? Date.now();
    assertNonnegativeInteger(
      nowMs,
      "Runtime terminal defer timestamp",
    );
    const nonceHash = runtimeTerminalClaimNonceHash(
      input.claimNonce,
    );
    return this.database.transaction(() => {
      const current = this.requiredRuntimeTerminalDelivery(
        input.consumerId,
        input.outboxSequence,
      );
      assertExactRuntimeTerminalClaimTuple(current, input);
      if (current.state === "deferred") {
        assertRuntimeTerminalTransitionReplay(
          current,
          input,
          nonceHash,
        );
        if (current.failure_code !== input.failureCode) {
          throw new AgentHostConflictError(
            "The runtime terminal defer replay changed failure class.",
          );
        }
        return {
          deferred: true as const,
          replayed: true,
          deliveryVersion: current.version,
          attemptCount: current.attempt_count,
          nextAttemptAt: new Date(
            current.next_attempt_at_ms,
          ).toISOString(),
          failureCode: current.failure_code,
        };
      }
      assertCurrentRuntimeTerminalClaim(
        current,
        input,
        nowMs,
      );
      const nextAttemptAtMs =
        nowMs + runtimeTerminalRetryDelayMs(
          current.attempt_count,
        );
      const now = new Date(nowMs).toISOString();
      const updated = this.database
        .prepare(
          `UPDATE runtime_terminal_deliveries
           SET state = 'deferred',
               claim_owner_id = NULL,
               claim_nonce_hash = NULL,
               claim_expires_at_ms = NULL,
               transition_owner_id = ?,
               transition_nonce_hash = ?,
               transition_claim_version = ?,
               next_attempt_at_ms = ?,
               failure_code = ?,
               acknowledged_at = NULL,
               updated_at = ?,
               version = version + 1
           WHERE consumer_id = ?
             AND outbox_sequence = ?
             AND state = 'claimed'
             AND version = ?
             AND claim_owner_id = ?
             AND claim_nonce_hash = ?
             AND claim_expires_at_ms > ?`,
        )
        .run(
          input.claimOwnerId,
          nonceHash,
          input.deliveryVersion,
          nextAttemptAtMs,
          input.failureCode,
          now,
          input.consumerId,
          input.outboxSequence,
          input.deliveryVersion,
          input.claimOwnerId,
          nonceHash,
          nowMs,
        );
      if (updated.changes !== 1) {
        throw new AgentHostConflictError(
          "The runtime terminal claim changed before defer.",
        );
      }
      return {
        deferred: true as const,
        replayed: false,
        deliveryVersion: input.deliveryVersion + 1,
        attemptCount: current.attempt_count,
        nextAttemptAt: new Date(nextAttemptAtMs).toISOString(),
        failureCode: input.failureCode,
      };
    }).immediate();
  }

  runtimeTerminalConsumerStatus(
    input: RuntimeTerminalConsumerStatusInput,
  ): RuntimeTerminalConsumerStatusResult {
    assertRuntimeTerminalConsumerId(input.consumerId);
    const nowMs = input.nowMs ?? Date.now();
    assertNonnegativeInteger(
      nowMs,
      "Runtime terminal status timestamp",
    );
    const consumer = this.runtimeTerminalConsumerRow(
      input.consumerId,
    );
    if (!consumer) {
      throw new AgentHostIntegrityError(
        "The runtime terminal consumer is unavailable.",
      );
    }
    const rows = this.database
      .prepare(
        `SELECT state, COUNT(*) AS count
         FROM runtime_terminal_deliveries
         WHERE consumer_id = ?
         GROUP BY state`,
      )
      .all(input.consumerId) as Array<{
        state: RuntimeTerminalDeliveryRow["state"];
        count: number;
      }>;
    const counts = {
      pending: 0,
      claimed: 0,
      deferred: 0,
      acknowledged: 0,
    };
    for (const row of rows) counts[row.state] = row.count;

    const missing = this.database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM outbox_events o
         JOIN runtime_sessions s
           ON s.session_id = o.aggregate_id
         LEFT JOIN runtime_terminal_deliveries d
           ON d.consumer_id = ?
          AND d.outbox_sequence = o.sequence
         WHERE s.result_consumer = ?
           AND o.aggregate_type = 'runtime-session'
           AND o.event_type IN (
             'runtime.session.completed',
             'runtime.session.failed',
             'runtime.session.cancelled',
             'runtime.session.interrupted'
           )
           AND d.outbox_sequence IS NULL`,
      )
      .get(input.consumerId, input.consumerId) as {
        count: number;
      };
    if (missing.count > 0) {
      throw new AgentHostIntegrityError(
        "A Runtime Chat terminal event is missing its durable delivery.",
      );
    }

    const failureCounts = {
      binding_missing: 0,
      malformed_payload: 0,
      provenance_mismatch: 0,
      store_io_transient: 0,
      version_mismatch: 0,
    };
    const failureRows = this.database
      .prepare(
        `SELECT failure_code, COUNT(*) AS count
         FROM runtime_terminal_deliveries
         WHERE consumer_id = ? AND failure_code IS NOT NULL
         GROUP BY failure_code`,
      )
      .all(input.consumerId) as Array<{
        failure_code: RuntimeTerminalFailureCode;
        count: number;
      }>;
    for (const row of failureRows) {
      failureCounts[row.failure_code] = row.count;
    }

    const schedule = this.database
      .prepare(
        `SELECT
           MIN(
             CASE
               WHEN state = 'pending' THEN created_at
               WHEN state = 'deferred'
                 AND next_attempt_at_ms <= ? THEN created_at
               WHEN state = 'claimed'
                 AND claim_expires_at_ms <= ? THEN created_at
             END
           ) AS oldest_due_created_at,
           MIN(
             CASE
               WHEN state = 'deferred'
                 AND next_attempt_at_ms > ? THEN next_attempt_at_ms
               WHEN state = 'claimed'
                 AND claim_expires_at_ms > ? THEN claim_expires_at_ms
             END
           ) AS next_retry_at_ms
         FROM runtime_terminal_deliveries
         WHERE consumer_id = ?`,
      )
      .get(
        nowMs,
        nowMs,
        nowMs,
        nowMs,
        input.consumerId,
      ) as {
        oldest_due_created_at: string | null;
        next_retry_at_ms: number | null;
      };
    const oldestDueCreatedAt =
      schedule.oldest_due_created_at ?? undefined;
    const oldestDueAtMs = oldestDueCreatedAt
      ? Date.parse(oldestDueCreatedAt)
      : Number.NaN;
    return {
      protocolVersion:
        RUNTIME_TERMINAL_CONSUMER_PROTOCOL_VERSION,
      consumerId: input.consumerId,
      consumerState: consumer.state,
      consumerVersion: consumer.version,
      counts,
      failureCounts,
      ...(Number.isFinite(oldestDueAtMs)
        ? {
            oldestDueAgeMs: Math.max(
              0,
              nowMs - oldestDueAtMs,
            ),
          }
        : {}),
      ...(schedule.next_retry_at_ms !== null
        ? {
            nextRetryAt: new Date(
              schedule.next_retry_at_ms,
            ).toISOString(),
          }
        : {}),
    };
  }

  acknowledgeOutbox(sequence: number, timestamp = new Date().toISOString()): boolean {
    return (
      this.database
        .prepare(
          `UPDATE outbox_events SET published_at = COALESCE(published_at, ?)
           WHERE sequence = ?`,
        )
        .run(timestamp, sequence).changes === 1
    );
  }

  migrateJson(
    sourceText: string,
    mode: "dry-run" | "commit",
    idempotencyKey?: string,
  ): JsonMigrationResult {
    if (Buffer.byteLength(sourceText, "utf8") > 50 * 1024 * 1024) {
      throw new AgentHostIntegrityError("The migration source exceeds the 50 MiB limit.");
    }
    const prepared = prepareJsonMigration(sourceText);
    if (mode === "dry-run") {
      return { mode: "dry-run", ...prepared.summary };
    }

    const runId = idempotencyKey
      ? `migration:${sha256(idempotencyKey)}`
      : randomUUID();
    const existing = this.database
      .prepare(
        `SELECT source_version, source_hash, imported_hash, source_size_bytes,
                record_count, collection_counts_json, state
         FROM migration_runs WHERE run_id = ?`,
      )
      .get(runId) as
      | {
          source_version: number;
          source_hash: string;
          imported_hash: string;
          source_size_bytes: number;
          record_count: number;
          collection_counts_json: string;
          state: "committed" | "rolled_back";
        }
      | undefined;
    if (existing) {
      if (existing.source_hash !== prepared.summary.sourceHash) {
        throw new AgentHostConflictError(
          "The migration idempotency key was already used with different source data.",
        );
      }
      if (existing.state !== "committed") {
        throw new AgentHostConflictError("The migration idempotency key belongs to a rolled-back import.");
      }
      return {
        runId,
        mode: "committed",
        sourceVersion: existing.source_version,
        sourceHash: existing.source_hash,
        importedHash: existing.imported_hash,
        sourceSizeBytes: existing.source_size_bytes,
        recordCount: existing.record_count,
        collectionCounts: JSON.parse(existing.collection_counts_json) as Record<string, number>,
      };
    }
    const now = new Date().toISOString();
    this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO migration_runs(
             run_id, source_version, source_hash, imported_hash, source_size_bytes,
             record_count, collection_counts_json, snapshot_json, state, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'committed', ?, ?)`,
        )
        .run(
          runId,
          prepared.summary.sourceVersion,
          prepared.summary.sourceHash,
          prepared.summary.importedHash,
          prepared.summary.sourceSizeBytes,
          prepared.summary.recordCount,
          canonicalJson(prepared.summary.collectionCounts),
          prepared.snapshot,
          now,
          now,
        );
      const insert = this.database.prepare(
        `INSERT INTO migration_records(
           run_id, collection_name, ordinal, record_key, record_hash, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const record of prepared.records) {
        insert.run(
          runId,
          record.collection,
          record.ordinal,
          record.key,
          record.hash,
          record.payload,
        );
      }
    }).immediate();

    const roundTrip = this.migrationSnapshot(runId);
    if (!roundTrip || sha256(roundTrip) !== prepared.summary.importedHash) {
      this.rollbackMigration(runId);
      throw new AgentHostIntegrityError("The SQLite migration round-trip checksum did not match.");
    }
    return { runId, mode: "committed", ...prepared.summary };
  }

  migrationSnapshot(runId: string): string | undefined {
    const row = this.database
      .prepare(
        "SELECT snapshot_json FROM migration_runs WHERE run_id = ? AND state = 'committed'",
      )
      .get(runId) as { snapshot_json: string | null } | undefined;
    return row?.snapshot_json ?? undefined;
  }

  rollbackMigration(runId: string): boolean {
    return this.database.transaction(() => {
      const deleted = this.database
        .prepare("DELETE FROM migration_records WHERE run_id = ?")
        .run(runId);
      const updated = this.database
        .prepare(
          `UPDATE migration_runs
           SET state = 'rolled_back', snapshot_json = NULL, updated_at = ?
           WHERE run_id = ? AND state = 'committed'`,
        )
        .run(new Date().toISOString(), runId);
      return updated.changes === 1 && deleted.changes >= 0;
    }).immediate();
  }

  migrationRecordCount(runId: string): number {
    const row = this.database
      .prepare("SELECT COUNT(*) AS count FROM migration_records WHERE run_id = ?")
      .get(runId) as { count: number };
    return row.count;
  }

  async backup(destination: string): Promise<void> {
    const resolved = path.resolve(destination);
    mkdirSync(path.dirname(resolved), { recursive: true });
    await this.database.backup(resolved);
  }

  close(): void {
    try {
      if (this.database.open) {
        try {
          this.database.pragma("wal_checkpoint(TRUNCATE)");
        } finally {
          this.database.close();
        }
      }
    } finally {
      this.releaseOwnedDatabaseLock();
    }
  }

  private releaseOwnedDatabaseLock(): void {
    if (
      this.databaseLockReleased ||
      !this.releaseDatabaseLockOnClose
    ) {
      return;
    }
    releaseOnlineWriterLease(this.databaseLock as OnlineWriterLease);
    this.databaseLockReleased = true;
  }

  private applyMigrations(
    databasePath: string,
    options: AgentHostDatabaseOptions,
    targetSchemaVersion: AgentHostMigrationId,
  ): number {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    const row = this.database
      .prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
      .get() as { version: number };
    if (
      row.version > 0 &&
      row.version < targetSchemaVersion &&
      options.migrationPermit === undefined
    ) {
      this.ensurePreMigrationBackup(
        databasePath,
        row.version,
        targetSchemaVersion,
      );
    }
    if (row.version > targetSchemaVersion) {
      throw new AgentHostIntegrityError(
        "The Agent Host database was created by a newer schema version.",
      );
    }

    for (const migration of MIGRATIONS) {
      if (migration.version > targetSchemaVersion) break;
      const existing = this.database
        .prepare("SELECT checksum FROM schema_migrations WHERE version = ?")
        .get(migration.version) as { checksum: string } | undefined;
      if (existing) {
        if (existing.checksum !== migration.checksum) {
          throw new AgentHostIntegrityError("An applied Agent Host migration checksum changed.");
        }
        continue;
      }
      this.database.transaction(() => {
        this.database.exec(migration.sql);
        this.database
          .prepare(
            "INSERT INTO schema_migrations(version, checksum, applied_at) VALUES (?, ?, ?)",
          )
          .run(migration.version, migration.checksum, new Date().toISOString());
      }).immediate();
      if (options.testMigrationFailureAfterVersion === migration.version) {
        throw new AgentHostIntegrityError(
          "The coordinated Host database migration failed at an injected stage.",
        );
      }
    }
    return targetSchemaVersion;
  }

  private ensurePreMigrationBackup(
    databasePath: string,
    fromVersion: number,
    toVersion: number,
  ): void {
    const destination =
      `${databasePath}.pre-v${fromVersion}-to-v${toVersion}.bak`;
    const identityPath = `${destination}.identity.json`;
    if (!existsSync(destination)) {
      this.database.pragma("wal_checkpoint(FULL)");
      const sourceIdentity = fileIdentity(databasePath);
      this.database.prepare("VACUUM INTO ?").run(destination);
      const backupIdentity = fileIdentity(destination);
      const temporaryIdentityPath =
        `${identityPath}.${randomUUID()}.tmp`;
      writeFileSync(
        temporaryIdentityPath,
        canonicalJson({
          schemaVersion: 1,
          sourceVersion: fromVersion,
          targetVersion: toVersion,
          sourceByteCount: sourceIdentity.byteCount,
          sourceSha256: sourceIdentity.sha256,
          backupByteCount: backupIdentity.byteCount,
          backupSha256: backupIdentity.sha256,
        }),
        { encoding: "utf8", flag: "wx" },
      );
      renameSync(temporaryIdentityPath, identityPath);
    } else if (!existsSync(identityPath)) {
      throw new AgentHostIntegrityError(
        "The pre-migration Agent Host backup identity is unavailable.",
      );
    }

    const backupInspection = inspectExistingDatabaseBeforeWrite(destination);
    const identity = verifiedBackupIdentity(
      identityPath,
      destination,
      databasePath,
      fromVersion,
      toVersion,
    );
    if (
      backupInspection.sourceSchemaVersion !== fromVersion ||
      !identity
    ) {
      throw new AgentHostIntegrityError(
        "The pre-migration Agent Host backup could not be verified.",
      );
    }
  }

  private assertLeaseFence(
    leaseName: string,
    ownerId: string,
    epoch: number,
    nowMs: number,
  ): void {
    const row = this.database
      .prepare(
        `SELECT lease_name, owner_id, epoch, expires_at_ms
         FROM scheduler_leases
         WHERE lease_name = ? AND owner_id = ? AND epoch = ? AND expires_at_ms > ?`,
      )
      .get(leaseName, ownerId, epoch, nowMs) as LeaseRow | undefined;
    if (!row) throw new AgentHostConflictError("The scheduler lease fence is no longer valid.");
  }

  private runtimeTerminalConsumerRow(
    consumerId: RuntimeTerminalConsumerId,
  ): RuntimeTerminalConsumerRow | undefined {
    return this.database
      .prepare(
        `SELECT consumer_id, protocol_version,
                scan_after_sequence, state, version,
                created_at, updated_at
         FROM runtime_terminal_consumers
         WHERE consumer_id = ?`,
      )
      .get(consumerId) as RuntimeTerminalConsumerRow | undefined;
  }

  private runtimeTerminalDeliveryRow(
    consumerId: RuntimeTerminalConsumerId,
    outboxSequence: number,
  ): RuntimeTerminalDeliveryRow | undefined {
    return this.database
      .prepare(
        `SELECT ${RUNTIME_TERMINAL_DELIVERY_COLUMNS}
         FROM runtime_terminal_deliveries
         WHERE consumer_id = ? AND outbox_sequence = ?`,
      )
      .get(
        consumerId,
        outboxSequence,
      ) as RuntimeTerminalDeliveryRow | undefined;
  }

  private requiredRuntimeTerminalDelivery(
    consumerId: RuntimeTerminalConsumerId,
    outboxSequence: number,
  ): RuntimeTerminalDeliveryRow {
    const row = this.runtimeTerminalDeliveryRow(
      consumerId,
      outboxSequence,
    );
    if (!row) {
      throw new AgentHostConflictError(
        "The runtime terminal delivery is unavailable.",
      );
    }
    return row;
  }

  private runtimeTerminalCandidates(
    consumerId: RuntimeTerminalConsumerId,
    afterSequence: number,
    limit: number,
    nowMs: number,
  ): RuntimeTerminalCandidateRow[] {
    const select = (comparison: ">" | "<=", pageLimit: number) =>
      this.database
        .prepare(
          `SELECT o.sequence, o.event_id, o.aggregate_id,
                   o.aggregate_version, o.event_type,
                   CASE
                     WHEN length(CAST(o.payload_json AS BLOB)) <= ?
                     THEN CASE
                       WHEN json_valid(o.payload_json) = 1
                       THEN o.payload_json
                       ELSE NULL
                     END
                     ELSE NULL
                   END AS payload_json,
                   o.created_at
           FROM runtime_terminal_deliveries d
           JOIN outbox_events o
             ON o.sequence = d.outbox_sequence
            AND o.event_id = d.event_id
            AND o.aggregate_id = d.aggregate_id
            AND o.aggregate_version = d.aggregate_version
           JOIN runtime_sessions s
             ON s.session_id = o.aggregate_id
           WHERE d.consumer_id = ?
             AND s.result_consumer = d.consumer_id
             AND (
               (
                 d.state IN ('pending', 'deferred')
                 AND d.next_attempt_at_ms <= ?
               )
               OR
               (
                 d.state = 'claimed'
                 AND d.claim_expires_at_ms <= ?
               )
             )
             AND o.aggregate_type = 'runtime-session'
             AND o.event_type IN (
               'runtime.session.completed',
               'runtime.session.failed',
               'runtime.session.cancelled',
               'runtime.session.interrupted'
             )
             AND o.sequence ${comparison} ?
           ORDER BY o.sequence ASC
           LIMIT ?`,
         )
         .all(
          MAX_RUNTIME_TERMINAL_PAYLOAD_BYTES,
          consumerId,
          nowMs,
          nowMs,
          afterSequence,
          pageLimit,
        ) as RuntimeTerminalCandidateRow[];
    if (afterSequence === 0) {
      return select(">", limit);
    }
    const forward = select(
      ">",
      Math.ceil(limit / 2),
    );
    const wrapped = select(
      "<=",
      Math.floor(limit / 2),
    );
    const candidates: RuntimeTerminalCandidateRow[] = [];
    const maximum = Math.max(
      forward.length,
      wrapped.length,
    );
    for (let index = 0; index < maximum; index += 1) {
      const nextForward = forward[index];
      if (nextForward) candidates.push(nextForward);
      const nextWrapped = wrapped[index];
      if (nextWrapped) candidates.push(nextWrapped);
    }
    return candidates;
  }

  private quarantineMalformedRuntimeTerminalDelivery(
    delivery: RuntimeTerminalDeliveryRow,
    nowMs: number,
    timestamp: string,
  ): void {
    const nextAttemptAtMs =
      nowMs + 5 * 60 * 1_000;
    const quarantineProof = sha256(
      canonicalJson({
        domain: "ari-runtime-terminal-quarantine-v1",
        consumerId: delivery.consumer_id,
        outboxSequence: delivery.outbox_sequence,
        eventId: delivery.event_id,
        aggregateId: delivery.aggregate_id,
        aggregateVersion: delivery.aggregate_version,
        deliveryVersion: delivery.version,
      }),
    );
    const updated = this.database
      .prepare(
        `UPDATE runtime_terminal_deliveries
         SET state = 'deferred',
             claim_owner_id = NULL,
             claim_nonce_hash = NULL,
             claim_expires_at_ms = NULL,
             transition_owner_id = 'agent-host-integrity',
             transition_nonce_hash = ?,
             transition_claim_version = ?,
             attempt_count = MAX(attempt_count, 1),
             next_attempt_at_ms = ?,
             failure_code = 'malformed_payload',
             acknowledged_at = NULL,
             updated_at = ?,
             version = version + 1
         WHERE consumer_id = ?
           AND outbox_sequence = ?
           AND version = ?
           AND (
             (
               state IN ('pending', 'deferred')
               AND next_attempt_at_ms <= ?
             )
             OR
             (
               state = 'claimed'
               AND claim_expires_at_ms <= ?
             )
           )`,
      )
      .run(
        quarantineProof,
        delivery.version,
        nextAttemptAtMs,
        timestamp,
        delivery.consumer_id,
        delivery.outbox_sequence,
        delivery.version,
        nowMs,
        nowMs,
      );
    if (updated.changes !== 1) {
      throw new AgentHostConflictError(
        "The malformed runtime terminal delivery changed during quarantine.",
      );
    }
  }

  private runtimeSessionRow(
    sessionId: string,
  ): RuntimeSessionRow | undefined {
    return this.database
      .prepare(
        `SELECT ${RUNTIME_SESSION_COLUMNS}
         FROM runtime_sessions WHERE session_id = ?`,
      )
      .get(sessionId) as RuntimeSessionRow | undefined;
  }

  private runtimeTerminalCommitRow(
    sessionId: string,
  ): RuntimeTerminalCommitRow | undefined {
    return this.database
      .prepare(
        `SELECT ${RUNTIME_TERMINAL_COMMIT_COLUMNS}
         FROM runtime_terminal_commits WHERE session_id = ?`,
      )
      .get(sessionId) as RuntimeTerminalCommitRow | undefined;
  }

  private assertMatchingRuntimeTerminalCommit(
    current: RuntimeSessionRow,
    input: RuntimeSessionTransitionInput,
    expectedHash: string,
  ): void {
    const row = this.runtimeTerminalCommitRow(input.sessionId);
    if (!row) {
      throw new AgentHostConflictError(
        "The sealed runtime terminal result is unavailable.",
      );
    }
    const commit = runtimeTerminalCommit(row);
    const transitionHash = payloadHash(
      runtimeTerminalCommitPayloadFromTransition(input),
    );
    if (
      commit.payloadHash !== expectedHash ||
      transitionHash !== expectedHash ||
      commit.state !== "pending" ||
      commit.sessionId !== current.session_id ||
      commit.generation !== current.generation ||
      commit.schedulerLeaseName !== input.schedulerLeaseName ||
      commit.ownerId !== current.owner_id ||
      commit.schedulerEpoch !== current.scheduler_epoch ||
      commit.expectedVersion !== current.version ||
      commit.expectedState !== current.state
    ) {
      throw new AgentHostConflictError(
        "The sealed runtime terminal result does not match the transition.",
      );
    }
  }

  private replayRuntimeCommand<T>(
    idempotencyKey: string,
    hash: string,
  ): T | undefined {
    const commandKey = durableCommandKey(idempotencyKey);
    const existing = this.database
      .prepare(
        "SELECT payload_hash, state, result_json FROM durable_commands WHERE idempotency_key = ?",
      )
      .get(commandKey) as CommandRow | undefined;
    if (!existing) return undefined;
    if (existing.payload_hash !== hash) {
      throw new AgentHostConflictError(
        "The idempotency key was already used with a different payload.",
      );
    }
    if (existing.state !== "completed" || !existing.result_json) {
      throw new AgentHostConflictError(
        "The idempotent runtime command is not complete.",
      );
    }
    return JSON.parse(existing.result_json) as T;
  }

  private insertRuntimeCommand(
    method: string,
    idempotencyKey: string,
    hash: string,
    timestamp: string,
  ): void {
    const commandKey = durableCommandKey(idempotencyKey);
    this.database
      .prepare(
        `INSERT INTO durable_commands(
           idempotency_key, method, payload_hash, state, created_at, updated_at
         ) VALUES (?, ?, ?, 'in_progress', ?, ?)`,
      )
      .run(commandKey, method, hash, timestamp, timestamp);
  }

  private completeRuntimeCommand(
    idempotencyKey: string,
    result: unknown,
    timestamp: string,
  ): void {
    const commandKey = durableCommandKey(idempotencyKey);
    this.database
      .prepare(
        `UPDATE durable_commands
         SET state = 'completed', result_json = ?, updated_at = ?
         WHERE idempotency_key = ? AND state = 'in_progress'`,
      )
      .run(canonicalJson(result), timestamp, commandKey);
  }

  private appendRuntimeSessionEvent(
    sessionId: string,
    aggregateVersion: number,
    eventType: string,
    payload: unknown,
    timestamp: string,
  ): { eventId: string; sequence: number } {
    if (!this.database.inTransaction) {
      throw new AgentHostIntegrityError(
        "Runtime session events require an active database transaction.",
      );
    }
    let eventPayload = payload;
    if (isRuntimeTerminalEventType(eventType)) {
      const parsed =
        runtimeTerminalEventPayloadSchema.safeParse(payload);
      if (
        !parsed.success ||
        parsed.data.sessionId !== sessionId ||
        eventType !==
          `runtime.session.${parsed.data.state}`
      ) {
        throw new AgentHostIntegrityError(
          "The runtime terminal event payload is invalid.",
        );
      }
      eventPayload = parsed.data;
    }
    const eventId = randomUUID();
    const result = this.database
      .prepare(
        `INSERT INTO outbox_events(
           event_id, aggregate_type, aggregate_id, aggregate_version,
           event_type, payload_json, created_at
         ) VALUES (?, 'runtime-session', ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        sessionId,
        aggregateVersion,
        eventType,
        canonicalJson(eventPayload),
        timestamp,
      );
    const sequence = Number(result.lastInsertRowid);
    if (isRuntimeTerminalEventType(eventType)) {
      const session = this.runtimeSessionRow(sessionId);
      if (!session) {
        throw new AgentHostIntegrityError(
          "The terminal runtime session is unavailable.",
        );
      }
      if (session.result_consumer === "ari-runtime-chat-v1") {
        this.database
          .prepare(
            `INSERT INTO runtime_terminal_deliveries(
               consumer_id, outbox_sequence, event_id,
               aggregate_id, aggregate_version, state,
               attempt_count, next_attempt_at_ms,
               created_at, updated_at, version
             ) VALUES (
               'ari-runtime-chat-v1', ?, ?, ?, ?,
               'pending', 0, 0, ?, ?, 1
             )`,
          )
          .run(
            sequence,
            eventId,
            sessionId,
            aggregateVersion,
            timestamp,
            timestamp,
          );
      }
    }
    return { eventId, sequence };
  }

  private finishJob(input: {
    jobId: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    nextState: "completed" | "cancelled";
    nowMs?: number;
  }): boolean {
    const nowMs = input.nowMs ?? Date.now();
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      return this.finishClaimedJob({
        jobId: input.jobId,
        ownerId: input.ownerId,
        epoch: input.epoch,
        nextState: input.nextState,
        nowMs,
      });
    }).immediate();
  }

  private finishClaimedJob(input: {
    jobId: string;
    ownerId: string;
    epoch: number;
    nextState: "completed" | "failed" | "cancelled";
    nowMs: number;
  }): boolean {
    return (
      this.database
        .prepare(
          `UPDATE queue_jobs
           SET state = ?, lease_owner_id = NULL, lease_epoch = NULL,
               lease_expires_at_ms = NULL, updated_at = ?
           WHERE job_id = ? AND state = 'running'
             AND lease_owner_id = ? AND lease_epoch = ? AND lease_expires_at_ms > ?`,
        )
        .run(
          input.nextState,
          new Date(input.nowMs).toISOString(),
          input.jobId,
          input.ownerId,
          input.epoch,
          input.nowMs,
        ).changes === 1
    );
  }
}

function leaseResult(row: LeaseRow, acquired: boolean): LeaseResult {
  return {
    acquired,
    leaseName: row.lease_name,
    ownerId: row.owner_id,
    epoch: row.epoch,
    expiresAt: new Date(row.expires_at_ms).toISOString(),
  };
}

function assertPositiveDuration(value: number): void {
  if (!Number.isFinite(value) || value < 1_000 || value > 24 * 60 * 60 * 1_000) {
    throw new AgentHostConflictError("Lease duration must be between 1 second and 24 hours.");
  }
}

function queueJob(row: QueueJobRow): QueueJobRecord {
  return {
    jobId: row.job_id,
    jobType: row.job_type,
    payload: JSON.parse(row.payload_json),
    state: row.state,
    recoveryPolicy: row.recovery_policy,
    availableAt: new Date(row.available_at_ms).toISOString(),
    ...(row.lease_owner_id ? { leaseOwnerId: row.lease_owner_id } : {}),
    ...(row.lease_epoch !== null ? { leaseEpoch: row.lease_epoch } : {}),
    ...(row.lease_expires_at_ms !== null
      ? { leaseExpiresAt: new Date(row.lease_expires_at_ms).toISOString() }
      : {}),
    attemptCount: row.attempt_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function runtimeSessionJobId(sessionId: string): string {
  return `runtime:${sessionId}`;
}

const RUNTIME_SESSION_COLUMNS = `
  session_id, runtime_kind, result_consumer,
  runtime_profile_id, runtime_profile_revision,
  model_profile_id, model_profile_revision,
  project_id, thread_id, run_id, task_id, attempt_id, agent_session_id,
  workspace_binding_id, permission_policy_id, permission_policy_hash,
  effective_sandbox,
  requested_model, resolved_model, requested_reasoning, resolved_reasoning,
  prompt_hash, prompt_byte_count,
  owner_id, scheduler_epoch, generation, state, version, process_id, exit_code,
  failure_code, failure_detail, last_output_sequence,
  output_checkpoint_sequence, output_checkpoint_hash, final_response_json,
  reported_usage_json, created_at, updated_at, started_at,
  cancel_requested_at, cancelled_at, interrupted_at, completed_at
`;

const RUNTIME_TERMINAL_COMMIT_COLUMNS = `
  session_id, generation, scheduler_lease_name,
  owner_id, scheduler_epoch, expected_session_version,
  expected_state, next_state, exit_code,
  failure_code, failure_detail, last_output_sequence,
  output_checkpoint_sequence, output_checkpoint_hash,
  terminal_frame_sequence, terminal_frame_hash,
  final_response_json,
  reported_usage_json, payload_hash, commit_state,
  committed_session_version, outbox_sequence,
  created_at, updated_at, committed_at
`;

const RUNTIME_TERMINAL_DELIVERY_COLUMNS = `
  consumer_id, outbox_sequence, event_id,
  aggregate_id, aggregate_version, state,
  claim_owner_id, claim_nonce_hash, claim_expires_at_ms,
  transition_owner_id, transition_nonce_hash,
  transition_claim_version, attempt_count,
  next_attempt_at_ms, failure_code, acknowledged_at,
  created_at, updated_at, version
`;

const RUNTIME_REASONING_EFFORTS = new Set<RuntimeReasoningEffort>([
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

const RUNTIME_TRANSITIONS: Readonly<
  Record<RuntimeSessionState, ReadonlySet<RuntimeSessionState>>
> = {
  queued: new Set(["starting", "cancelling"]),
  starting: new Set(["running", "cancelling", "failed", "interrupted"]),
  running: new Set(["cancelling", "completed", "failed", "interrupted"]),
  cancelling: new Set(["cancelled", "failed", "interrupted"]),
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
  interrupted: new Set(),
};

function runtimeSession(row: RuntimeSessionRow): RuntimeSessionRecord {
  return {
    sessionId: row.session_id,
    runtimeKind: row.runtime_kind,
    resultConsumer: row.result_consumer,
    runtimeProfileId: row.runtime_profile_id,
    runtimeProfileRevision: row.runtime_profile_revision,
    modelProfileId: row.model_profile_id,
    modelProfileRevision: row.model_profile_revision,
    projectId: row.project_id,
    threadId: row.thread_id,
    ...(row.run_id ? { runId: row.run_id } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.attempt_id ? { attemptId: row.attempt_id } : {}),
    ...(row.agent_session_id ? { agentSessionId: row.agent_session_id } : {}),
    workspaceBindingId: row.workspace_binding_id,
    permissionPolicyId: row.permission_policy_id,
    permissionPolicyHash: row.permission_policy_hash,
    effectiveSandbox: row.effective_sandbox,
    requestedModel: row.requested_model,
    resolvedModel: row.resolved_model,
    requestedReasoning: row.requested_reasoning,
    resolvedReasoning: row.resolved_reasoning,
    promptHash: row.prompt_hash,
    promptByteCount: row.prompt_byte_count,
    ownerId: row.owner_id,
    schedulerEpoch: row.scheduler_epoch,
    generation: row.generation,
    state: row.state,
    version: row.version,
    ...(row.process_id !== null ? { processId: row.process_id } : {}),
    ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    ...(row.failure_detail
      ? { sanitizedFailureDetail: row.failure_detail }
      : {}),
    lastOutputSequence: row.last_output_sequence,
    outputCheckpoint: {
      sequence: row.output_checkpoint_sequence,
      ...(row.output_checkpoint_hash
        ? { hash: row.output_checkpoint_hash }
        : {}),
    },
    ...(row.final_response_json
      ? {
          sanitizedFinalResponse: JSON.parse(
            row.final_response_json,
          ) as RuntimeFinalResponse,
        }
      : {}),
    ...(row.reported_usage_json
      ? {
          sanitizedReportedUsage: JSON.parse(
            row.reported_usage_json,
          ) as RuntimeReportedUsage,
        }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(row.cancel_requested_at
      ? { cancelRequestedAt: row.cancel_requested_at }
      : {}),
    ...(row.cancelled_at ? { cancelledAt: row.cancelled_at } : {}),
    ...(row.interrupted_at ? { interruptedAt: row.interrupted_at } : {}),
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
}

function runtimeTerminalCommit(
  row: RuntimeTerminalCommitRow,
): RuntimeTerminalCommitRecord {
  let finalResponse: RuntimeFinalResponse | undefined;
  let reportedUsage: RuntimeReportedUsage;
  try {
    finalResponse = row.final_response_json
      ? (JSON.parse(row.final_response_json) as RuntimeFinalResponse)
      : undefined;
    reportedUsage = JSON.parse(
      row.reported_usage_json,
    ) as RuntimeReportedUsage;
  } catch {
    throw new AgentHostIntegrityError(
      "A sealed runtime terminal result is not valid JSON.",
    );
  }
  const candidate: RuntimeTerminalCommitRecord = {
    sessionId: row.session_id,
    generation: row.generation,
    schedulerLeaseName: row.scheduler_lease_name,
    ownerId: row.owner_id,
    schedulerEpoch: row.scheduler_epoch,
    expectedVersion: row.expected_session_version,
    expectedState: row.expected_state,
    nextState: row.next_state,
    exitCode: row.exit_code,
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    ...(row.failure_detail
      ? { sanitizedFailureDetail: row.failure_detail }
      : {}),
    lastOutputSequence: row.last_output_sequence,
    outputCheckpoint: {
      sequence: row.output_checkpoint_sequence,
      ...(row.output_checkpoint_hash
        ? { hash: row.output_checkpoint_hash }
        : {}),
    },
    ...(row.terminal_frame_sequence !== null
      ? { terminalFrameSequence: row.terminal_frame_sequence }
      : {}),
    ...(row.terminal_frame_hash
      ? { terminalFrameHash: row.terminal_frame_hash }
      : {}),
    ...(finalResponse
      ? { sanitizedFinalResponse: finalResponse }
      : {}),
    sanitizedReportedUsage: reportedUsage,
    payloadHash: row.payload_hash,
    state: row.commit_state,
    ...(row.committed_session_version !== null
      ? {
          committedSessionVersion:
            row.committed_session_version,
        }
      : {}),
    ...(row.outbox_sequence !== null
      ? { outboxSequence: row.outbox_sequence }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.committed_at
      ? { committedAt: row.committed_at }
      : {}),
  };
  try {
    assertRuntimeTerminalCommitInput(candidate);
  } catch {
    throw new AgentHostIntegrityError(
      "A sealed runtime terminal result is invalid.",
    );
  }
  if (
    !/^[a-f0-9]{64}$/u.test(candidate.payloadHash) ||
    payloadHash(runtimeTerminalCommitPayload(candidate)) !==
      candidate.payloadHash
  ) {
    throw new AgentHostIntegrityError(
      "A sealed runtime terminal result failed its integrity check.",
    );
  }
  return candidate;
}

function runtimeTerminalCommitPayload(
  input: Omit<RuntimeTerminalCommitInput, "nowMs">,
): Record<string, unknown> {
  return {
    sessionId: input.sessionId,
    generation: input.generation,
    schedulerLeaseName: input.schedulerLeaseName,
    ownerId: input.ownerId,
    schedulerEpoch: input.schedulerEpoch,
    expectedVersion: input.expectedVersion,
    expectedState: input.expectedState,
    nextState: input.nextState,
    exitCode: input.exitCode,
    ...(input.failureCode
      ? { failureCode: input.failureCode }
      : {}),
    ...(input.sanitizedFailureDetail
      ? {
          sanitizedFailureDetail:
            input.sanitizedFailureDetail,
        }
      : {}),
    lastOutputSequence: input.lastOutputSequence,
    outputCheckpoint: {
      sequence: input.outputCheckpoint.sequence,
      ...(input.outputCheckpoint.hash
        ? { hash: input.outputCheckpoint.hash }
        : {}),
    },
    ...(input.terminalFrameSequence !== undefined
      ? {
          terminalFrameSequence:
            input.terminalFrameSequence,
        }
      : {}),
    ...(input.terminalFrameHash !== undefined
      ? { terminalFrameHash: input.terminalFrameHash }
      : {}),
    ...(input.sanitizedFinalResponse
      ? {
          sanitizedFinalResponse:
            input.sanitizedFinalResponse,
        }
      : {}),
    sanitizedReportedUsage: input.sanitizedReportedUsage,
  };
}

function runtimeTerminalCommitPayloadFromTransition(
  input: RuntimeSessionTransitionInput,
): Record<string, unknown> {
  if (
    !isSealableRuntimeState(input.expectedState) ||
    !isSealedTerminalState(input.nextState) ||
    input.expectedVersion === undefined ||
    input.exitCode === undefined ||
    input.lastOutputSequence === undefined ||
    !input.outputCheckpoint ||
    !input.sanitizedReportedUsage
  ) {
    throw new AgentHostConflictError(
      "The runtime terminal transition is not complete.",
    );
  }
  return runtimeTerminalCommitPayload({
    sessionId: input.sessionId,
    generation: input.generation,
    schedulerLeaseName: input.schedulerLeaseName,
    ownerId: input.ownerId,
    schedulerEpoch: input.schedulerEpoch,
    expectedVersion: input.expectedVersion,
    expectedState: input.expectedState,
    nextState: input.nextState,
    exitCode: input.exitCode,
    ...(input.failureCode
      ? { failureCode: input.failureCode }
      : {}),
    ...(input.sanitizedFailureDetail
      ? {
          sanitizedFailureDetail:
            input.sanitizedFailureDetail,
        }
      : {}),
    lastOutputSequence: input.lastOutputSequence,
    outputCheckpoint: input.outputCheckpoint,
    ...(input.terminalFrameSequence !== undefined
      ? {
          terminalFrameSequence:
            input.terminalFrameSequence,
        }
      : {}),
    ...(input.terminalFrameHash !== undefined
      ? { terminalFrameHash: input.terminalFrameHash }
      : {}),
    ...(input.sanitizedFinalResponse
      ? {
          sanitizedFinalResponse:
            input.sanitizedFinalResponse,
        }
      : {}),
    sanitizedReportedUsage: input.sanitizedReportedUsage,
  });
}

function terminalTransitionInput(
  input: RuntimeTerminalCommitInput,
): RuntimeSessionTransitionInput {
  return {
    sessionId: input.sessionId,
    expectedState: input.expectedState,
    nextState: input.nextState,
    schedulerLeaseName: input.schedulerLeaseName,
    ownerId: input.ownerId,
    schedulerEpoch: input.schedulerEpoch,
    generation: input.generation,
    expectedVersion: input.expectedVersion,
    idempotencyKey: "sealed-terminal-validation",
    exitCode: input.exitCode,
    ...(input.failureCode
      ? { failureCode: input.failureCode }
      : {}),
    ...(input.sanitizedFailureDetail
      ? {
          sanitizedFailureDetail:
            input.sanitizedFailureDetail,
        }
      : {}),
    lastOutputSequence: input.lastOutputSequence,
    outputCheckpoint: input.outputCheckpoint,
    ...(input.terminalFrameSequence !== undefined
      ? {
          terminalFrameSequence:
            input.terminalFrameSequence,
        }
      : {}),
    ...(input.terminalFrameHash !== undefined
      ? { terminalFrameHash: input.terminalFrameHash }
      : {}),
    ...(input.sanitizedFinalResponse
      ? {
          sanitizedFinalResponse:
            input.sanitizedFinalResponse,
        }
      : {}),
    sanitizedReportedUsage: input.sanitizedReportedUsage,
    terminalJobState: input.nextState,
    terminalCommitHash: "0".repeat(64),
  };
}

function runtimeCancellationIntentPayload(
  input: RuntimeCancellationIntentInput,
): Record<string, unknown> {
  return {
    sessionId: input.sessionId,
    generation: input.generation,
    ...(input.expectedAgentSessionId
      ? {
          expectedAgentSessionId:
            input.expectedAgentSessionId,
        }
      : {}),
    expectedPermissionPolicyHash:
      input.expectedPermissionPolicyHash,
    expectedWorkspaceBindingId:
      input.expectedWorkspaceBindingId,
  };
}

function assertRuntimeSessionStartInput(
  input: RuntimeSessionStartInput,
): void {
  assertRuntimeIdentifier(input.sessionId, "Runtime session ID");
  if (input.runtimeKind !== "codex-cli") {
    throw new AgentHostConflictError(
      "Only the Codex CLI runtime is supported by this schema.",
    );
  }
  if (
    input.resultConsumer !== "ari-runtime-chat-v1" &&
    input.resultConsumer !== "none"
  ) {
    throw new AgentHostConflictError(
      "The runtime result consumer is invalid.",
    );
  }
  if (
    input.resultConsumer === "ari-runtime-chat-v1" &&
    (!input.attemptId || !input.agentSessionId)
  ) {
    throw new AgentHostConflictError(
      "Runtime Chat delivery requires attempt and Agent session provenance.",
    );
  }
  assertRuntimeIdentifier(input.runtimeProfileId, "Runtime profile ID");
  assertPositiveInteger(
    input.runtimeProfileRevision,
    "Runtime profile revision",
  );
  assertRuntimeIdentifier(input.modelProfileId, "Model profile ID");
  assertPositiveInteger(input.modelProfileRevision, "Model profile revision");
  assertRuntimeIdentifier(input.projectId, "Project ID");
  assertRuntimeIdentifier(input.threadId, "Thread ID");
  if (input.runId) assertRuntimeIdentifier(input.runId, "Run ID");
  if (input.taskId) assertRuntimeIdentifier(input.taskId, "Task ID");
  if (input.attemptId) {
    assertRuntimeIdentifier(input.attemptId, "Attempt ID");
  }
  if (input.agentSessionId) {
    assertRuntimeIdentifier(input.agentSessionId, "Agent session ID");
  }
  assertRuntimeIdentifier(
    input.workspaceBindingId,
    "Workspace binding ID",
  );
  assertRuntimeIdentifier(
    input.permissionPolicyId,
    "Permission policy ID",
  );
  assertRuntimeHash(
    input.permissionPolicyHash,
    "Permission policy hash",
  );
  normalizedRuntimeToolGrant(input.toolGrant);
  if (
    input.resultConsumer === "ari-runtime-chat-v1" &&
    input.toolGrant?.length
  ) {
    throw new AgentHostConflictError(
      "The current Runtime Chat policy does not grant tools.",
    );
  }
  if (input.effectiveSandbox !== "read-only") {
    throw new AgentHostConflictError(
      "The effective runtime sandbox must be read-only.",
    );
  }
  assertRuntimeModel(input.requestedModel);
  assertRuntimeModel(input.resolvedModel);
  if (
    !RUNTIME_REASONING_EFFORTS.has(input.requestedReasoning) ||
    !RUNTIME_REASONING_EFFORTS.has(input.resolvedReasoning)
  ) {
    throw new AgentHostConflictError(
      "The runtime reasoning provenance is invalid.",
    );
  }
  assertRuntimeHash(input.promptHash, "Prompt hash");
  if (
    !Number.isInteger(input.promptByteCount) ||
    input.promptByteCount < 0 ||
    input.promptByteCount > 50 * 1024 * 1024
  ) {
    throw new AgentHostConflictError(
      "The prompt byte count is invalid.",
    );
  }
  assertRuntimeIdentifier(input.schedulerLeaseName, "Scheduler lease name");
  assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
  assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
  assertPositiveInteger(input.generation ?? 1, "Runtime generation");
  assertRuntimeIdempotencyKey(input.idempotencyKey);
}

function normalizedRuntimeToolGrant(
  value: RuntimeSessionStartInput["toolGrant"],
): "web-search"[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 1 ||
    value.some((item) => item !== "web-search") ||
    new Set(value).size !== value.length
  ) {
    throw new AgentHostConflictError(
      "The runtime tool grant is invalid.",
    );
  }
  return [...value];
}

function assertRuntimeSessionTransitionInput(
  input: RuntimeSessionTransitionInput,
): void {
  assertRuntimeIdentifier(input.sessionId, "Runtime session ID");
  assertRuntimeIdentifier(input.schedulerLeaseName, "Scheduler lease name");
  assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
  assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
  assertPositiveInteger(input.generation, "Runtime generation");
  if (input.expectedVersion !== undefined) {
    assertPositiveInteger(
      input.expectedVersion,
      "Runtime session version",
    );
  }
  assertRuntimeIdempotencyKey(input.idempotencyKey);
  if (input.processId !== undefined) {
    assertPositiveInteger(input.processId, "Runtime process ID");
  }
  if (
    input.exitCode !== undefined &&
    (!Number.isInteger(input.exitCode) ||
      input.exitCode < -2_147_483_648 ||
      input.exitCode > 2_147_483_647)
  ) {
    throw new AgentHostConflictError("The runtime exit code is invalid.");
  }
  if (input.failureCode !== undefined) {
    if (
      !/^[a-z0-9][a-z0-9._-]{0,159}$/i.test(input.failureCode)
    ) {
      throw new AgentHostConflictError(
        "The runtime failure code is invalid.",
      );
    }
  }
  if (input.sanitizedFailureDetail !== undefined) {
    assertSanitizedText(
      input.sanitizedFailureDetail,
      "The sanitized runtime failure detail",
      2_000,
    );
  }
  if (input.lastOutputSequence !== undefined) {
    assertNonnegativeInteger(
      input.lastOutputSequence,
      "Last runtime output sequence",
    );
  }
  if (input.outputCheckpoint) {
    assertNonnegativeInteger(
      input.outputCheckpoint.sequence,
      "Runtime output checkpoint sequence",
    );
    if (input.outputCheckpoint.hash) {
      assertRuntimeHash(
        input.outputCheckpoint.hash,
        "Runtime output checkpoint hash",
      );
    }
  }
  if (input.terminalFrameSequence !== undefined) {
    assertPositiveInteger(
      input.terminalFrameSequence,
      "Runtime terminal frame sequence",
    );
  }
  if (input.terminalFrameHash !== undefined) {
    assertRuntimeHash(
      input.terminalFrameHash,
      "Runtime terminal frame hash",
    );
  }
  if (
    (input.terminalFrameSequence === undefined) !==
    (input.terminalFrameHash === undefined)
  ) {
    throw new AgentHostConflictError(
      "The runtime terminal frame proof is incomplete.",
    );
  }
  if (
    input.terminalFrameSequence !== undefined &&
    input.terminalCommitHash === undefined
  ) {
    throw new AgentHostConflictError(
      "Runtime terminal frame proof requires a sealed terminal result.",
    );
  }
  if (input.sanitizedFinalResponse) {
    assertExactObjectKeys(
      input.sanitizedFinalResponse,
      new Set(["text", "finishReason"]),
      "The sanitized final response",
    );
    assertSanitizedText(
      input.sanitizedFinalResponse.text,
      "The sanitized final response",
      256 * 1024,
    );
    if (!input.sanitizedFinalResponse.text.trim()) {
      throw new AgentHostConflictError(
        "The sanitized final response cannot be blank.",
      );
    }
    if (
      !["stop", "length", "error", "cancelled"].includes(
        input.sanitizedFinalResponse.finishReason,
      )
    ) {
      throw new AgentHostConflictError(
        "The runtime final response reason is invalid.",
      );
    }
  }
  if (input.sanitizedReportedUsage) {
    assertRuntimeReportedUsage(input.sanitizedReportedUsage);
  }
  if (
    input.terminalJobState !== undefined &&
    !["completed", "failed", "cancelled"].includes(
      input.terminalJobState,
    )
  ) {
    throw new AgentHostConflictError(
      "The runtime terminal job state is invalid.",
    );
  }
  if (input.terminalCommitHash !== undefined) {
    assertRuntimeHash(
      input.terminalCommitHash,
      "Runtime terminal commit hash",
    );
    if (
      !isSealableRuntimeState(input.expectedState) ||
      !isSealedTerminalState(input.nextState) ||
      input.expectedVersion === undefined ||
      input.terminalJobState !== input.nextState
    ) {
      throw new AgentHostConflictError(
        "A sealed runtime terminal result can only authorize a terminal transition.",
      );
    }
  } else if (isSealedTerminalState(input.nextState)) {
    throw new AgentHostConflictError(
      "A terminal runtime transition requires a sealed result.",
    );
  }
}

function assertRuntimeCancellationIntentInput(
  input: RuntimeCancellationIntentInput,
): void {
  assertRuntimeSessionTransitionInput({
    sessionId: input.sessionId,
    expectedState: "running",
    nextState: "cancelling",
    schedulerLeaseName: input.schedulerLeaseName,
    ownerId: input.ownerId,
    schedulerEpoch: input.schedulerEpoch,
    generation: input.generation,
    expectedVersion: input.expectedVersion,
    idempotencyKey: input.idempotencyKey,
    lastOutputSequence: input.lastOutputSequence,
    outputCheckpoint: input.outputCheckpoint,
  });
  if (input.expectedAgentSessionId) {
    assertRuntimeIdentifier(
      input.expectedAgentSessionId,
      "Expected Agent session ID",
    );
  }
  assertRuntimeHash(
    input.expectedPermissionPolicyHash,
    "Expected permission policy hash",
  );
  assertRuntimeIdentifier(
    input.expectedWorkspaceBindingId,
    "Expected workspace binding ID",
  );
}

function assertRuntimeTerminalCommitInput(
  input: RuntimeTerminalCommitInput,
): void {
  const transition = terminalTransitionInput(input);
  assertRuntimeSessionTransitionInput(transition);
  if (!isSealableRuntimeState(input.expectedState)) {
    throw new AgentHostConflictError(
      "The runtime terminal result has an invalid expected state.",
    );
  }
  if (!isSealedTerminalState(input.nextState)) {
    throw new AgentHostConflictError(
      "The runtime terminal result has an invalid next state.",
    );
  }
  if (input.nextState !== transition.terminalJobState) {
    throw new AgentHostConflictError(
      "The runtime terminal result has an invalid job state.",
    );
  }
  if (
    input.lastOutputSequence !== input.outputCheckpoint.sequence
  ) {
    throw new AgentHostConflictError(
      "The runtime terminal checkpoint must cover all durable output.",
    );
  }
  if (
    input.terminalFrameSequence !== undefined &&
    (
      input.terminalFrameSequence !==
        input.outputCheckpoint.sequence ||
      input.terminalFrameHash !== input.outputCheckpoint.hash
    )
  ) {
    throw new AgentHostConflictError(
      "The runtime terminal frame does not match its checkpoint.",
    );
  }
  if (
    input.terminalFrameSequence === undefined &&
    !(
      input.expectedState === "starting" &&
      input.nextState === "failed" &&
      input.exitCode === -1 &&
      input.failureCode === "runtime_output_failed" &&
      input.lastOutputSequence === 0 &&
      input.outputCheckpoint.sequence === 0 &&
      input.outputCheckpoint.hash === undefined &&
      input.sanitizedFinalResponse === undefined &&
      input.sanitizedReportedUsage.source === "unavailable" &&
      input.sanitizedReportedUsage.inputTokens === undefined &&
      input.sanitizedReportedUsage.outputTokens === undefined &&
      input.sanitizedReportedUsage.totalTokens === undefined &&
      input.sanitizedReportedUsage.cachedInputTokens === undefined &&
      input.sanitizedReportedUsage.reasoningTokens === undefined
    )
  ) {
    throw new AgentHostConflictError(
      "A terminal result without a frame must be an exact empty pre-spawn failure.",
    );
  }
  if (
    input.nextState === "completed" &&
    !input.sanitizedFinalResponse
  ) {
    throw new AgentHostConflictError(
      "A completed runtime terminal result requires a final response.",
    );
  }
  if (
    input.nextState !== "completed" &&
    input.sanitizedFinalResponse
  ) {
    throw new AgentHostConflictError(
      "Only a completed runtime terminal result can include a final response.",
    );
  }
  if (
    input.nextState === "cancelled" &&
    input.expectedState !== "cancelling"
  ) {
    throw new AgentHostConflictError(
      "A cancelled runtime terminal result must follow cancellation intent.",
    );
  }
}

function assertRuntimeTransition(
  current: RuntimeSessionRow,
  input: RuntimeSessionTransitionInput,
): void {
  if (!RUNTIME_TRANSITIONS[current.state].has(input.nextState)) {
    throw new AgentHostConflictError(
      `Runtime session cannot transition from '${current.state}' to '${input.nextState}'.`,
    );
  }
  if (input.nextState === "running") {
    if (input.processId === undefined) {
      throw new AgentHostConflictError(
        "A running runtime session requires a process ID.",
      );
    }
    if (
      current.process_id !== null &&
      current.process_id !== input.processId
    ) {
      throw new AgentHostConflictError(
        "The runtime process identity cannot change.",
      );
    }
  } else if (input.processId !== undefined) {
    throw new AgentHostConflictError(
      "A process ID can only be recorded when entering the running state.",
    );
  }
  const terminal = isTerminalRuntimeState(input.nextState);
  if (!terminal && (input.exitCode !== undefined || input.failureCode)) {
    throw new AgentHostConflictError(
      "Exit metadata is allowed only for a terminal runtime state.",
    );
  }
  if (!terminal && input.sanitizedFailureDetail) {
    throw new AgentHostConflictError(
      "Failure detail is allowed only for a terminal runtime state.",
    );
  }
  if (input.nextState === "completed" && input.exitCode !== 0) {
    throw new AgentHostConflictError(
      "A completed runtime session requires exit code 0.",
    );
  }
  if (
    (input.nextState === "failed" || input.nextState === "interrupted") &&
    !input.failureCode
  ) {
    throw new AgentHostConflictError(
      "Failed and interrupted runtime sessions require a failure code.",
    );
  }
  if (
    input.nextState !== "failed" &&
    input.nextState !== "interrupted" &&
    input.failureCode
  ) {
    throw new AgentHostConflictError(
      "Only failed or interrupted runtime sessions can store a failure code.",
    );
  }
  if (
    input.nextState !== "failed" &&
    input.nextState !== "interrupted" &&
    input.sanitizedFailureDetail
  ) {
    throw new AgentHostConflictError(
      "Only failed or interrupted runtime sessions can store failure detail.",
    );
  }
  if (
    input.lastOutputSequence !== undefined &&
    input.lastOutputSequence < current.last_output_sequence
  ) {
    throw new AgentHostConflictError(
      "The runtime output sequence cannot move backwards.",
    );
  }
  const lastOutputSequence =
    input.lastOutputSequence ?? current.last_output_sequence;
  if (input.outputCheckpoint) {
    if (
      input.outputCheckpoint.sequence <
      current.output_checkpoint_sequence
    ) {
      throw new AgentHostConflictError(
        "The runtime output checkpoint cannot move backwards.",
      );
    }
    if (input.outputCheckpoint.sequence > lastOutputSequence) {
      throw new AgentHostConflictError(
        "The runtime output checkpoint cannot exceed the last output sequence.",
      );
    }
    if (
      input.outputCheckpoint.sequence > 0 &&
      !input.outputCheckpoint.hash
    ) {
      throw new AgentHostConflictError(
        "A non-empty runtime output checkpoint requires a hash.",
      );
    }
  }
  if (
    input.sanitizedFinalResponse &&
    input.nextState !== "completed"
  ) {
    throw new AgentHostConflictError(
      "Only a completed runtime session can store a final response.",
    );
  }
  if (input.sanitizedReportedUsage && !terminal) {
    throw new AgentHostConflictError(
      "Reported usage is allowed only for a terminal runtime state.",
    );
  }
  if (input.terminalJobState && !terminal) {
    throw new AgentHostConflictError(
      "A runtime job can only finish with a terminal session transition.",
    );
  }
}

function isTerminalRuntimeState(state: RuntimeSessionState): boolean {
  return (
    state === "completed" ||
    state === "failed" ||
    state === "cancelled" ||
    state === "interrupted"
  );
}

function isSealableRuntimeState(
  state: RuntimeSessionState,
): state is RuntimeTerminalCommitInput["expectedState"] {
  return (
    state === "starting" ||
    state === "running" ||
    state === "cancelling"
  );
}

function isSealedTerminalState(
  state: RuntimeSessionState,
): state is RuntimeTerminalCommitInput["nextState"] {
  return (
    state === "completed" ||
    state === "failed" ||
    state === "cancelled"
  );
}

function isRuntimeTerminalEventType(
  eventType: string,
): eventType is RuntimeTerminalCandidateRow["event_type"] {
  return (
    eventType === "runtime.session.completed" ||
    eventType === "runtime.session.failed" ||
    eventType === "runtime.session.cancelled" ||
    eventType === "runtime.session.interrupted"
  );
}

function assertRuntimeTerminalConsumerId(
  value: string,
): asserts value is RuntimeTerminalConsumerId {
  if (value !== "ari-runtime-chat-v1") {
    throw new AgentHostConflictError(
      "The runtime terminal consumer ID is invalid.",
    );
  }
}

function assertRuntimeTerminalFailureCode(
  value: string,
): asserts value is RuntimeTerminalFailureCode {
  if (
    ![
      "binding_missing",
      "malformed_payload",
      "provenance_mismatch",
      "store_io_transient",
      "version_mismatch",
    ].includes(value)
  ) {
    throw new AgentHostConflictError(
      "The runtime terminal failure code is invalid.",
    );
  }
}

function assertRuntimeTerminalClaimTupleInput(
  input: RuntimeTerminalClaimTupleInput,
): void {
  assertRuntimeTerminalConsumerId(input.consumerId);
  assertPositiveInteger(
    input.outboxSequence,
    "Runtime terminal outbox sequence",
  );
  assertRuntimeTerminalIdentifier(
    input.eventId,
    "Runtime terminal event ID",
  );
  assertRuntimeTerminalIdentifier(
    input.aggregateId,
    "Runtime terminal aggregate ID",
  );
  assertPositiveInteger(
    input.aggregateVersion,
    "Runtime terminal aggregate version",
  );
  assertRuntimeIdentifier(
    input.claimOwnerId,
    "Runtime terminal claim owner ID",
  );
  assertRuntimeIdentifier(
    input.claimNonce,
    "Runtime terminal claim nonce",
  );
  assertPositiveInteger(
    input.deliveryVersion,
    "Runtime terminal delivery version",
  );
}

function assertRuntimeTerminalTuple(
  delivery: RuntimeTerminalDeliveryRow,
  event: RuntimeTerminalCandidateRow,
): void {
  if (
    delivery.outbox_sequence !== event.sequence ||
    delivery.event_id !== event.event_id ||
    delivery.aggregate_id !== event.aggregate_id ||
    delivery.aggregate_version !== event.aggregate_version
  ) {
    throw new AgentHostIntegrityError(
      "The runtime terminal delivery tuple does not match its outbox event.",
    );
  }
}

function assertPersistedRuntimeTerminalClaimStructure(
  delivery: RuntimeTerminalDeliveryRow,
  event: RuntimeTerminalCandidateRow,
): void {
  if (
    !isPositiveSafeInteger(event.sequence) ||
    !isRuntimeTerminalIdentifier(event.event_id) ||
    !isRuntimeTerminalIdentifier(event.aggregate_id) ||
    !isPositiveSafeInteger(event.aggregate_version) ||
    !isRuntimeTerminalEventType(event.event_type) ||
    !isPersistedTimestamp(event.created_at) ||
    !isPositiveSafeInteger(delivery.outbox_sequence) ||
    !isPositiveSafeInteger(delivery.aggregate_version) ||
    !isPositiveSafeInteger(delivery.version) ||
    !isNonnegativeSafeInteger(delivery.attempt_count) ||
    !isDateRangeInteger(delivery.next_attempt_at_ms) ||
    (
      delivery.claim_expires_at_ms !== null &&
      !isDateRangeInteger(delivery.claim_expires_at_ms)
    )
  ) {
    throw new AgentHostIntegrityError(
      "A Runtime terminal claim candidate is invalid.",
    );
  }
}

function assertExactRuntimeTerminalClaimTuple(
  delivery: RuntimeTerminalDeliveryRow,
  input: RuntimeTerminalClaimTupleInput,
): void {
  if (
    delivery.consumer_id !== input.consumerId ||
    delivery.outbox_sequence !== input.outboxSequence ||
    delivery.event_id !== input.eventId ||
    delivery.aggregate_id !== input.aggregateId ||
    delivery.aggregate_version !== input.aggregateVersion
  ) {
    throw new AgentHostConflictError(
      "The runtime terminal delivery tuple changed.",
    );
  }
}

function assertCurrentRuntimeTerminalClaim(
  delivery: RuntimeTerminalDeliveryRow,
  input: RuntimeTerminalClaimTupleInput,
  nowMs: number,
): void {
  if (
    delivery.state !== "claimed" ||
    delivery.version !== input.deliveryVersion ||
    delivery.claim_owner_id !== input.claimOwnerId ||
    delivery.claim_nonce_hash !==
      runtimeTerminalClaimNonceHash(input.claimNonce) ||
    delivery.claim_expires_at_ms === null ||
    delivery.claim_expires_at_ms <= nowMs
  ) {
    throw new AgentHostConflictError(
      "The runtime terminal claim is stale.",
    );
  }
}

function assertRuntimeTerminalTransitionReplay(
  delivery: RuntimeTerminalDeliveryRow,
  input: RuntimeTerminalClaimTupleInput,
  nonceHash: string,
): void {
  if (
    delivery.transition_owner_id !== input.claimOwnerId ||
    delivery.transition_nonce_hash !== nonceHash ||
    delivery.transition_claim_version !==
      input.deliveryVersion
  ) {
    throw new AgentHostConflictError(
      "The runtime terminal transition replay is stale.",
    );
  }
}

function runtimeTerminalClaimNonceHash(
  claimNonce: string,
): string {
  return sha256(
    `ari-runtime-terminal-claim-v1\0${claimNonce}`,
  );
}

function runtimeTerminalRetryDelayMs(
  attemptCount: number,
): number {
  const exponent = Math.min(
    6,
    Math.max(0, attemptCount - 1),
  );
  return Math.min(
    5 * 60 * 1_000,
    5_000 * 2 ** exponent,
  );
}

function assertRuntimeTerminalIdentifier(
  value: string,
  label: string,
): void {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(
      value,
    )
  ) {
    throw new AgentHostConflictError(`${label} is invalid.`);
  }
}

function isRuntimeTerminalIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value)
  );
}

function isRuntimeIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value)
  );
}

function isPositiveSafeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

function isNonnegativeSafeInteger(
  value: unknown,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isDateRangeInteger(value: unknown): value is number {
  return (
    isNonnegativeSafeInteger(value) &&
    value <= MAX_JAVASCRIPT_DATE_MS
  );
}

function isSha256Hex(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-f0-9]{64}$/.test(value)
  );
}

function isPersistedTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) &&
    Number.isFinite(Date.parse(value))
  );
}

function assertRuntimeIdentifier(value: string, label: string): void {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 300 ||
    /[\0\r\n]/.test(value)
  ) {
    throw new AgentHostConflictError(`${label} is invalid.`);
  }
}

function assertRuntimeModel(value: string): void {
  if (
    !value ||
    value.length > 300 ||
    !/^[a-zA-Z0-9._:/-]+$/.test(value)
  ) {
    throw new AgentHostConflictError("The runtime model ID is invalid.");
  }
}

function assertRuntimeHash(value: string, label: string): void {
  if (!/^[a-f0-9]{64}$/i.test(value)) {
    throw new AgentHostConflictError(`${label} is invalid.`);
  }
}

function assertSanitizedText(
  value: string,
  label: string,
  maximumBytes: number,
): void {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value, "utf8") > maximumBytes ||
    value.includes("\0")
  ) {
    throw new AgentHostConflictError(`${label} is invalid.`);
  }
}

function assertNonnegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AgentHostConflictError(`${label} must be a nonnegative integer.`);
  }
}

function assertRuntimeReportedUsage(usage: RuntimeReportedUsage): void {
  assertExactObjectKeys(
    usage,
    new Set([
      "source",
      "inputTokens",
      "outputTokens",
      "totalTokens",
      "cachedInputTokens",
      "reasoningTokens",
    ]),
    "The runtime usage report",
  );
  if (Buffer.byteLength(canonicalJson(usage), "utf8") > 4 * 1024) {
    throw new AgentHostConflictError(
      "The runtime usage report is too large.",
    );
  }
  if (usage.source !== "cli_reported" && usage.source !== "unavailable") {
    throw new AgentHostConflictError(
      "The runtime usage source is invalid.",
    );
  }
  const values = [
    usage.inputTokens,
    usage.outputTokens,
    usage.totalTokens,
    usage.cachedInputTokens,
    usage.reasoningTokens,
  ].filter((value): value is number => value !== undefined);
  if (
    values.some(
      (value) =>
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > 1_000_000_000_000_000,
    )
  ) {
    throw new AgentHostConflictError(
      "Runtime usage token counts must be nonnegative integers.",
    );
  }
  if (
    usage.source === "unavailable" &&
    values.length > 0
  ) {
    throw new AgentHostConflictError(
      "Unavailable runtime usage cannot contain token counts.",
    );
  }
  if (
    usage.totalTokens !== undefined &&
    usage.inputTokens !== undefined &&
    usage.outputTokens !== undefined &&
    usage.totalTokens < usage.inputTokens + usage.outputTokens
  ) {
    throw new AgentHostConflictError(
      "Runtime total tokens cannot be less than input plus output tokens.",
    );
  }
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AgentHostConflictError(`${label} must be a positive integer.`);
  }
}

function assertExactObjectKeys(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
  label: string,
): void {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowedKeys.has(key))
  ) {
    throw new AgentHostConflictError(`${label} has an invalid shape.`);
  }
}

function assertRuntimeIdempotencyKey(value: string): void {
  if (
    typeof value !== "string" ||
    !/^(?!((?:sk|api[-_]?key|token|bearer|password|secret)[._:-]))[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/i.test(
      value,
    )
  ) {
    throw new AgentHostConflictError(
      "The runtime idempotency key is invalid.",
    );
  }
}

function assistantScheduleWithoutKeys(
  schedule: object,
  keys: readonly string[],
) {
  const copy = { ...(schedule as Record<string, unknown>) };
  for (const key of keys) delete copy[key];
  return copy;
}

function durableCommandKey(idempotencyKey: string): string {
  assertRuntimeIdempotencyKey(idempotencyKey);
  return sha256(`ari-idempotency-v1\0${idempotencyKey}`);
}

interface ExistingDatabaseInspection {
  sourceSchemaVersion: number;
  canonicalPath: string;
  state: DatabaseFileState;
  identity: {
    byteCount: number;
    sha256: string;
  };
}

export interface AgentHostDatabaseImageInspection {
  schemaVersion: number;
  identity: {
    byteCount: number;
    sha256: string;
  };
}

export function inspectAgentHostDatabaseImage(
  databasePath: string,
): AgentHostDatabaseImageInspection {
  const inspection = inspectExistingDatabaseBeforeWrite(
    path.resolve(databasePath),
  );
  return Object.freeze({
    schemaVersion: inspection.sourceSchemaVersion,
    identity: Object.freeze({ ...inspection.identity }),
  });
}

function parseAssistantRequestStoreDatabaseId(payloadJson: string): string {
  let value: unknown;
  try {
    value = JSON.parse(payloadJson);
  } catch {
    throw new AgentHostIntegrityError(
      "The assistant request store database identity is invalid.",
    );
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    JSON.stringify(Object.keys(value).sort()) !==
      JSON.stringify(["databaseId", "schemaVersion"]) ||
    (value as { schemaVersion?: unknown }).schemaVersion !== 1 ||
    typeof (value as { databaseId?: unknown }).databaseId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
      .test((value as { databaseId: string }).databaseId)
  ) {
    throw new AgentHostIntegrityError(
      "The assistant request store database identity is invalid.",
    );
  }
  return (value as { databaseId: string }).databaseId;
}

function canonicalDatabasePath(databasePath: string): string {
  try {
    return realpathSync(databasePath);
  } catch {
    // Some restricted Windows runtimes deny parent traversal to realpath even
    // when the already-open target itself is readable. The exact dev/ino and
    // timestamps below remain the authoritative replacement guard.
    return path.resolve(databasePath);
  }
}

function inspectExistingDatabaseBeforeWrite(
  databasePath: string,
): ExistingDatabaseInspection {
  const canonicalPath = canonicalDatabasePath(databasePath);
  const before = statSync(databasePath, { bigint: true });
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    before.size < 1n ||
    before.size > BigInt(512 * 1024 * 1024)
  ) {
    throw new AgentHostIntegrityError(
      "The existing Agent Host database cannot be inspected safely.",
    );
  }
  let image: Buffer;
  try {
    image = readFileSync(databasePath);
  } catch {
    throw new AgentHostIntegrityError(
      "The existing Agent Host database cannot be inspected safely.",
    );
  }
  const originalHash = createHash("sha256").update(image).digest("hex");
  const byteCount = image.byteLength;
  const after = statSync(databasePath, { bigint: true });
  if (
    byteCount !== Number(before.size) ||
    !sameDatabaseFileState(before, after) ||
    canonicalDatabasePath(databasePath) !== canonicalPath
  ) {
    image.fill(0);
    throw new AgentHostIntegrityError(
      "The existing Agent Host database changed before it could be opened.",
    );
  }

  if (image.byteLength >= 20 && image[18] === 2 && image[19] === 2) {
    image[18] = 1;
    image[19] = 1;
  }
  let inspection: Database.Database | undefined;
  try {
    inspection = new Database(image, {
      readonly: true,
      fileMustExist: true,
      timeout: 0,
    });
    if (
      !inspection.readonly ||
      String(inspection.pragma("quick_check", { simple: true })) !== "ok" ||
      String(inspection.pragma("integrity_check", { simple: true })) !== "ok" ||
      (inspection.pragma("foreign_key_check") as unknown[]).length !== 0
    ) {
      throw new AgentHostIntegrityError(
        "The existing Agent Host database failed its read-only integrity check.",
      );
    }
    const migrationTable = inspection
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sqlite_master
         WHERE type = 'table' AND name = 'schema_migrations'`,
      )
      .get() as { count: number };
    if (migrationTable.count === 0) {
      const applicationObjects = inspection
        .prepare(
          `SELECT COUNT(*) AS count
           FROM sqlite_master
           WHERE name NOT LIKE 'sqlite_%'`,
        )
        .get() as { count: number };
      if (applicationObjects.count !== 0) {
        throw new AgentHostIntegrityError(
          "The existing Agent Host database has no migration manifest.",
        );
      }
      return {
        sourceSchemaVersion: 0,
        canonicalPath,
        state: databaseFileState(after),
        identity: { byteCount, sha256: originalHash },
      };
    }

    const rows = inspection
      .prepare(
        "SELECT version, checksum FROM schema_migrations ORDER BY version",
      )
      .all() as Array<{ version: unknown; checksum: unknown }>;
    if (rows.length === 0) {
      return {
        sourceSchemaVersion: 0,
        canonicalPath,
        state: databaseFileState(after),
        identity: { byteCount, sha256: originalHash },
      };
    }
    const lastVersion = rows.at(-1)?.version;
    if (
      typeof lastVersion !== "number" ||
      !Number.isSafeInteger(lastVersion) ||
      lastVersion < 1 ||
      lastVersion > AGENT_HOST_SCHEMA_VERSION
    ) {
      throw new AgentHostIntegrityError(
        "The Agent Host database was created by a newer schema version.",
      );
    }
    if (rows.length !== lastVersion) {
      throw new AgentHostIntegrityError(
        "The applied Agent Host migration manifest is incomplete.",
      );
    }
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const expected = AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST[index];
      if (
        !row ||
        !expected ||
        row.version !== expected.id ||
        row.checksum !== expected.checksum
      ) {
        throw new AgentHostIntegrityError(
          "An applied Agent Host migration checksum changed.",
        );
      }
    }
    const expectedSchema =
      AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST[lastVersion - 1];
    if (
      !expectedSchema ||
      sqliteApplicationSchemaFingerprint(inspection) !==
        expectedSchema.schemaChecksum
    ) {
      throw new AgentHostIntegrityError(
        "The Agent Host database schema manifest changed.",
      );
    }
    return {
      sourceSchemaVersion: lastVersion,
      canonicalPath,
      state: databaseFileState(after),
      identity: { byteCount, sha256: originalHash },
    };
  } catch (error) {
    if (error instanceof AgentHostError) throw error;
    throw new AgentHostIntegrityError(
      "The existing Agent Host database cannot be inspected safely.",
    );
  } finally {
    if (inspection?.open) inspection.close();
    image.fill(0);
  }
}

function validateMigrationPermitRecord(
  record: AgentHostMigrationPermitRecord,
  resolvedPath: string,
  inspection: ExistingDatabaseInspection,
): void {
  if (
    record.resolvedPath !== resolvedPath ||
    record.canonicalPath !== inspection.canonicalPath ||
    record.sourceSchemaVersion !== inspection.sourceSchemaVersion ||
    record.byteCount !== inspection.identity.byteCount ||
    record.sha256 !== inspection.identity.sha256 ||
    !sameDatabaseFileState(record.state, inspection.state) ||
    !sameDatabaseSidecarState(
      record.sidecars,
      inspectOfflineDatabaseSidecars(resolvedPath),
    ) ||
    !sameDatabaseFileState(
      record.ariStoreState,
      inspectSingleLinkFileState(record.ariStorePath),
    )
  ) {
    throw migrationPreflightRequired();
  }
  try {
    assertMigrationPathTopology(resolvedPath);
    assertMigrationPathTopology(record.ariStorePath);
    assertOfflineMaintenanceLockOwned(
      record.maintenanceLock,
      resolvedPath,
    );
    assertOfflineMaintenanceLockOwned(
      record.ariStoreMaintenanceLock,
      record.ariStorePath,
    );
  } catch {
    throw migrationPreflightRequired();
  }
}

function claimMigrationPermit(
  permit: AgentHostMigrationPermit | undefined,
  resolvedPath: string,
): AgentHostMigrationPermitRecord | undefined {
  if (permit === undefined) return undefined;
  if (!permit || typeof permit !== "object") {
    throw migrationPreflightRequired();
  }
  const record = migrationPermits.get(permit);
  migrationPermits.delete(permit);
  if (!record || record.resolvedPath !== resolvedPath) {
    throw migrationPreflightRequired();
  }
  try {
    assertMigrationPathTopology(resolvedPath);
    assertMigrationPathTopology(record.ariStorePath);
    assertOfflineMaintenanceLockOwned(
      record.maintenanceLock,
      resolvedPath,
    );
    assertOfflineMaintenanceLockOwned(
      record.ariStoreMaintenanceLock,
      record.ariStorePath,
    );
    if (
      !sameDatabaseFileState(
        record.ariStoreState,
        inspectSingleLinkFileState(record.ariStorePath),
      )
    ) {
      throw migrationPreflightRequired();
    }
    return record;
  } catch {
    throw migrationPreflightRequired();
  }
}

function migrationPreflightRequired(): AgentHostError {
  return new AgentHostError(
    "migration_preflight_required",
    "A coordinated migration preflight is required before upgrading the Host database.",
    409,
  );
}

function isUncOrDeviceNamespacePath(filePath: string): boolean {
  const windowsPath = filePath.replaceAll("/", "\\");
  return (
    windowsPath.startsWith("\\\\") ||
    windowsPath.startsWith("\\?\\") ||
    windowsPath.startsWith("\\.\\")
  );
}

function sameLexicalPath(left: string, right: string): boolean {
  const normalize = (value: string) =>
    path.normalize(value).replace(/[\\/]+$/u, "");
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function isPathMetadataAccessDenied(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    ["EACCES", "EPERM"].includes(
      String((error as NodeJS.ErrnoException).code),
    )
  );
}

function sameMigrationIdentity(
  left: { byteCount: number; sha256: string },
  right: { byteCount: number; sha256: string },
): boolean {
  return left.byteCount === right.byteCount && left.sha256 === right.sha256;
}

interface DatabaseFileState {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  mode: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

type OptionalDatabaseSidecarState =
  | { exists: false }
  | { exists: true; state: DatabaseFileState };

interface DatabaseSidecarState {
  wal: OptionalDatabaseSidecarState;
  shm: OptionalDatabaseSidecarState;
  journal: OptionalDatabaseSidecarState;
}

function databaseFileState(state: DatabaseFileState): DatabaseFileState {
  return {
    dev: state.dev,
    ino: state.ino,
    nlink: state.nlink,
    mode: state.mode,
    size: state.size,
    mtimeNs: state.mtimeNs,
    ctimeNs: state.ctimeNs,
  };
}

function inspectSingleLinkFileState(filePath: string): DatabaseFileState {
  let state;
  try {
    state = statSync(filePath, { bigint: true });
  } catch {
    throw migrationPreflightRequired();
  }
  if (!state.isFile() || state.nlink !== 1n || state.size < 1n) {
    throw migrationPreflightRequired();
  }
  return databaseFileState(state);
}

function sameDatabaseFileState(
  left: DatabaseFileState,
  right: DatabaseFileState,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.nlink === right.nlink &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function inspectOfflineDatabaseSidecars(
  databasePath: string,
): DatabaseSidecarState {
  return {
    wal: inspectOfflineDatabaseSidecar(`${databasePath}-wal`),
    shm: inspectOfflineDatabaseSidecar(`${databasePath}-shm`),
    journal: inspectOfflineDatabaseSidecar(`${databasePath}-journal`),
  };
}

function inspectOfflineDatabaseSidecar(
  sidecarPath: string,
): OptionalDatabaseSidecarState {
  let before;
  try {
    before = statSync(sidecarPath, { bigint: true });
  } catch (error) {
    if (isMissingFileError(error)) return { exists: false };
    throw migrationPreflightRequired();
  }
  if (!before.isFile() || before.nlink !== 1n || before.size !== 0n) {
    throw migrationPreflightRequired();
  }
  let after;
  try {
    after = statSync(sidecarPath, { bigint: true });
  } catch {
    throw migrationPreflightRequired();
  }
  if (!sameDatabaseFileState(before, after)) {
    throw migrationPreflightRequired();
  }
  return { exists: true, state: databaseFileState(after) };
}

function sameDatabaseSidecarState(
  left: DatabaseSidecarState,
  right: DatabaseSidecarState,
): boolean {
  return (
    sameOptionalDatabaseSidecarState(left.wal, right.wal) &&
    sameOptionalDatabaseSidecarState(left.shm, right.shm) &&
    sameOptionalDatabaseSidecarState(left.journal, right.journal)
  );
}

function sameOptionalDatabaseSidecarState(
  left: OptionalDatabaseSidecarState,
  right: OptionalDatabaseSidecarState,
): boolean {
  if (left.exists !== right.exists) return false;
  if (!left.exists || !right.exists) return true;
  return sameDatabaseFileState(left.state, right.state);
}

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function fileIdentity(filePath: string): {
  byteCount: number;
  sha256: string;
} {
  const descriptor = openSync(filePath, "r");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let byteCount = 0;
  try {
    for (;;) {
      const bytesRead = readSync(
        descriptor,
        buffer,
        0,
        buffer.byteLength,
        null,
      );
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      byteCount += bytesRead;
    }
  } finally {
    buffer.fill(0);
    closeSync(descriptor);
  }
  if (statSync(filePath).size !== byteCount) {
    throw new AgentHostIntegrityError(
      "The pre-migration backup changed while its identity was calculated.",
    );
  }
  return {
    byteCount,
    sha256: hash.digest("hex"),
  };
}

function verifiedBackupIdentity(
  identityPath: string,
  backupPath: string,
  sourcePath: string,
  sourceVersion: number,
  targetVersion: number,
): boolean {
  let candidate: unknown;
  try {
    candidate = JSON.parse(
      readFileSync(identityPath, "utf8"),
    );
  } catch {
    return false;
  }
  if (
    !candidate ||
    typeof candidate !== "object" ||
    Array.isArray(candidate) ||
    Object.keys(candidate).length !== 7
  ) {
    return false;
  }
  const identity = candidate as Record<string, unknown>;
  if (
    identity.schemaVersion !== 1 ||
    identity.sourceVersion !== sourceVersion ||
    identity.targetVersion !== targetVersion ||
    typeof identity.sourceByteCount !== "number" ||
    !Number.isSafeInteger(identity.sourceByteCount) ||
    identity.sourceByteCount < 1 ||
    typeof identity.sourceSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(identity.sourceSha256) ||
    typeof identity.backupByteCount !== "number" ||
    !Number.isSafeInteger(identity.backupByteCount) ||
    identity.backupByteCount < 1 ||
    typeof identity.backupSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(identity.backupSha256)
  ) {
    return false;
  }
  const source = fileIdentity(sourcePath);
  const backup = fileIdentity(backupPath);
  return (
    source.byteCount === identity.sourceByteCount &&
    source.sha256 === identity.sourceSha256 &&
    backup.byteCount === identity.backupByteCount &&
    backup.sha256 === identity.backupSha256
  );
}

function prepareJsonMigration(sourceText: string) {
  let value: unknown;
  try {
    value = JSON.parse(sourceText);
  } catch (error) {
    throw new AgentHostIntegrityError("The JSON migration source is invalid.", {
      cause: error,
    });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AgentHostIntegrityError("The JSON migration source must be an object.");
  }
  const root = value as Record<string, unknown>;
  if (root.version !== 4) {
    throw new AgentHostIntegrityError("Only validated Ari JSON schema version 4 can be imported.");
  }
  const requiredCollections = [
    "projects",
    "threads",
    "messages",
    "runs",
    "runTasks",
    "runEvents",
    "usageEntries",
    "providerStatuses",
    "providerConnections",
    "forgeConnections",
    "modelProfiles",
    "runtimeProfiles",
    "agentDefinitions",
    "agentSessions",
    "workspaceBindings",
    "registryEvents",
  ] as const;
  for (const collection of requiredCollections) {
    if (!Array.isArray(root[collection])) {
      throw new AgentHostIntegrityError(
        `Ari JSON v4 collection '${collection}' is missing or invalid.`,
      );
    }
  }
  if (!root.settings || typeof root.settings !== "object" || Array.isArray(root.settings)) {
    throw new AgentHostIntegrityError("Ari JSON v4 settings are missing or invalid.");
  }
  const snapshot = canonicalJson(root);
  const collectionCounts: Record<string, number> = {};
  const records: Array<{
    collection: string;
    ordinal: number;
    key: string;
    hash: string;
    payload: string;
  }> = [];
  for (const [collection, candidate] of Object.entries(root)) {
    const values = Array.isArray(candidate)
      ? candidate
      : collection === "settings"
        ? [candidate]
        : [];
    if (values.length === 0) continue;
    collectionCounts[collection] = values.length;
    values.forEach((record, ordinal) => {
      const payload = canonicalJson(record);
      const recordKey =
        record && typeof record === "object" && !Array.isArray(record) &&
        typeof (record as Record<string, unknown>).id === "string"
          ? String((record as Record<string, unknown>).id)
          : `${collection}:${ordinal}`;
      records.push({
        collection,
        ordinal,
        key: recordKey,
        hash: sha256(payload),
        payload,
      });
    });
  }
  const hash = sha256(snapshot);
  return {
    snapshot,
    records,
    summary: {
      sourceVersion: 4,
      sourceHash: hash,
      importedHash: hash,
      sourceSizeBytes: Buffer.byteLength(sourceText, "utf8"),
      recordCount: records.length,
      collectionCounts,
    },
  };
}
