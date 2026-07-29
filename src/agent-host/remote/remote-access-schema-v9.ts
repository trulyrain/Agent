import { sha256 } from "../canonical";

/**
 * Detached AC-07 candidate. It must pass offline migration/rollback and
 * revocation acceptance before AGENT_HOST_SCHEMA_VERSION is promoted to 9.
 */
export const REMOTE_ACCESS_SCHEMA_V9_SQL = `
CREATE TABLE remote_pairing_challenges_v9 (
  record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version = 1),
  challenge_id TEXT PRIMARY KEY CHECK(length(challenge_id) = 36),
  pairing_secret_hash TEXT NOT NULL UNIQUE CHECK(
    length(pairing_secret_hash) = 64 AND pairing_secret_hash NOT GLOB '*[^0-9a-f]*'
  ),
  webauthn_challenge_hash TEXT NOT NULL UNIQUE CHECK(
    length(webauthn_challenge_hash) = 64 AND webauthn_challenge_hash NOT GLOB '*[^0-9a-f]*'
  ),
  requested_display_name TEXT NOT NULL CHECK(length(requested_display_name) BETWEEN 1 AND 80),
  requested_platform TEXT NOT NULL CHECK(requested_platform IN ('ios', 'android', 'desktop', 'unknown')),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  expires_at TEXT NOT NULL CHECK(length(expires_at) BETWEEN 20 AND 40),
  consumed_at TEXT CHECK(consumed_at IS NULL OR length(consumed_at) BETWEEN 20 AND 40),
  CHECK(expires_at > created_at)
);

CREATE TRIGGER remote_pairing_binding_immutable_v9
BEFORE UPDATE OF challenge_id, pairing_secret_hash, webauthn_challenge_hash,
  requested_display_name, requested_platform, created_at, expires_at
ON remote_pairing_challenges_v9
BEGIN
  SELECT RAISE(ABORT, 'remote pairing binding is immutable');
END;

CREATE TRIGGER remote_pairing_consumption_monotonic_v9
BEFORE UPDATE OF consumed_at ON remote_pairing_challenges_v9
WHEN OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'remote pairing challenge is one-shot');
END;

CREATE TRIGGER remote_pairing_delete_forbidden_v9
BEFORE DELETE ON remote_pairing_challenges_v9
BEGIN
  SELECT RAISE(ABORT, 'remote pairing challenges are append-only');
END;

CREATE TABLE remote_devices_v9 (
  record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version = 1),
  device_id TEXT PRIMARY KEY CHECK(length(device_id) = 36),
  display_name TEXT NOT NULL CHECK(length(display_name) BETWEEN 1 AND 80),
  platform TEXT NOT NULL CHECK(platform IN ('ios', 'android', 'desktop', 'unknown')),
  status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
  auth_epoch INTEGER NOT NULL DEFAULT 1 CHECK(auth_epoch > 0),
  capabilities_json TEXT NOT NULL CHECK(length(capabilities_json) BETWEEN 2 AND 2048),
  credential_id_hash TEXT NOT NULL UNIQUE CHECK(
    length(credential_id_hash) = 64 AND credential_id_hash NOT GLOB '*[^0-9a-f]*'
  ),
  public_key_cose TEXT NOT NULL CHECK(length(public_key_cose) BETWEEN 1 AND 8192),
  credential_algorithm INTEGER NOT NULL,
  credential_sign_count INTEGER NOT NULL DEFAULT 0 CHECK(credential_sign_count >= 0),
  device_version INTEGER NOT NULL DEFAULT 1 CHECK(device_version > 0),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 40),
  last_seen_at TEXT CHECK(last_seen_at IS NULL OR length(last_seen_at) BETWEEN 20 AND 40),
  revoked_at TEXT CHECK(revoked_at IS NULL OR length(revoked_at) BETWEEN 20 AND 40),
  CHECK(
    (status = 'active' AND revoked_at IS NULL) OR
    (status = 'revoked' AND revoked_at IS NOT NULL)
  )
);

CREATE TRIGGER remote_device_binding_immutable_v9
BEFORE UPDATE OF device_id, credential_id_hash, public_key_cose,
  credential_algorithm, created_at
ON remote_devices_v9
BEGIN
  SELECT RAISE(ABORT, 'remote device credential binding is immutable');
END;

CREATE TRIGGER remote_device_state_monotonic_v9
BEFORE UPDATE OF status ON remote_devices_v9
WHEN NOT (OLD.status = NEW.status OR (OLD.status = 'active' AND NEW.status = 'revoked'))
BEGIN
  SELECT RAISE(ABORT, 'remote device state regression');
END;

CREATE TRIGGER remote_device_epoch_monotonic_v9
BEFORE UPDATE OF auth_epoch ON remote_devices_v9
WHEN NOT (
  OLD.auth_epoch = NEW.auth_epoch OR
  (OLD.status = 'active' AND NEW.status = 'revoked' AND NEW.auth_epoch = OLD.auth_epoch + 1)
)
BEGIN
  SELECT RAISE(ABORT, 'remote device auth epoch is invalid');
END;

CREATE TRIGGER remote_device_delete_forbidden_v9
BEFORE DELETE ON remote_devices_v9
BEGIN
  SELECT RAISE(ABORT, 'remote devices are append-only');
END;

CREATE TABLE remote_sessions_v9 (
  record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version = 1),
  session_id TEXT PRIMARY KEY CHECK(length(session_id) = 36),
  device_id TEXT NOT NULL REFERENCES remote_devices_v9(device_id),
  auth_epoch INTEGER NOT NULL CHECK(auth_epoch > 0),
  token_hash TEXT NOT NULL UNIQUE CHECK(
    length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'
  ),
  csrf_secret_hash TEXT NOT NULL CHECK(
    length(csrf_secret_hash) = 64 AND csrf_secret_hash NOT GLOB '*[^0-9a-f]*'
  ),
  status TEXT NOT NULL CHECK(status IN ('active', 'rotated', 'revoked', 'expired')),
  capabilities_json TEXT NOT NULL CHECK(length(capabilities_json) BETWEEN 2 AND 2048),
  session_version INTEGER NOT NULL DEFAULT 1 CHECK(session_version > 0),
  issued_at TEXT NOT NULL CHECK(length(issued_at) BETWEEN 20 AND 40),
  last_seen_at TEXT NOT NULL CHECK(length(last_seen_at) BETWEEN 20 AND 40),
  idle_expires_at TEXT NOT NULL CHECK(length(idle_expires_at) BETWEEN 20 AND 40),
  absolute_expires_at TEXT NOT NULL CHECK(length(absolute_expires_at) BETWEEN 20 AND 40),
  rotated_from_session_id TEXT REFERENCES remote_sessions_v9(session_id),
  revoked_at TEXT CHECK(revoked_at IS NULL OR length(revoked_at) BETWEEN 20 AND 40),
  CHECK(last_seen_at >= issued_at),
  CHECK(idle_expires_at > last_seen_at),
  CHECK(absolute_expires_at > issued_at),
  CHECK(idle_expires_at <= absolute_expires_at),
  CHECK(
    (status = 'active' AND revoked_at IS NULL) OR
    (status IN ('rotated', 'revoked', 'expired') AND revoked_at IS NOT NULL)
  )
);

CREATE INDEX remote_sessions_device_state_v9
ON remote_sessions_v9(device_id, status, absolute_expires_at);

CREATE TRIGGER remote_session_binding_immutable_v9
BEFORE UPDATE OF session_id, device_id, auth_epoch, token_hash,
  csrf_secret_hash, issued_at, absolute_expires_at, rotated_from_session_id
ON remote_sessions_v9
BEGIN
  SELECT RAISE(ABORT, 'remote session binding is immutable');
END;

CREATE TRIGGER remote_session_state_monotonic_v9
BEFORE UPDATE OF status ON remote_sessions_v9
WHEN NOT (
  OLD.status = NEW.status OR
  (OLD.status = 'active' AND NEW.status IN ('rotated', 'revoked', 'expired'))
)
BEGIN
  SELECT RAISE(ABORT, 'remote session state regression');
END;

CREATE TRIGGER remote_session_delete_forbidden_v9
BEFORE DELETE ON remote_sessions_v9
BEGIN
  SELECT RAISE(ABORT, 'remote sessions are append-only');
END;

CREATE TABLE remote_security_audit_v9 (
  record_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(record_schema_version = 1),
  event_id TEXT PRIMARY KEY CHECK(length(event_id) = 36),
  device_id TEXT CHECK(device_id IS NULL OR length(device_id) = 36),
  session_id TEXT CHECK(session_id IS NULL OR length(session_id) = 36),
  operation TEXT NOT NULL CHECK(length(operation) BETWEEN 1 AND 80),
  decision TEXT NOT NULL CHECK(decision IN ('allowed', 'denied', 'recorded')),
  reason_code TEXT NOT NULL CHECK(length(reason_code) BETWEEN 1 AND 80),
  correlation_hash TEXT NOT NULL CHECK(
    length(correlation_hash) = 64 AND correlation_hash NOT GLOB '*[^0-9a-f]*'
  ),
  occurred_at TEXT NOT NULL CHECK(length(occurred_at) BETWEEN 20 AND 40)
);

CREATE INDEX remote_security_audit_device_time_v9
ON remote_security_audit_v9(device_id, occurred_at);

CREATE TRIGGER remote_security_audit_update_forbidden_v9
BEFORE UPDATE ON remote_security_audit_v9
BEGIN
  SELECT RAISE(ABORT, 'remote security audit is immutable');
END;

CREATE TRIGGER remote_security_audit_delete_forbidden_v9
BEFORE DELETE ON remote_security_audit_v9
BEGIN
  SELECT RAISE(ABORT, 'remote security audit is append-only');
END;
`;

export const REMOTE_ACCESS_SCHEMA_V9_CHECKSUM = sha256(
  REMOTE_ACCESS_SCHEMA_V9_SQL,
);

export const REMOTE_ACCESS_SCHEMA_V9_REQUIRED_OBJECTS = Object.freeze([
  "remote_pairing_challenges_v9",
  "remote_pairing_consumption_monotonic_v9",
  "remote_devices_v9",
  "remote_device_state_monotonic_v9",
  "remote_device_epoch_monotonic_v9",
  "remote_sessions_v9",
  "remote_session_state_monotonic_v9",
  "remote_security_audit_v9",
  "remote_security_audit_update_forbidden_v9",
] as const);
