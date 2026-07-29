import { sha256 } from "../canonical";

/**
 * Detached AC-04A schema-v7 candidate. Production startup remains on v6
 * until offline migration/rollback and real three-worktree acceptance pass.
 */
export const GIT_WORKSPACE_SCHEMA_V7_SQL = `
CREATE TABLE git_repositories (
  record_schema_version INTEGER NOT NULL DEFAULT 1
    CHECK(record_schema_version = 1),
  repository_id TEXT NOT NULL
    CHECK(length(repository_id) BETWEEN 1 AND 200
      AND repository_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  revision INTEGER NOT NULL CHECK(revision > 0),
  project_id TEXT NOT NULL
    CHECK(length(project_id) BETWEEN 1 AND 200
      AND project_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  workspace_binding_id TEXT NOT NULL
    CHECK(length(workspace_binding_id) BETWEEN 1 AND 200
      AND workspace_binding_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  workspace_binding_revision INTEGER NOT NULL
    CHECK(workspace_binding_revision > 0),
  object_format TEXT NOT NULL CHECK(object_format IN ('sha1', 'sha256')),
  default_branch TEXT NOT NULL CHECK(length(default_branch) BETWEEN 1 AND 240),
  canonical_repository_hash TEXT NOT NULL
    CHECK(length(canonical_repository_hash) = 64
      AND canonical_repository_hash NOT GLOB '*[^0-9a-f]*'),
  canonical_repository_byte_count INTEGER NOT NULL
    CHECK(canonical_repository_byte_count BETWEEN 1 AND 32768),
  remote_origin_hash TEXT
    CHECK(remote_origin_hash IS NULL OR (
      length(remote_origin_hash) = 64
      AND remote_origin_hash NOT GLOB '*[^0-9a-f]*'
    )),
  state TEXT NOT NULL
    CHECK(state IN ('registering', 'ready', 'unavailable', 'disabled')),
  is_current INTEGER NOT NULL DEFAULT 1 CHECK(is_current IN (0, 1)),
  register_idempotency_key_hash TEXT NOT NULL
    CHECK(length(register_idempotency_key_hash) = 64
      AND register_idempotency_key_hash NOT GLOB '*[^0-9a-f]*'),
  register_request_hash TEXT NOT NULL
    CHECK(length(register_request_hash) = 64
      AND register_request_hash NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  PRIMARY KEY(repository_id, revision)
);

CREATE UNIQUE INDEX git_repositories_one_current
ON git_repositories(repository_id) WHERE is_current = 1;

CREATE INDEX git_repositories_project
ON git_repositories(project_id, is_current, state, repository_id);

CREATE TRIGGER git_repository_binding_immutable
BEFORE UPDATE OF
  repository_id, revision, project_id, workspace_binding_id,
  workspace_binding_revision, object_format, default_branch,
  canonical_repository_hash, canonical_repository_byte_count,
  remote_origin_hash, register_idempotency_key_hash, register_request_hash,
  created_at
ON git_repositories
BEGIN
  SELECT RAISE(ABORT, 'git repository binding is immutable');
END;

CREATE TRIGGER git_repository_delete_forbidden
BEFORE DELETE ON git_repositories
BEGIN
  SELECT RAISE(ABORT, 'git repository records are append-only');
END;

CREATE TABLE git_worktree_attempts (
  record_schema_version INTEGER NOT NULL DEFAULT 1
    CHECK(record_schema_version = 1),
  attempt_id TEXT PRIMARY KEY
    CHECK(length(attempt_id) BETWEEN 1 AND 200
      AND attempt_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  run_id TEXT NOT NULL
    CHECK(length(run_id) BETWEEN 1 AND 200
      AND run_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  task_id TEXT NOT NULL
    CHECK(length(task_id) BETWEEN 1 AND 200
      AND task_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  project_id TEXT NOT NULL
    CHECK(length(project_id) BETWEEN 1 AND 200
      AND project_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  repository_id TEXT NOT NULL,
  repository_revision INTEGER NOT NULL CHECK(repository_revision > 0),
  base_sha TEXT NOT NULL
    CHECK((length(base_sha) = 40 OR length(base_sha) = 64)
      AND base_sha NOT GLOB '*[^0-9a-f]*'),
  head_sha TEXT NOT NULL
    CHECK((length(head_sha) = 40 OR length(head_sha) = 64)
      AND head_sha NOT GLOB '*[^0-9a-f]*'),
  branch_name TEXT NOT NULL CHECK(length(branch_name) BETWEEN 1 AND 240),
  relative_storage_ref TEXT NOT NULL UNIQUE
    CHECK(relative_storage_ref = 'attempts/' || attempt_id),
  base_drift_policy TEXT NOT NULL CHECK(base_drift_policy IN ('stop', 'replan')),
  owner_host_id TEXT NOT NULL
    CHECK(length(owner_host_id) BETWEEN 1 AND 200
      AND owner_host_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  owner_host_creation_time TEXT NOT NULL
    CHECK(length(owner_host_creation_time) BETWEEN 20 AND 40),
  scheduler_lease_name TEXT NOT NULL
    CHECK(length(scheduler_lease_name) BETWEEN 1 AND 200
      AND scheduler_lease_name NOT GLOB '*[^A-Za-z0-9._:-]*'),
  scheduler_epoch INTEGER NOT NULL CHECK(scheduler_epoch > 0),
  state TEXT NOT NULL CHECK(state IN (
    'provisioning', 'ready', 'dirty', 'verifying',
    'retained', 'removing', 'removed', 'failed'
  )),
  dirty INTEGER NOT NULL DEFAULT 0 CHECK(dirty IN (0, 1)),
  create_idempotency_key_hash TEXT NOT NULL UNIQUE
    CHECK(length(create_idempotency_key_hash) = 64
      AND create_idempotency_key_hash NOT GLOB '*[^0-9a-f]*'),
  create_request_hash TEXT NOT NULL
    CHECK(length(create_request_hash) = 64
      AND create_request_hash NOT GLOB '*[^0-9a-f]*'),
  state_version INTEGER NOT NULL DEFAULT 1 CHECK(state_version > 0),
  failure_code TEXT
    CHECK(failure_code IS NULL OR (
      length(failure_code) BETWEEN 1 AND 200
      AND failure_code NOT GLOB '*[^A-Za-z0-9._:-]*'
    )),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  terminal_at TEXT CHECK(terminal_at IS NULL OR length(terminal_at) BETWEEN 20 AND 40),
  UNIQUE(attempt_id, project_id, run_id, task_id),
  FOREIGN KEY(repository_id, repository_revision)
    REFERENCES git_repositories(repository_id, revision)
);

CREATE INDEX git_worktree_attempts_run
ON git_worktree_attempts(project_id, run_id, task_id, state, attempt_id);

CREATE TRIGGER git_worktree_binding_immutable
BEFORE UPDATE OF
  attempt_id, run_id, task_id, project_id, repository_id,
  repository_revision, base_sha, branch_name, relative_storage_ref,
  base_drift_policy, owner_host_id, owner_host_creation_time,
  scheduler_lease_name, scheduler_epoch, create_idempotency_key_hash,
  create_request_hash, created_at
ON git_worktree_attempts
BEGIN
  SELECT RAISE(ABORT, 'git worktree binding is immutable');
END;

CREATE TRIGGER git_worktree_state_monotonic
BEFORE UPDATE OF state ON git_worktree_attempts
WHEN NOT (
  OLD.state = NEW.state OR
  (OLD.state = 'provisioning' AND NEW.state IN ('ready', 'failed')) OR
  (OLD.state = 'ready' AND NEW.state IN ('dirty', 'verifying', 'retained', 'removing', 'failed')) OR
  (OLD.state = 'dirty' AND NEW.state IN ('verifying', 'retained', 'failed')) OR
  (OLD.state = 'verifying' AND NEW.state IN ('ready', 'dirty', 'retained', 'failed')) OR
  (OLD.state = 'retained' AND NEW.state IN ('removing')) OR
  (OLD.state = 'removing' AND NEW.state IN ('removed', 'retained', 'failed'))
)
BEGIN
  SELECT RAISE(ABORT, 'git worktree state regression');
END;

CREATE TRIGGER git_worktree_delete_forbidden
BEFORE DELETE ON git_worktree_attempts
BEGIN
  SELECT RAISE(ABORT, 'git worktree records are append-only');
END;

CREATE TABLE git_artifacts (
  record_schema_version INTEGER NOT NULL DEFAULT 1
    CHECK(record_schema_version = 1),
  artifact_id TEXT PRIMARY KEY
    CHECK(length(artifact_id) BETWEEN 1 AND 200
      AND artifact_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  artifact_kind TEXT NOT NULL CHECK(artifact_kind IN (
    'diff', 'test-report', 'validation-report',
    'file', 'commit', 'forge-receipt'
  )),
  relative_path TEXT NOT NULL CHECK(length(relative_path) BETWEEN 1 AND 1024),
  content_sha256 TEXT NOT NULL
    CHECK(length(content_sha256) = 64
      AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
  byte_count INTEGER NOT NULL CHECK(byte_count BETWEEN 0 AND 2147483648),
  media_type TEXT NOT NULL CHECK(length(media_type) BETWEEN 3 AND 160),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  UNIQUE(attempt_id, artifact_kind, relative_path, content_sha256),
  FOREIGN KEY(attempt_id, project_id, run_id, task_id)
    REFERENCES git_worktree_attempts(attempt_id, project_id, run_id, task_id)
);

CREATE INDEX git_artifacts_attempt
ON git_artifacts(project_id, run_id, task_id, attempt_id, created_at);

CREATE TRIGGER git_artifact_update_forbidden
BEFORE UPDATE ON git_artifacts
BEGIN
  SELECT RAISE(ABORT, 'git artifacts are immutable');
END;

CREATE TRIGGER git_artifact_delete_forbidden
BEFORE DELETE ON git_artifacts
BEGIN
  SELECT RAISE(ABORT, 'git artifacts are append-only');
END;

CREATE TABLE git_action_commands (
  command_id TEXT PRIMARY KEY
    CHECK(length(command_id) BETWEEN 1 AND 200
      AND command_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  attempt_id TEXT,
  action_kind TEXT NOT NULL CHECK(action_kind IN (
    'repository-register', 'worktree-create', 'worktree-status',
    'worktree-diff', 'artifact-record', 'worktree-retain', 'worktree-remove'
  )),
  risk_level TEXT NOT NULL CHECK(risk_level IN ('R0', 'R1', 'R2', 'R3')),
  idempotency_key_hash TEXT NOT NULL UNIQUE
    CHECK(length(idempotency_key_hash) = 64
      AND idempotency_key_hash NOT GLOB '*[^0-9a-f]*'),
  payload_hash TEXT NOT NULL
    CHECK(length(payload_hash) = 64
      AND payload_hash NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK(state IN ('reserved', 'applied', 'failed')),
  result_hash TEXT
    CHECK(result_hash IS NULL OR (
      length(result_hash) = 64
      AND result_hash NOT GLOB '*[^0-9a-f]*'
    )),
  command_version INTEGER NOT NULL DEFAULT 1 CHECK(command_version > 0),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  applied_at TEXT CHECK(applied_at IS NULL OR length(applied_at) BETWEEN 20 AND 40),
  FOREIGN KEY(attempt_id) REFERENCES git_worktree_attempts(attempt_id)
);

CREATE TRIGGER git_action_command_binding_immutable
BEFORE UPDATE OF
  command_id, attempt_id, action_kind, risk_level,
  idempotency_key_hash, payload_hash, created_at
ON git_action_commands
BEGIN
  SELECT RAISE(ABORT, 'git action command binding is immutable');
END;

CREATE TRIGGER git_action_command_state_monotonic
BEFORE UPDATE OF state ON git_action_commands
WHEN NOT (
  OLD.state = NEW.state OR
  (OLD.state = 'reserved' AND NEW.state IN ('applied', 'failed'))
)
BEGIN
  SELECT RAISE(ABORT, 'git action command state regression');
END;
`;

export const GIT_WORKSPACE_SCHEMA_V7_CHECKSUM = sha256(
  GIT_WORKSPACE_SCHEMA_V7_SQL,
);

export const GIT_WORKSPACE_SCHEMA_V7_REQUIRED_OBJECTS = Object.freeze([
  "git_repositories",
  "git_repositories_one_current",
  "git_repository_binding_immutable",
  "git_worktree_attempts",
  "git_worktree_state_monotonic",
  "git_artifacts",
  "git_artifact_update_forbidden",
  "git_action_commands",
  "git_action_command_state_monotonic",
] as const);

