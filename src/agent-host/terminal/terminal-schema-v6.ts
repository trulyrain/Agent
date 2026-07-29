import { sha256 } from "../canonical";

export const TERMINAL_SESSION_RECORD_SCHEMA_VERSION = 1 as const;

/**
 * Detached Agent Host schema-v6 candidate. Startup does not apply this SQL.
 * It must first pass the v5 -> v6 offline backup/permit/rollback gate.
 */
export const TERMINAL_SCHEMA_V6_SQL = `
CREATE TABLE terminal_sessions (
  record_schema_version INTEGER NOT NULL DEFAULT 1
    CHECK(record_schema_version = 1),
  terminal_session_id TEXT PRIMARY KEY
    CHECK(length(terminal_session_id) BETWEEN 1 AND 200
      AND terminal_session_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  project_id TEXT NOT NULL
    CHECK(length(project_id) BETWEEN 1 AND 200
      AND project_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  workspace_binding_id TEXT NOT NULL
    CHECK(length(workspace_binding_id) BETWEEN 1 AND 200
      AND workspace_binding_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  workspace_binding_revision INTEGER NOT NULL
    CHECK(workspace_binding_revision > 0),
  agent_session_id TEXT
    CHECK(agent_session_id IS NULL OR (
      length(agent_session_id) BETWEEN 1 AND 200
      AND agent_session_id NOT GLOB '*[^A-Za-z0-9._:-]*'
    )),
  shell_profile_id TEXT NOT NULL
    CHECK(length(shell_profile_id) BETWEEN 1 AND 200
      AND shell_profile_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  relative_cwd TEXT NOT NULL
    CHECK(length(relative_cwd) BETWEEN 1 AND 1024)
    CHECK(
      relative_cwd = '.' OR (
        substr(relative_cwd, 1, 1) <> '/'
        AND relative_cwd NOT LIKE '%\\%'
        AND relative_cwd NOT LIKE '%:%'
        AND relative_cwd NOT LIKE '../%'
        AND relative_cwd NOT LIKE '%/../%'
        AND relative_cwd NOT LIKE '%/..'
        AND relative_cwd NOT LIKE './%'
        AND relative_cwd NOT LIKE '%/./%'
        AND relative_cwd NOT LIKE '%/.'
        AND relative_cwd NOT LIKE '%//%'
      )
    ),
  columns_count INTEGER NOT NULL CHECK(columns_count BETWEEN 20 AND 500),
  rows_count INTEGER NOT NULL CHECK(rows_count BETWEEN 5 AND 200),
  generation INTEGER NOT NULL CHECK(generation > 0),
  state TEXT NOT NULL CHECK(
    state IN (
      'starting', 'running', 'terminating', 'exited',
      'failed', 'interrupted', 'history-only'
    )
  ),
  session_version INTEGER NOT NULL CHECK(session_version > 0),
  next_output_sequence INTEGER NOT NULL DEFAULT 1
    CHECK(next_output_sequence > 0),
  last_checkpoint_sequence INTEGER NOT NULL DEFAULT 0
    CHECK(last_checkpoint_sequence >= 0),
  create_idempotency_key_hash TEXT NOT NULL
    CHECK(length(create_idempotency_key_hash) = 64
      AND create_idempotency_key_hash NOT GLOB '*[^0-9a-f]*'),
  create_request_hash TEXT NOT NULL
    CHECK(length(create_request_hash) = 64
      AND create_request_hash NOT GLOB '*[^0-9a-f]*'),
  owner_host_id TEXT NOT NULL
    CHECK(length(owner_host_id) BETWEEN 1 AND 160
      AND owner_host_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  owner_host_creation_time TEXT NOT NULL
    CHECK(length(owner_host_creation_time) BETWEEN 20 AND 40),
  scheduler_epoch INTEGER NOT NULL CHECK(scheduler_epoch > 0),
  controller_id TEXT
    CHECK(controller_id IS NULL OR (
      length(controller_id) BETWEEN 32 AND 160
      AND controller_id NOT GLOB '*[^A-Za-z0-9_-]*'
    )),
  root_pid INTEGER
    CHECK(root_pid IS NULL OR root_pid BETWEEN 1 AND 4294967295),
  root_creation_time TEXT
    CHECK(root_creation_time IS NULL OR (
      length(root_creation_time) BETWEEN 1 AND 20
      AND root_creation_time NOT GLOB '*[^0-9]*'
      AND substr(root_creation_time, 1, 1) BETWEEN '1' AND '9'
    )),
  terminal_kind TEXT CHECK(
    terminal_kind IS NULL OR terminal_kind IN (
      'exited', 'failed', 'interrupted'
    )
  ),
  exit_code INTEGER CHECK(
    exit_code IS NULL OR exit_code BETWEEN -2147483648 AND 2147483647
  ),
  failure_code TEXT CHECK(failure_code IS NULL OR (
    length(failure_code) BETWEEN 1 AND 160
    AND failure_code NOT GLOB '*[^A-Za-z0-9._-]*'
  )),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  last_attached_at TEXT CHECK(
    last_attached_at IS NULL OR length(last_attached_at) BETWEEN 20 AND 40
  ),
  last_output_at TEXT CHECK(
    last_output_at IS NULL OR length(last_output_at) BETWEEN 20 AND 40
  ),
  started_at TEXT CHECK(
    started_at IS NULL OR length(started_at) BETWEEN 20 AND 40
  ),
  terminating_at TEXT CHECK(
    terminating_at IS NULL OR length(terminating_at) BETWEEN 20 AND 40
  ),
  terminal_at TEXT CHECK(
    terminal_at IS NULL OR length(terminal_at) BETWEEN 20 AND 40
  ),
  UNIQUE(terminal_session_id, generation),
  CHECK(last_checkpoint_sequence < next_output_sequence),
  CHECK(
    (
      state = 'starting'
      AND controller_id IS NULL
      AND root_pid IS NULL
      AND root_creation_time IS NULL
      AND terminal_kind IS NULL
      AND exit_code IS NULL
      AND failure_code IS NULL
      AND started_at IS NULL
      AND terminal_at IS NULL
    ) OR (
      state IN ('running', 'terminating')
      AND controller_id IS NOT NULL
      AND root_pid IS NOT NULL
      AND root_creation_time IS NOT NULL
      AND terminal_kind IS NULL
      AND exit_code IS NULL
      AND failure_code IS NULL
      AND started_at IS NOT NULL
      AND terminal_at IS NULL
    ) OR (
      state = 'exited'
      AND terminal_kind = 'exited'
      AND exit_code IS NOT NULL
      AND failure_code IS NULL
      AND terminal_at IS NOT NULL
    ) OR (
      state = 'failed'
      AND terminal_kind = 'failed'
      AND failure_code IS NOT NULL
      AND terminal_at IS NOT NULL
    ) OR (
      state = 'interrupted'
      AND terminal_kind = 'interrupted'
      AND failure_code IS NOT NULL
      AND terminal_at IS NOT NULL
    ) OR (
      state = 'history-only'
      AND terminal_kind IS NOT NULL
      AND terminal_at IS NOT NULL
    )
  ),
  CHECK(
    (controller_id IS NULL AND root_pid IS NULL AND root_creation_time IS NULL)
    OR
    (controller_id IS NOT NULL AND root_pid IS NOT NULL
      AND root_creation_time IS NOT NULL)
  )
);

CREATE TABLE terminal_output_checkpoints (
  record_schema_version INTEGER NOT NULL DEFAULT 1
    CHECK(record_schema_version = 1),
  terminal_session_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  sequence INTEGER NOT NULL CHECK(sequence >= 0),
  byte_count INTEGER NOT NULL CHECK(byte_count >= 0),
  frame_count INTEGER NOT NULL CHECK(frame_count >= 0),
  log_reference_hash TEXT NOT NULL
    CHECK(length(log_reference_hash) = 64
      AND log_reference_hash NOT GLOB '*[^0-9a-f]*'),
  chain_hash TEXT NOT NULL
    CHECK(length(chain_hash) = 64
      AND chain_hash NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  PRIMARY KEY (terminal_session_id, generation, sequence),
  FOREIGN KEY (terminal_session_id, generation)
    REFERENCES terminal_sessions(terminal_session_id, generation)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE TABLE terminal_controllers (
  record_schema_version INTEGER NOT NULL DEFAULT 1
    CHECK(record_schema_version = 1),
  terminal_session_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  controller_id TEXT NOT NULL UNIQUE
    CHECK(length(controller_id) BETWEEN 32 AND 160
      AND controller_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  launch_binding_hash TEXT NOT NULL
    CHECK(length(launch_binding_hash) = 64
      AND launch_binding_hash NOT GLOB '*[^0-9a-f]*'),
  arm_nonce_hash TEXT NOT NULL
    CHECK(length(arm_nonce_hash) = 64
      AND arm_nonce_hash NOT GLOB '*[^0-9a-f]*'),
  durable_arm_proof_hash TEXT NOT NULL
    CHECK(length(durable_arm_proof_hash) = 64
      AND durable_arm_proof_hash NOT GLOB '*[^0-9a-f]*'),
  broker_instance_id TEXT NOT NULL
    CHECK(length(broker_instance_id) BETWEEN 32 AND 256
      AND broker_instance_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  broker_build_hash TEXT NOT NULL
    CHECK(length(broker_build_hash) = 64
      AND broker_build_hash NOT GLOB '*[^0-9a-f]*'),
  root_pid INTEGER NOT NULL CHECK(root_pid BETWEEN 1 AND 4294967295),
  root_creation_time TEXT NOT NULL
    CHECK(length(root_creation_time) BETWEEN 1 AND 20
      AND root_creation_time NOT GLOB '*[^0-9]*'
      AND substr(root_creation_time, 1, 1) BETWEEN '1' AND '9'),
  owner_host_id TEXT NOT NULL
    CHECK(length(owner_host_id) BETWEEN 1 AND 160
      AND owner_host_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  owner_host_creation_time TEXT NOT NULL
    CHECK(length(owner_host_creation_time) BETWEEN 20 AND 40),
  scheduler_lease_name TEXT NOT NULL
    CHECK(length(scheduler_lease_name) BETWEEN 1 AND 160
      AND scheduler_lease_name NOT GLOB '*[^A-Za-z0-9._:-]*'),
  scheduler_epoch INTEGER NOT NULL CHECK(scheduler_epoch > 0),
  state TEXT NOT NULL CHECK(
    state IN ('armed-suspended', 'running', 'terminating', 'empty')
  ),
  controller_version INTEGER NOT NULL CHECK(controller_version > 0),
  empty_proof_hash TEXT
    CHECK(empty_proof_hash IS NULL OR (
      length(empty_proof_hash) = 64
      AND empty_proof_hash NOT GLOB '*[^0-9a-f]*'
    )),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  resumed_at TEXT
    CHECK(resumed_at IS NULL OR length(resumed_at) BETWEEN 20 AND 40),
  terminal_at TEXT
    CHECK(terminal_at IS NULL OR length(terminal_at) BETWEEN 20 AND 40),
  PRIMARY KEY (terminal_session_id, generation),
  FOREIGN KEY (terminal_session_id, generation)
    REFERENCES terminal_sessions(terminal_session_id, generation)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CHECK(
    (state = 'armed-suspended'
      AND resumed_at IS NULL AND terminal_at IS NULL
      AND empty_proof_hash IS NULL)
    OR
    (state IN ('running', 'terminating')
      AND resumed_at IS NOT NULL AND terminal_at IS NULL
      AND empty_proof_hash IS NULL)
    OR
    (state = 'empty'
      AND terminal_at IS NOT NULL AND empty_proof_hash IS NOT NULL)
  )
);

CREATE TABLE terminal_commands (
  record_schema_version INTEGER NOT NULL DEFAULT 1
    CHECK(record_schema_version = 1),
  command_id TEXT PRIMARY KEY
    CHECK(length(command_id) BETWEEN 1 AND 200
      AND command_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  terminal_session_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  command_type TEXT NOT NULL CHECK(
    command_type IN ('input', 'resize', 'signal', 'terminate')
  ),
  idempotency_key_hash TEXT NOT NULL
    CHECK(length(idempotency_key_hash) = 64
      AND idempotency_key_hash NOT GLOB '*[^0-9a-f]*'),
  request_hash TEXT NOT NULL
    CHECK(length(request_hash) = 64
      AND request_hash NOT GLOB '*[^0-9a-f]*'),
  transient_input_hash TEXT
    CHECK(transient_input_hash IS NULL OR (
      length(transient_input_hash) = 64
      AND transient_input_hash NOT GLOB '*[^0-9a-f]*'
    )),
  transient_input_byte_count INTEGER
    CHECK(transient_input_byte_count IS NULL OR (
      transient_input_byte_count BETWEEN 1 AND 16384
    )),
  state TEXT NOT NULL CHECK(
    state IN ('reserved', 'applied', 'rejected')
  ),
  result_code TEXT CHECK(result_code IS NULL OR (
    length(result_code) BETWEEN 1 AND 160
    AND result_code NOT GLOB '*[^A-Za-z0-9._-]*'
  )),
  command_version INTEGER NOT NULL CHECK(command_version > 0),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  applied_at TEXT CHECK(
    applied_at IS NULL OR length(applied_at) BETWEEN 20 AND 40
  ),
  UNIQUE(terminal_session_id, generation, idempotency_key_hash),
  FOREIGN KEY (terminal_session_id, generation)
    REFERENCES terminal_sessions(terminal_session_id, generation)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CHECK(
    (
      command_type = 'input'
      AND transient_input_hash IS NOT NULL
      AND transient_input_byte_count IS NOT NULL
    ) OR (
      command_type <> 'input'
      AND transient_input_hash IS NULL
      AND transient_input_byte_count IS NULL
    )
  ),
  CHECK(
    (state = 'reserved' AND result_code IS NULL AND applied_at IS NULL)
    OR
    (state IN ('applied', 'rejected')
      AND result_code IS NOT NULL AND applied_at IS NOT NULL)
  )
);

CREATE INDEX terminal_sessions_state_idx
  ON terminal_sessions(state, updated_at, terminal_session_id);

CREATE INDEX terminal_sessions_owner_idx
  ON terminal_sessions(
    owner_host_id, scheduler_epoch, state, terminal_session_id
  );

CREATE INDEX terminal_sessions_project_idx
  ON terminal_sessions(project_id, created_at, terminal_session_id);

CREATE INDEX terminal_commands_due_idx
  ON terminal_commands(state, updated_at, command_id);

CREATE INDEX terminal_controllers_recovery_idx
  ON terminal_controllers(
    state, owner_host_id, scheduler_epoch, updated_at, controller_id
  );

CREATE TRIGGER terminal_session_binding_immutable
BEFORE UPDATE OF
  record_schema_version, terminal_session_id, project_id,
  workspace_binding_id, workspace_binding_revision, agent_session_id,
  shell_profile_id, relative_cwd,
  generation, create_idempotency_key_hash, create_request_hash,
  owner_host_id, owner_host_creation_time, scheduler_epoch, created_at
ON terminal_sessions
BEGIN
  SELECT RAISE(ABORT, 'terminal session binding is immutable');
END;

CREATE TRIGGER terminal_session_state_monotonic
BEFORE UPDATE OF state ON terminal_sessions
WHEN NOT (
  OLD.state = NEW.state
  OR (OLD.state = 'starting'
    AND NEW.state IN ('running', 'terminating', 'failed', 'interrupted'))
  OR (OLD.state = 'running'
    AND NEW.state IN ('terminating', 'exited', 'failed', 'interrupted'))
  OR (OLD.state = 'terminating'
    AND NEW.state IN ('exited', 'failed', 'interrupted'))
  OR (OLD.state IN ('exited', 'failed', 'interrupted')
    AND NEW.state = 'history-only')
)
BEGIN
  SELECT RAISE(ABORT, 'terminal session state transition is invalid');
END;

CREATE TRIGGER terminal_session_version_cas
BEFORE UPDATE ON terminal_sessions
WHEN NEW.session_version <> OLD.session_version + 1
  OR NEW.updated_at = OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'terminal session update requires a new CAS version');
END;

CREATE TRIGGER terminal_session_output_cursor_monotonic
BEFORE UPDATE OF next_output_sequence, last_checkpoint_sequence
ON terminal_sessions
WHEN NEW.next_output_sequence < OLD.next_output_sequence
  OR NEW.last_checkpoint_sequence < OLD.last_checkpoint_sequence
BEGIN
  SELECT RAISE(ABORT, 'terminal output cursor cannot move backward');
END;

CREATE TRIGGER terminal_session_controller_binding_immutable
BEFORE UPDATE OF controller_id, root_pid, root_creation_time
ON terminal_sessions
WHEN OLD.controller_id IS NOT NULL AND (
  NEW.controller_id <> OLD.controller_id
  OR NEW.root_pid <> OLD.root_pid
  OR NEW.root_creation_time <> OLD.root_creation_time
)
BEGIN
  SELECT RAISE(ABORT, 'terminal controller binding is immutable');
END;

CREATE TRIGGER terminal_session_active_delete_guard
BEFORE DELETE ON terminal_sessions
WHEN OLD.state IN ('starting', 'running', 'terminating')
BEGIN
  SELECT RAISE(ABORT, 'active terminal session cannot be deleted');
END;

CREATE TRIGGER terminal_checkpoint_cursor_guard
BEFORE INSERT ON terminal_output_checkpoints
WHEN NEW.sequence >= (
  SELECT next_output_sequence
  FROM terminal_sessions
  WHERE terminal_session_id = NEW.terminal_session_id
    AND generation = NEW.generation
)
BEGIN
  SELECT RAISE(ABORT, 'terminal checkpoint exceeds the durable output cursor');
END;

CREATE TRIGGER terminal_command_binding_immutable
BEFORE UPDATE OF
  record_schema_version, command_id, terminal_session_id, generation,
  command_type, idempotency_key_hash, request_hash,
  transient_input_hash, transient_input_byte_count, created_at
ON terminal_commands
BEGIN
  SELECT RAISE(ABORT, 'terminal command binding is immutable');
END;

CREATE TRIGGER terminal_command_version_cas
BEFORE UPDATE ON terminal_commands
WHEN NEW.command_version <> OLD.command_version + 1
  OR NEW.updated_at = OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'terminal command update requires a new CAS version');
END;

CREATE TRIGGER terminal_controller_binding_immutable
BEFORE UPDATE OF
  record_schema_version, terminal_session_id, generation, controller_id,
  launch_binding_hash, arm_nonce_hash, durable_arm_proof_hash,
  broker_instance_id, broker_build_hash, root_pid, root_creation_time,
  owner_host_id, owner_host_creation_time, scheduler_lease_name,
  scheduler_epoch, created_at
ON terminal_controllers
BEGIN
  SELECT RAISE(ABORT, 'terminal controller binding is immutable');
END;

CREATE TRIGGER terminal_controller_state_monotonic
BEFORE UPDATE OF state ON terminal_controllers
WHEN NOT (
  OLD.state = NEW.state
  OR (OLD.state = 'armed-suspended'
    AND NEW.state IN ('running', 'terminating', 'empty'))
  OR (OLD.state = 'running'
    AND NEW.state IN ('terminating', 'empty'))
  OR (OLD.state = 'terminating' AND NEW.state = 'empty')
)
BEGIN
  SELECT RAISE(ABORT, 'terminal controller state transition is invalid');
END;

CREATE TRIGGER terminal_controller_version_cas
BEFORE UPDATE ON terminal_controllers
WHEN NEW.controller_version <> OLD.controller_version + 1
  OR NEW.updated_at = OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'terminal controller update requires a new CAS version');
END;
`;

export const TERMINAL_SCHEMA_V6_CHECKSUM = sha256(TERMINAL_SCHEMA_V6_SQL);

export const TERMINAL_SCHEMA_V6_REQUIRED_OBJECTS = Object.freeze([
  "terminal_sessions",
  "terminal_output_checkpoints",
  "terminal_controllers",
  "terminal_commands",
  "terminal_sessions_state_idx",
  "terminal_sessions_owner_idx",
  "terminal_sessions_project_idx",
  "terminal_commands_due_idx",
  "terminal_controllers_recovery_idx",
  "terminal_session_binding_immutable",
  "terminal_session_state_monotonic",
  "terminal_session_version_cas",
  "terminal_session_output_cursor_monotonic",
  "terminal_session_controller_binding_immutable",
  "terminal_session_active_delete_guard",
  "terminal_checkpoint_cursor_guard",
  "terminal_command_binding_immutable",
  "terminal_command_version_cas",
  "terminal_controller_binding_immutable",
  "terminal_controller_state_monotonic",
  "terminal_controller_version_cas",
] as const);
