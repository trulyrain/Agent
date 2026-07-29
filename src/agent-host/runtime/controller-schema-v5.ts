import { sha256 } from "../canonical";

export const RUNTIME_CONTROLLER_RECORD_SCHEMA_VERSION = 1 as const;

/**
 * Candidate Agent Host schema-v5 migration. It remains detached from the
 * online migration list until the v4 -> v5 offline permit/rollback path is
 * implemented and verified. The Host journal starts at armed-suspended;
 * Broker-local prepared state is never treated as a durable Host record.
 */
export const RUNTIME_CONTROLLER_SCHEMA_V5_SQL = `
CREATE UNIQUE INDEX runtime_sessions_identity_unique
  ON runtime_sessions(session_id, generation);

CREATE TABLE runtime_controllers (
  record_schema_version INTEGER NOT NULL DEFAULT 1
    CHECK(record_schema_version = 1),
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  controller_id TEXT NOT NULL UNIQUE
    CHECK(length(controller_id) BETWEEN 32 AND 160
      AND controller_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  broker_instance_id TEXT NOT NULL
    CHECK(length(broker_instance_id) BETWEEN 32 AND 160
      AND broker_instance_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  broker_protocol_version INTEGER NOT NULL
    CHECK(broker_protocol_version = 1),
  broker_abi TEXT NOT NULL
    CHECK(broker_abi = 'ari.windows-runtime-broker.v1'),
  broker_build_hash TEXT NOT NULL
    CHECK(length(broker_build_hash) = 64
      AND broker_build_hash NOT GLOB '*[^0-9a-f]*'),
  channel_binding_hash TEXT NOT NULL
    CHECK(length(channel_binding_hash) = 64
      AND channel_binding_hash NOT GLOB '*[^0-9a-f]*'),
  broker_attestation_hash TEXT NOT NULL
    CHECK(length(broker_attestation_hash) = 64
      AND broker_attestation_hash NOT GLOB '*[^0-9a-f]*'),
  entrypoint_bundle_id TEXT NOT NULL
    CHECK(length(entrypoint_bundle_id) BETWEEN 1 AND 160
      AND entrypoint_bundle_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  entrypoint_bundle_hash TEXT NOT NULL
    CHECK(length(entrypoint_bundle_hash) = 64
      AND entrypoint_bundle_hash NOT GLOB '*[^0-9a-f]*'),
  launch_identity_hash TEXT NOT NULL
    CHECK(length(launch_identity_hash) = 64
      AND launch_identity_hash NOT GLOB '*[^0-9a-f]*'),
  owner_host_id TEXT NOT NULL
    CHECK(length(owner_host_id) BETWEEN 1 AND 160
      AND owner_host_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  owner_host_creation_time TEXT NOT NULL
    CHECK(length(owner_host_creation_time) BETWEEN 20 AND 40),
  scheduler_lease_name TEXT NOT NULL
    CHECK(length(scheduler_lease_name) BETWEEN 1 AND 160
      AND scheduler_lease_name NOT GLOB '*[^A-Za-z0-9._:-]*'),
  scheduler_epoch INTEGER NOT NULL CHECK(scheduler_epoch > 0),
  root_pid INTEGER NOT NULL CHECK(root_pid BETWEEN 1 AND 4294967295),
  root_creation_time TEXT NOT NULL
    CHECK(length(root_creation_time) BETWEEN 1 AND 20)
    CHECK(root_creation_time NOT GLOB '*[^0-9]*')
    CHECK(substr(root_creation_time, 1, 1) BETWEEN '1' AND '9'),
  state TEXT NOT NULL CHECK(
    state IN ('armed-suspended', 'running', 'terminating', 'empty')
  ),
  arm_nonce_hash TEXT NOT NULL
    CHECK(length(arm_nonce_hash) = 64
      AND arm_nonce_hash NOT GLOB '*[^0-9a-f]*'),
  durable_arm_proof_hash TEXT NOT NULL
    CHECK(length(durable_arm_proof_hash) = 64
      AND durable_arm_proof_hash NOT GLOB '*[^0-9a-f]*'),
  recovery_owner_id TEXT,
  recovery_owner_creation_time TEXT,
  recovery_epoch INTEGER,
  recovery_nonce_hash TEXT,
  recovery_claim_hash TEXT,
  recovery_claimed_at TEXT,
  proof_kind TEXT CHECK(
    proof_kind IS NULL OR proof_kind IN (
      'windows-job-empty-v1', 'fake-controller-empty-v1'
    )
  ),
  proof_payload_hash TEXT,
  broker_proof_hash TEXT,
  controller_version INTEGER NOT NULL CHECK(controller_version > 0),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  armed_at TEXT NOT NULL CHECK(length(armed_at) BETWEEN 20 AND 40),
  resumed_at TEXT,
  terminating_at TEXT,
  emptied_at TEXT,
  PRIMARY KEY (session_id, generation),
  FOREIGN KEY (session_id, generation)
    REFERENCES runtime_sessions(session_id, generation)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CHECK(
    (
      recovery_owner_id IS NULL
      AND recovery_owner_creation_time IS NULL
      AND recovery_epoch IS NULL
      AND recovery_nonce_hash IS NULL
      AND recovery_claim_hash IS NULL
      AND recovery_claimed_at IS NULL
    ) OR (
      recovery_owner_id IS NOT NULL
      AND recovery_owner_creation_time IS NOT NULL
      AND recovery_epoch IS NOT NULL
      AND recovery_nonce_hash IS NOT NULL
      AND recovery_claim_hash IS NOT NULL
      AND recovery_claimed_at IS NOT NULL
      AND length(recovery_owner_id) BETWEEN 1 AND 160
      AND length(recovery_owner_creation_time) BETWEEN 20 AND 40
      AND recovery_epoch > scheduler_epoch
      AND length(recovery_nonce_hash) = 64
      AND recovery_nonce_hash NOT GLOB '*[^0-9a-f]*'
      AND length(recovery_claim_hash) = 64
      AND recovery_claim_hash NOT GLOB '*[^0-9a-f]*'
      AND length(recovery_claimed_at) BETWEEN 20 AND 40
    )
  ),
  CHECK(
    (
      state = 'armed-suspended'
      AND resumed_at IS NULL
      AND terminating_at IS NULL
      AND emptied_at IS NULL
      AND proof_kind IS NULL
      AND proof_payload_hash IS NULL
      AND broker_proof_hash IS NULL
    ) OR (
      state = 'running'
      AND resumed_at IS NOT NULL
      AND length(resumed_at) BETWEEN 20 AND 40
      AND terminating_at IS NULL
      AND emptied_at IS NULL
      AND proof_kind IS NULL
      AND proof_payload_hash IS NULL
      AND broker_proof_hash IS NULL
    ) OR (
      state = 'terminating'
      AND terminating_at IS NOT NULL
      AND length(terminating_at) BETWEEN 20 AND 40
      AND emptied_at IS NULL
      AND proof_kind IS NULL
      AND proof_payload_hash IS NULL
      AND broker_proof_hash IS NULL
    ) OR (
      state = 'empty'
      AND emptied_at IS NOT NULL
      AND length(emptied_at) BETWEEN 20 AND 40
      AND proof_kind IS NOT NULL
      AND proof_payload_hash IS NOT NULL
      AND length(proof_payload_hash) = 64
      AND proof_payload_hash NOT GLOB '*[^0-9a-f]*'
      AND broker_proof_hash IS NOT NULL
      AND length(broker_proof_hash) = 64
      AND broker_proof_hash NOT GLOB '*[^0-9a-f]*'
    )
  )
);

CREATE TABLE runtime_controller_recovery_claims (
  record_schema_version INTEGER NOT NULL DEFAULT 1
    CHECK(record_schema_version = 1),
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  recovery_epoch INTEGER NOT NULL CHECK(recovery_epoch > 0),
  recovery_owner_id TEXT NOT NULL
    CHECK(length(recovery_owner_id) BETWEEN 1 AND 160
      AND recovery_owner_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  recovery_owner_creation_time TEXT NOT NULL
    CHECK(length(recovery_owner_creation_time) BETWEEN 20 AND 40),
  recovery_nonce_hash TEXT NOT NULL
    CHECK(length(recovery_nonce_hash) = 64
      AND recovery_nonce_hash NOT GLOB '*[^0-9a-f]*'),
  recovery_claim_hash TEXT NOT NULL
    CHECK(length(recovery_claim_hash) = 64
      AND recovery_claim_hash NOT GLOB '*[^0-9a-f]*'),
  recovery_claimed_at TEXT NOT NULL
    CHECK(length(recovery_claimed_at) BETWEEN 20 AND 40),
  PRIMARY KEY (session_id, generation, recovery_epoch),
  FOREIGN KEY (session_id, generation)
    REFERENCES runtime_controllers(session_id, generation)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE INDEX runtime_controller_recovery_claims_owner_idx
  ON runtime_controller_recovery_claims(
    recovery_owner_id, recovery_epoch, recovery_claimed_at
  );

CREATE INDEX runtime_controllers_state_idx
  ON runtime_controllers(state, updated_at, session_id, generation);

CREATE INDEX runtime_controllers_owner_idx
  ON runtime_controllers(
    owner_host_id, scheduler_lease_name, scheduler_epoch, state
  );

CREATE INDEX runtime_controllers_recovery_idx
  ON runtime_controllers(
    recovery_owner_id, recovery_epoch, state, updated_at
  );

CREATE TRIGGER runtime_controller_binding_immutable
BEFORE UPDATE OF
  record_schema_version, session_id, generation, controller_id,
  broker_instance_id, broker_protocol_version, broker_abi,
  broker_build_hash, channel_binding_hash, broker_attestation_hash,
  entrypoint_bundle_id, entrypoint_bundle_hash, launch_identity_hash,
  owner_host_id, owner_host_creation_time, scheduler_lease_name,
  scheduler_epoch, root_pid, root_creation_time, arm_nonce_hash,
  durable_arm_proof_hash, created_at
ON runtime_controllers
BEGIN
  SELECT RAISE(ABORT, 'runtime controller binding is immutable');
END;

CREATE TRIGGER runtime_controller_state_monotonic
BEFORE UPDATE OF state ON runtime_controllers
WHEN NOT (
  OLD.state = NEW.state
  OR (OLD.state = 'armed-suspended' AND NEW.state IN ('running', 'terminating', 'empty'))
  OR (OLD.state = 'running' AND NEW.state IN ('terminating', 'empty'))
  OR (OLD.state = 'terminating' AND NEW.state = 'empty')
)
BEGIN
  SELECT RAISE(ABORT, 'runtime controller state transition is invalid');
END;

CREATE TRIGGER runtime_controller_version_cas
BEFORE UPDATE ON runtime_controllers
WHEN NEW.controller_version <> OLD.controller_version + 1
  OR NEW.updated_at = OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'runtime controller update requires a new CAS version');
END;

CREATE TRIGGER runtime_controller_recovery_claim_monotonic
BEFORE UPDATE OF
  recovery_owner_id, recovery_owner_creation_time, recovery_epoch,
  recovery_nonce_hash, recovery_claim_hash, recovery_claimed_at
ON runtime_controllers
WHEN OLD.recovery_owner_id IS NOT NULL AND NOT (
  NEW.recovery_owner_id IS NOT NULL
  AND NEW.recovery_owner_creation_time IS NOT NULL
  AND NEW.recovery_epoch > OLD.recovery_epoch
  AND NEW.recovery_nonce_hash IS NOT NULL
  AND NEW.recovery_claim_hash IS NOT NULL
  AND NEW.recovery_claimed_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'runtime controller recovery claim is not monotonic');
END;

CREATE TRIGGER runtime_controller_recovery_claim_journal
AFTER UPDATE OF recovery_epoch ON runtime_controllers
WHEN NEW.recovery_epoch IS NOT NULL
  AND (OLD.recovery_epoch IS NULL OR NEW.recovery_epoch <> OLD.recovery_epoch)
BEGIN
  INSERT INTO runtime_controller_recovery_claims(
    record_schema_version, session_id, generation, recovery_epoch,
    recovery_owner_id, recovery_owner_creation_time,
    recovery_nonce_hash, recovery_claim_hash, recovery_claimed_at
  ) VALUES (
    1, NEW.session_id, NEW.generation, NEW.recovery_epoch,
    NEW.recovery_owner_id, NEW.recovery_owner_creation_time,
    NEW.recovery_nonce_hash, NEW.recovery_claim_hash,
    NEW.recovery_claimed_at
  );
END;

CREATE TRIGGER runtime_controller_recovery_claims_append_only_update
BEFORE UPDATE ON runtime_controller_recovery_claims
BEGIN
  SELECT RAISE(ABORT, 'runtime controller recovery claim journal is append-only');
END;

CREATE TRIGGER runtime_controller_recovery_claims_append_only_delete
BEFORE DELETE ON runtime_controller_recovery_claims
BEGIN
  SELECT RAISE(ABORT, 'runtime controller recovery claim journal is append-only');
END;

CREATE TRIGGER runtime_controller_empty_immutable
BEFORE UPDATE ON runtime_controllers
WHEN OLD.state = 'empty'
BEGIN
  SELECT RAISE(ABORT, 'empty runtime controller is immutable');
END;

CREATE TRIGGER runtime_controller_append_only
BEFORE DELETE ON runtime_controllers
BEGIN
  SELECT RAISE(ABORT, 'runtime controller journal is append-only');
END;

CREATE TRIGGER runtime_controller_requires_active_session
BEFORE INSERT ON runtime_controllers
WHEN NOT EXISTS (
  SELECT 1 FROM runtime_sessions
  WHERE session_id = NEW.session_id
    AND generation = NEW.generation
    AND state IN ('starting', 'running', 'cancelling')
)
BEGIN
  SELECT RAISE(ABORT, 'runtime controller requires an active session');
END;

CREATE TRIGGER runtime_session_terminal_requires_empty_controller
BEFORE UPDATE OF state ON runtime_sessions
WHEN NEW.state IN ('completed', 'failed', 'cancelled', 'interrupted')
  AND EXISTS (
    SELECT 1 FROM runtime_controllers
    WHERE session_id = NEW.session_id
      AND generation = NEW.generation
      AND state <> 'empty'
  )
BEGIN
  SELECT RAISE(ABORT, 'runtime terminal requires an empty controller');
END;
`;

export const RUNTIME_CONTROLLER_SCHEMA_V5_CHECKSUM = sha256(
  RUNTIME_CONTROLLER_SCHEMA_V5_SQL,
);

export const RUNTIME_CONTROLLER_SCHEMA_V5_REQUIRED_OBJECTS = Object.freeze([
  "runtime_sessions_identity_unique",
  "runtime_controllers",
  "runtime_controller_recovery_claims",
  "runtime_controller_recovery_claims_owner_idx",
  "runtime_controllers_state_idx",
  "runtime_controllers_owner_idx",
  "runtime_controllers_recovery_idx",
  "runtime_controller_binding_immutable",
  "runtime_controller_state_monotonic",
  "runtime_controller_version_cas",
  "runtime_controller_recovery_claim_monotonic",
  "runtime_controller_recovery_claim_journal",
  "runtime_controller_recovery_claims_append_only_update",
  "runtime_controller_recovery_claims_append_only_delete",
  "runtime_controller_empty_immutable",
  "runtime_controller_append_only",
  "runtime_controller_requires_active_session",
  "runtime_session_terminal_requires_empty_controller",
] as const);
