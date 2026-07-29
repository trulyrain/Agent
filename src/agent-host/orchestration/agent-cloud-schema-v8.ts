import { sha256 } from "../canonical";

/**
 * Detached AC-04C/AC-05 candidate. It is promoted only after Forge replay,
 * DAG restart, routing, budget and stale-completion acceptance all pass.
 */
export const AGENT_CLOUD_SCHEMA_V8_SQL = `
CREATE TABLE forge_write_actions (
  record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version = 1),
  action_id TEXT PRIMARY KEY CHECK(length(action_id) BETWEEN 1 AND 200),
  project_id TEXT NOT NULL CHECK(length(project_id) BETWEEN 1 AND 200),
  run_id TEXT NOT NULL REFERENCES orchestration_runs_v8(run_id),
  connection_id TEXT NOT NULL CHECK(length(connection_id) BETWEEN 1 AND 200),
  connection_revision INTEGER NOT NULL CHECK(connection_revision > 0),
  forge_kind TEXT NOT NULL CHECK(forge_kind IN ('gitlab', 'github')),
  repository_external_id TEXT NOT NULL CHECK(length(repository_external_id) BETWEEN 1 AND 500),
  action_kind TEXT NOT NULL CHECK(action_kind IN (
    'push', 'draft-change-request', 'comment', 'pipeline-trigger',
    'pipeline-retry', 'merge', 'deploy', 'delete'
  )),
  risk_level TEXT NOT NULL CHECK(risk_level IN ('R2', 'R3')),
  payload_hash TEXT NOT NULL CHECK(length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
  approval_id TEXT NOT NULL CHECK(length(approval_id) BETWEEN 1 AND 200),
  approval_payload_hash TEXT NOT NULL CHECK(length(approval_payload_hash) = 64 AND approval_payload_hash NOT GLOB '*[^0-9a-f]*'),
  idempotency_key_hash TEXT NOT NULL UNIQUE CHECK(length(idempotency_key_hash) = 64 AND idempotency_key_hash NOT GLOB '*[^0-9a-f]*'),
  correlation_key TEXT NOT NULL UNIQUE CHECK(length(correlation_key) = 64 AND correlation_key NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK(state IN (
    'reserved', 'executing', 'reconcile-required', 'applied', 'failed'
  )),
  action_version INTEGER NOT NULL DEFAULT 1 CHECK(action_version > 0),
  external_receipt_hash TEXT CHECK(external_receipt_hash IS NULL OR (
    length(external_receipt_hash) = 64 AND external_receipt_hash NOT GLOB '*[^0-9a-f]*'
  )),
  external_object_id TEXT CHECK(external_object_id IS NULL OR length(external_object_id) BETWEEN 1 AND 500),
  failure_code TEXT CHECK(failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  terminal_at TEXT CHECK(terminal_at IS NULL OR length(terminal_at) BETWEEN 20 AND 40)
);

CREATE TRIGGER forge_write_action_binding_immutable
BEFORE UPDATE OF action_id, project_id, run_id, connection_id,
  connection_revision, forge_kind,
  repository_external_id, action_kind, risk_level, payload_hash, approval_id,
  approval_payload_hash, idempotency_key_hash, correlation_key, created_at
ON forge_write_actions
BEGIN
  SELECT RAISE(ABORT, 'forge write action binding is immutable');
END;

CREATE TRIGGER forge_write_action_state_monotonic
BEFORE UPDATE OF state ON forge_write_actions
WHEN NOT (
  OLD.state = NEW.state OR
  (OLD.state = 'reserved' AND NEW.state IN ('executing', 'failed')) OR
  (OLD.state = 'executing' AND NEW.state IN ('applied', 'reconcile-required', 'failed')) OR
  (OLD.state = 'reconcile-required' AND NEW.state IN ('applied', 'failed'))
)
BEGIN
  SELECT RAISE(ABORT, 'forge write action state regression');
END;

CREATE TRIGGER forge_write_action_delete_forbidden
BEFORE DELETE ON forge_write_actions
BEGIN
  SELECT RAISE(ABORT, 'forge write actions are append-only');
END;

CREATE TABLE forge_webhook_deliveries (
  record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version = 1),
  delivery_id_hash TEXT PRIMARY KEY CHECK(length(delivery_id_hash) = 64 AND delivery_id_hash NOT GLOB '*[^0-9a-f]*'),
  connection_id TEXT NOT NULL CHECK(length(connection_id) BETWEEN 1 AND 200),
  connection_revision INTEGER NOT NULL CHECK(connection_revision > 0),
  event_kind TEXT NOT NULL CHECK(length(event_kind) BETWEEN 1 AND 200),
  payload_hash TEXT NOT NULL CHECK(length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
  signature_version INTEGER NOT NULL CHECK(signature_version = 1),
  occurred_at_ms INTEGER NOT NULL CHECK(occurred_at_ms > 0),
  received_at_ms INTEGER NOT NULL CHECK(received_at_ms > 0),
  state TEXT NOT NULL CHECK(state IN ('received', 'applied', 'rejected')),
  delivery_version INTEGER NOT NULL DEFAULT 1 CHECK(delivery_version > 0),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  applied_at TEXT CHECK(applied_at IS NULL OR length(applied_at) BETWEEN 20 AND 40)
);

CREATE TRIGGER forge_webhook_binding_immutable
BEFORE UPDATE OF delivery_id_hash, connection_id, connection_revision,
  event_kind, payload_hash, signature_version, occurred_at_ms,
  received_at_ms, created_at
ON forge_webhook_deliveries
BEGIN
  SELECT RAISE(ABORT, 'forge webhook binding is immutable');
END;

CREATE TRIGGER forge_webhook_state_monotonic
BEFORE UPDATE OF state ON forge_webhook_deliveries
WHEN NOT (
  OLD.state = NEW.state OR
  (OLD.state = 'received' AND NEW.state IN ('applied', 'rejected'))
)
BEGIN
  SELECT RAISE(ABORT, 'forge webhook state regression');
END;

CREATE TABLE orchestration_runs_v8 (
  record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version = 1),
  run_id TEXT PRIMARY KEY CHECK(length(run_id) BETWEEN 1 AND 200),
  project_id TEXT NOT NULL CHECK(length(project_id) BETWEEN 1 AND 200),
  thread_id TEXT NOT NULL CHECK(length(thread_id) BETWEEN 1 AND 200),
  parent_run_id TEXT REFERENCES orchestration_runs_v8(run_id),
  revision_number INTEGER NOT NULL DEFAULT 1 CHECK(revision_number > 0),
  request_hash TEXT NOT NULL CHECK(length(request_hash) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  policy_snapshot_hash TEXT NOT NULL CHECK(length(policy_snapshot_hash) = 64 AND policy_snapshot_hash NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK(state IN (
    'planning', 'awaiting-approval', 'queued', 'running', 'waiting',
    'verifying', 'synthesizing', 'paused', 'completed', 'failed', 'cancelled', 'interrupted'
  )),
  current_plan_revision INTEGER NOT NULL DEFAULT 0 CHECK(current_plan_revision >= 0),
  run_version INTEGER NOT NULL DEFAULT 1 CHECK(run_version > 0),
  budget_limit_microusd INTEGER CHECK(budget_limit_microusd IS NULL OR budget_limit_microusd >= 0),
  budget_reserved_microusd INTEGER NOT NULL DEFAULT 0 CHECK(budget_reserved_microusd >= 0),
  budget_settled_microusd INTEGER NOT NULL DEFAULT 0 CHECK(budget_settled_microusd >= 0),
  final_evidence_hash TEXT CHECK(final_evidence_hash IS NULL OR (
    length(final_evidence_hash) = 64 AND final_evidence_hash NOT GLOB '*[^0-9a-f]*'
  )),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  terminal_at TEXT CHECK(terminal_at IS NULL OR length(terminal_at) BETWEEN 20 AND 40),
  CHECK(budget_limit_microusd IS NULL OR
    budget_reserved_microusd + budget_settled_microusd <= budget_limit_microusd),
  UNIQUE(parent_run_id, revision_number)
);

CREATE TRIGGER orchestration_run_binding_immutable_v8
BEFORE UPDATE OF run_id, project_id, thread_id, parent_run_id,
  revision_number, request_hash, policy_snapshot_hash, created_at
ON orchestration_runs_v8
BEGIN
  SELECT RAISE(ABORT, 'orchestration run binding is immutable');
END;

CREATE TABLE orchestration_plans_v8 (
  run_id TEXT NOT NULL REFERENCES orchestration_runs_v8(run_id),
  revision INTEGER NOT NULL CHECK(revision > 0),
  plan_hash TEXT NOT NULL CHECK(length(plan_hash) = 64 AND plan_hash NOT GLOB '*[^0-9a-f]*'),
  proposed_by_agent_id TEXT NOT NULL CHECK(length(proposed_by_agent_id) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK(state IN ('proposed', 'validated', 'approved', 'rejected', 'superseded')),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  PRIMARY KEY(run_id, revision)
);

CREATE TRIGGER orchestration_plan_binding_immutable
BEFORE UPDATE OF run_id, revision, plan_hash, proposed_by_agent_id, created_at
ON orchestration_plans_v8
BEGIN
  SELECT RAISE(ABORT, 'orchestration plan binding is immutable');
END;

CREATE TABLE orchestration_tasks_v8 (
  run_id TEXT NOT NULL,
  plan_revision INTEGER NOT NULL,
  task_id TEXT NOT NULL CHECK(length(task_id) BETWEEN 1 AND 200),
  title_hash TEXT NOT NULL CHECK(length(title_hash) = 64 AND title_hash NOT GLOB '*[^0-9a-f]*'),
  role TEXT NOT NULL CHECK(length(role) BETWEEN 1 AND 100),
  required_capabilities_json TEXT NOT NULL CHECK(length(required_capabilities_json) BETWEEN 2 AND 4096),
  privacy_class TEXT NOT NULL CHECK(privacy_class IN ('public', 'internal', 'confidential', 'restricted')),
  completion_authority TEXT NOT NULL CHECK(completion_authority IN ('specialist', 'verifier', 'main-agent')),
  state TEXT NOT NULL CHECK(state IN (
    'blocked', 'ready', 'dispatching', 'running', 'waiting', 'verifying',
    'completed', 'failed', 'skipped', 'cancelled', 'interrupted'
  )),
  max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 10),
  current_attempt_number INTEGER NOT NULL DEFAULT 0 CHECK(current_attempt_number BETWEEN 0 AND 10),
  task_version INTEGER NOT NULL DEFAULT 1 CHECK(task_version > 0),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  terminal_at TEXT CHECK(terminal_at IS NULL OR length(terminal_at) BETWEEN 20 AND 40),
  PRIMARY KEY(run_id, plan_revision, task_id),
  FOREIGN KEY(run_id, plan_revision) REFERENCES orchestration_plans_v8(run_id, revision)
);

CREATE TABLE orchestration_task_dependencies_v8 (
  run_id TEXT NOT NULL,
  plan_revision INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  PRIMARY KEY(run_id, plan_revision, task_id, depends_on_task_id),
  FOREIGN KEY(run_id, plan_revision, task_id)
    REFERENCES orchestration_tasks_v8(run_id, plan_revision, task_id),
  FOREIGN KEY(run_id, plan_revision, depends_on_task_id)
    REFERENCES orchestration_tasks_v8(run_id, plan_revision, task_id),
  CHECK(task_id <> depends_on_task_id)
);

CREATE TABLE orchestration_attempts_v8 (
  attempt_id TEXT PRIMARY KEY CHECK(length(attempt_id) BETWEEN 1 AND 200),
  run_id TEXT NOT NULL,
  plan_revision INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL CHECK(attempt_number BETWEEN 1 AND 10),
  dispatch_id TEXT NOT NULL UNIQUE CHECK(length(dispatch_id) BETWEEN 1 AND 200),
  agent_definition_id TEXT NOT NULL CHECK(length(agent_definition_id) BETWEEN 1 AND 200),
  agent_definition_revision INTEGER NOT NULL CHECK(agent_definition_revision > 0),
  provider_connection_id TEXT NOT NULL CHECK(length(provider_connection_id) BETWEEN 1 AND 200),
  provider_connection_revision INTEGER NOT NULL CHECK(provider_connection_revision > 0),
  model_profile_id TEXT NOT NULL CHECK(length(model_profile_id) BETWEEN 1 AND 200),
  model_profile_revision INTEGER NOT NULL CHECK(model_profile_revision > 0),
  runtime_profile_id TEXT CHECK(runtime_profile_id IS NULL OR length(runtime_profile_id) BETWEEN 1 AND 200),
  runtime_profile_revision INTEGER CHECK(runtime_profile_revision IS NULL OR runtime_profile_revision > 0),
  reasoning_effort TEXT NOT NULL CHECK(reasoning_effort IN (
    'auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'
  )),
  state TEXT NOT NULL CHECK(state IN (
    'reserved', 'dispatched', 'running', 'waiting', 'completed', 'failed',
    'cancelled', 'interrupted', 'stale'
  )),
  owner_host_id TEXT NOT NULL CHECK(length(owner_host_id) BETWEEN 1 AND 200),
  scheduler_epoch INTEGER NOT NULL CHECK(scheduler_epoch > 0),
  lease_expires_at_ms INTEGER NOT NULL CHECK(lease_expires_at_ms > 0),
  attempt_version INTEGER NOT NULL DEFAULT 1 CHECK(attempt_version > 0),
  result_evidence_hash TEXT CHECK(result_evidence_hash IS NULL OR (
    length(result_evidence_hash) = 64 AND result_evidence_hash NOT GLOB '*[^0-9a-f]*'
  )),
  failure_code TEXT CHECK(failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  terminal_at TEXT CHECK(terminal_at IS NULL OR length(terminal_at) BETWEEN 20 AND 40),
  UNIQUE(run_id, plan_revision, task_id, attempt_number),
  FOREIGN KEY(run_id, plan_revision, task_id)
    REFERENCES orchestration_tasks_v8(run_id, plan_revision, task_id)
);

CREATE INDEX orchestration_attempts_due_v8
ON orchestration_attempts_v8(state, lease_expires_at_ms, run_id, task_id);

CREATE TRIGGER orchestration_attempt_binding_immutable_v8
BEFORE UPDATE OF attempt_id, run_id, plan_revision, task_id, attempt_number,
  dispatch_id, agent_definition_id, agent_definition_revision,
  provider_connection_id, provider_connection_revision, model_profile_id,
  model_profile_revision, runtime_profile_id, runtime_profile_revision,
  reasoning_effort, owner_host_id, scheduler_epoch, created_at
ON orchestration_attempts_v8
BEGIN
  SELECT RAISE(ABORT, 'orchestration attempt binding is immutable');
END;

CREATE TRIGGER orchestration_attempt_state_monotonic_v8
BEFORE UPDATE OF state ON orchestration_attempts_v8
WHEN NOT (
  OLD.state = NEW.state OR
  (OLD.state = 'reserved' AND NEW.state IN ('dispatched', 'cancelled', 'interrupted')) OR
  (OLD.state = 'dispatched' AND NEW.state IN ('running', 'failed', 'cancelled', 'interrupted')) OR
  (OLD.state = 'running' AND NEW.state IN ('waiting', 'completed', 'failed', 'cancelled', 'interrupted')) OR
  (OLD.state = 'waiting' AND NEW.state IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')) OR
  (OLD.state = 'interrupted' AND NEW.state = 'stale')
)
BEGIN
  SELECT RAISE(ABORT, 'orchestration attempt state regression');
END;

CREATE TRIGGER orchestration_attempt_delete_forbidden_v8
BEFORE DELETE ON orchestration_attempts_v8
BEGIN
  SELECT RAISE(ABORT, 'orchestration attempts are append-only');
END;

CREATE TABLE orchestration_route_decisions_v8 (
  route_decision_id TEXT PRIMARY KEY CHECK(length(route_decision_id) BETWEEN 1 AND 200),
  attempt_id TEXT NOT NULL UNIQUE REFERENCES orchestration_attempts_v8(attempt_id),
  hard_constraints_hash TEXT NOT NULL CHECK(length(hard_constraints_hash) = 64 AND hard_constraints_hash NOT GLOB '*[^0-9a-f]*'),
  candidate_set_hash TEXT NOT NULL CHECK(length(candidate_set_hash) = 64 AND candidate_set_hash NOT GLOB '*[^0-9a-f]*'),
  selected_profile_hash TEXT NOT NULL CHECK(length(selected_profile_hash) = 64 AND selected_profile_hash NOT GLOB '*[^0-9a-f]*'),
  selection_mode TEXT NOT NULL CHECK(selection_mode IN ('manual', 'auto')),
  reason_code TEXT NOT NULL CHECK(length(reason_code) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40)
);

CREATE TRIGGER orchestration_route_update_forbidden_v8
BEFORE UPDATE ON orchestration_route_decisions_v8
BEGIN
  SELECT RAISE(ABORT, 'route decisions are immutable');
END;

CREATE TABLE orchestration_decision_gates_v8 (
  gate_id TEXT PRIMARY KEY CHECK(length(gate_id) BETWEEN 1 AND 200),
  run_id TEXT NOT NULL REFERENCES orchestration_runs_v8(run_id),
  plan_revision INTEGER NOT NULL CHECK(plan_revision > 0),
  task_id TEXT,
  gate_kind TEXT NOT NULL CHECK(gate_kind IN ('clarification', 'approval', 'budget', 'replan')),
  request_hash TEXT NOT NULL CHECK(length(request_hash) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK(state IN ('open', 'resolved', 'rejected', 'expired')),
  gate_version INTEGER NOT NULL DEFAULT 1 CHECK(gate_version > 0),
  resolution_hash TEXT CHECK(resolution_hash IS NULL OR (
    length(resolution_hash) = 64 AND resolution_hash NOT GLOB '*[^0-9a-f]*'
  )),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  resolved_at TEXT CHECK(resolved_at IS NULL OR length(resolved_at) BETWEEN 20 AND 40)
);

CREATE UNIQUE INDEX orchestration_one_open_gate_v8
ON orchestration_decision_gates_v8(run_id, plan_revision, ifnull(task_id, ''), gate_kind)
WHERE state = 'open';

CREATE TABLE orchestration_usage_ledger_v8 (
  usage_id TEXT PRIMARY KEY CHECK(length(usage_id) BETWEEN 1 AND 200),
  attempt_id TEXT NOT NULL REFERENCES orchestration_attempts_v8(attempt_id),
  source TEXT NOT NULL CHECK(source IN ('provider', 'runtime', 'estimated', 'unavailable')),
  state TEXT NOT NULL CHECK(state IN ('reserved', 'settled', 'released')),
  input_tokens INTEGER CHECK(input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK(output_tokens IS NULL OR output_tokens >= 0),
  total_tokens INTEGER CHECK(total_tokens IS NULL OR total_tokens >= 0),
  cost_microusd INTEGER CHECK(cost_microusd IS NULL OR cost_microusd >= 0),
  reservation_microusd INTEGER NOT NULL DEFAULT 0 CHECK(reservation_microusd >= 0),
  usage_hash TEXT NOT NULL CHECK(length(usage_hash) = 64 AND usage_hash NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  settled_at TEXT CHECK(settled_at IS NULL OR length(settled_at) BETWEEN 20 AND 40),
  CHECK(
    (source = 'unavailable' AND input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL) OR
    (source <> 'unavailable' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND total_tokens IS NOT NULL)
  )
);

CREATE TRIGGER orchestration_usage_update_forbidden_v8
BEFORE UPDATE ON orchestration_usage_ledger_v8
BEGIN
  SELECT RAISE(ABORT, 'usage ledger entries are immutable');
END;

CREATE UNIQUE INDEX orchestration_one_usage_settlement_v8
ON orchestration_usage_ledger_v8(attempt_id)
WHERE state = 'settled';
`;

export const AGENT_CLOUD_SCHEMA_V8_CHECKSUM = sha256(
  AGENT_CLOUD_SCHEMA_V8_SQL,
);

export const AGENT_CLOUD_SCHEMA_V8_REQUIRED_OBJECTS = Object.freeze([
  "forge_write_actions",
  "forge_write_action_state_monotonic",
  "forge_webhook_deliveries",
  "forge_webhook_state_monotonic",
  "orchestration_runs_v8",
  "orchestration_run_binding_immutable_v8",
  "orchestration_plans_v8",
  "orchestration_tasks_v8",
  "orchestration_task_dependencies_v8",
  "orchestration_attempts_v8",
  "orchestration_attempt_state_monotonic_v8",
  "orchestration_route_decisions_v8",
  "orchestration_decision_gates_v8",
  "orchestration_usage_ledger_v8",
  "orchestration_one_usage_settlement_v8",
] as const);
