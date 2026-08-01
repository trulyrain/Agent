import Database from "better-sqlite3";

import {
  projectRemoteDevice,
  projectRemoteSession,
  remoteCapabilitiesSchema,
  remoteDeviceSchema,
  remotePairingChallengeSchema,
  remoteSessionSchema,
  type PublicRemoteDevice,
  type PublicRemoteSession,
  type RemoteDevice,
  type RemoteOperation,
  type RemotePairingChallenge,
  type RemoteSession,
} from "../../core/remote-access";
import { canonicalJson } from "../canonical";
import {
  AgentHostConflictError,
  AgentHostIntegrityError,
} from "../errors";

const HASH = /^[a-f0-9]{64}$/u;
interface PairingRow {
  challenge_id: string;
  pairing_secret_hash: string;
  webauthn_challenge_hash: string;
  requested_display_name: string;
  requested_platform: RemotePairingChallenge["requestedPlatform"];
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
}

interface DeviceRow {
  device_id: string;
  display_name: string;
  platform: RemoteDevice["platform"];
  status: RemoteDevice["status"];
  auth_epoch: number;
  capabilities_json: string;
  credential_id_hash: string;
  public_key_cose: string;
  credential_algorithm: number;
  credential_sign_count: number;
  device_version: number;
  created_at: string;
  updated_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

interface SessionRow {
  session_id: string;
  device_id: string;
  auth_epoch: number;
  token_hash: string;
  csrf_secret_hash: string;
  status: RemoteSession["status"];
  capabilities_json: string;
  session_version: number;
  issued_at: string;
  last_seen_at: string;
  idle_expires_at: string;
  absolute_expires_at: string;
  rotated_from_session_id: string | null;
  revoked_at: string | null;
}

export interface RemoteAuthorizationSnapshot {
  device: RemoteDevice;
  session: RemoteSession;
  deviceVersion: number;
  sessionVersion: number;
}

export interface RemoteDeviceAdminRecord {
  device: PublicRemoteDevice;
  version: number;
}

export interface RemotePairingVerificationSnapshot {
  id: string;
  pairingSecretHash: string;
  webauthnChallengeHash: string;
  requestedDisplayName: string;
  requestedPlatform: RemotePairingChallenge["requestedPlatform"];
  expiresAt: string;
  consumed: boolean;
}

export class RemoteAccessJournalV9 {
  constructor(private readonly database: Database.Database) {}

  createPairing(challenge: RemotePairingChallenge): void {
    const parsed = remotePairingChallengeSchema.parse(challenge);
    try {
      this.database
        .prepare(
          `INSERT INTO remote_pairing_challenges_v9(
             challenge_id, pairing_secret_hash, webauthn_challenge_hash,
             requested_display_name, requested_platform, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          parsed.id,
          parsed.pairingSecretHash,
          parsed.webauthnChallengeHash,
          parsed.requestedDisplayName,
          parsed.requestedPlatform,
          parsed.createdAt,
          parsed.expiresAt,
        );
    } catch {
      throw new AgentHostConflictError(
        "The remote pairing challenge is already registered.",
      );
    }
  }

  completePairing(input: {
    challengeId: string;
    pairingSecretHash: string;
    webauthnChallengeVerified: boolean;
    device: RemoteDevice;
    timestamp: string;
    auditEventId: string;
    correlationHash: string;
  }): PublicRemoteDevice {
    assertHash(input.pairingSecretHash);
    assertHash(input.correlationHash);
    const device = remoteDeviceSchema.parse(input.device);
    const pairing = this.consumePairingForVerification(
      input.challengeId,
      input.timestamp,
    );
    if (
      !input.webauthnChallengeVerified ||
      pairing.pairingSecretHash !== input.pairingSecretHash ||
      Date.parse(pairing.expiresAt) <= Date.parse(input.timestamp) ||
      device.status !== "active" ||
      device.authEpoch !== 1 ||
      device.revokedAt
    ) {
      throw new AgentHostConflictError(
        "The remote pairing proof is invalid or expired.",
      );
    }
    return this.recordClaimedPairing({
      challengeId: input.challengeId,
      consumedAt: input.timestamp,
      device,
      timestamp: input.timestamp,
      auditEventId: input.auditEventId,
      correlationHash: input.correlationHash,
    });
  }

  consumePairingForVerification(
    challengeId: string,
    timestamp: string,
  ): RemotePairingVerificationSnapshot {
    return this.database.transaction(() => {
      const pairing = this.pairing(challengeId);
      if (pairing.consumed_at) {
        throw new AgentHostConflictError(
          "The remote pairing challenge was already consumed.",
        );
      }
      const consumed = this.database
        .prepare(
          `UPDATE remote_pairing_challenges_v9 SET consumed_at = ?
           WHERE challenge_id = ? AND consumed_at IS NULL`,
        )
        .run(timestamp, challengeId);
      if (consumed.changes !== 1) {
        throw new AgentHostConflictError(
          "The remote pairing challenge was already consumed.",
        );
      }
      return pairingSnapshot(pairing, true);
    }).immediate();
  }

  recordClaimedPairing(input: {
    challengeId: string;
    consumedAt: string;
    device: RemoteDevice;
    timestamp: string;
    auditEventId: string;
    correlationHash: string;
  }): PublicRemoteDevice {
    assertHash(input.correlationHash);
    const device = remoteDeviceSchema.parse(input.device);
    return this.database.transaction(() => {
      const pairing = this.pairing(input.challengeId);
      if (
        pairing.consumed_at !== input.consumedAt ||
        Date.parse(pairing.expires_at) <= Date.parse(input.timestamp) ||
        pairing.requested_display_name !== device.displayName ||
        pairing.requested_platform !== device.platform
      ) {
        throw new AgentHostConflictError(
          "The claimed remote pairing challenge is invalid or expired.",
        );
      }
      this.database
        .prepare(
          `INSERT INTO remote_devices_v9(
             device_id, display_name, platform, status, auth_epoch,
             capabilities_json, credential_id_hash, public_key_cose,
             credential_algorithm, credential_sign_count,
             created_at, updated_at
           ) VALUES (?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          device.id,
          device.displayName,
          device.platform,
          canonicalJson(device.capabilities),
          device.credential.credentialIdHash,
          device.credential.publicKeyCose,
          device.credential.algorithm,
          device.credential.signCount,
          device.createdAt,
          input.timestamp,
        );
      this.audit({
        eventId: input.auditEventId,
        deviceId: device.id,
        operation: "pairing.complete",
        decision: "recorded",
        reasonCode: "paired",
        correlationHash: input.correlationHash,
        timestamp: input.timestamp,
      });
      return projectRemoteDevice(device);
    }).immediate();
  }

  issueSession(input: {
    session: RemoteSession;
    auditEventId: string;
    correlationHash: string;
  }): PublicRemoteSession {
    assertHash(input.correlationHash);
    const session = remoteSessionSchema.parse(input.session);
    if (session.status !== "active" || session.revokedAt) {
      throw new AgentHostConflictError(
        "Only an active remote session can be issued.",
      );
    }
    return this.database.transaction(() => {
      const device = this.device(session.deviceId);
      const deviceCapabilities = parseCapabilities(
        device.capabilities_json,
      );
      if (
        device.status !== "active" ||
        device.auth_epoch !== session.authEpoch ||
        session.capabilities.some(
          (capability) => !deviceCapabilities.includes(capability),
        )
      ) {
        throw new AgentHostConflictError(
          "The remote session exceeds the active device grant.",
        );
      }
      this.insertSession(session);
      this.audit({
        eventId: input.auditEventId,
        deviceId: session.deviceId,
        sessionId: session.id,
        operation: "session.issue",
        decision: "recorded",
        reasonCode: "issued",
        correlationHash: input.correlationHash,
        timestamp: session.issuedAt,
      });
      return projectRemoteSession(session);
    }).immediate();
  }

  issueSessionAfterAssertion(input: {
    deviceId: string;
    expectedDeviceVersion: number;
    expectedSignCount: number;
    nextSignCount: number;
    session: RemoteSession;
    timestamp: string;
    auditEventId: string;
    correlationHash: string;
  }): {
    device: PublicRemoteDevice;
    deviceVersion: number;
    session: PublicRemoteSession;
  } {
    assertHash(input.correlationHash);
    const session = remoteSessionSchema.parse(input.session);
    return this.database.transaction(() => {
      const current = this.device(input.deviceId);
      if (
        current.status !== "active" ||
        current.device_version !== input.expectedDeviceVersion ||
        current.credential_sign_count !== input.expectedSignCount ||
        session.deviceId !== current.device_id ||
        session.authEpoch !== current.auth_epoch ||
        session.status !== "active" ||
        session.capabilities.some(
          (capability) =>
            !parseCapabilities(current.capabilities_json).includes(capability),
        )
      ) {
        throw new AgentHostConflictError(
          "The remote assertion lost its device fence.",
        );
      }
      const changed = this.database
        .prepare(
          `UPDATE remote_devices_v9
           SET credential_sign_count = ?, last_seen_at = ?, updated_at = ?,
               device_version = device_version + 1
           WHERE device_id = ? AND device_version = ?
             AND credential_sign_count = ? AND status = 'active'`,
        )
        .run(
          input.nextSignCount,
          input.timestamp,
          input.timestamp,
          input.deviceId,
          input.expectedDeviceVersion,
          input.expectedSignCount,
        );
      if (changed.changes !== 1) {
        throw new AgentHostConflictError(
          "The remote assertion lost its durable counter fence.",
        );
      }
      this.insertSession(session);
      this.audit({
        eventId: input.auditEventId,
        deviceId: input.deviceId,
        sessionId: session.id,
        operation: "session.issue",
        decision: "recorded",
        reasonCode: "webauthn_assertion_verified",
        correlationHash: input.correlationHash,
        timestamp: input.timestamp,
      });
      const updated = this.device(input.deviceId);
      return {
        device: projectRemoteDevice(this.mapDevice(updated)),
        deviceVersion: updated.device_version,
        session: projectRemoteSession(session),
      };
    }).immediate();
  }

  touchAuthorizedSession(input: {
    deviceId: string;
    sessionId: string;
    expectedDeviceVersion: number;
    expectedSessionVersion: number;
    timestamp: string;
    idleExpiresAt: string;
    operation: RemoteOperation;
    auditEventId: string;
    correlationHash: string;
  }): void {
    assertHash(input.correlationHash);
    this.database.transaction(() => {
      const device = this.database
        .prepare(
          `UPDATE remote_devices_v9
           SET last_seen_at = ?, updated_at = ?, device_version = device_version + 1
           WHERE device_id = ? AND device_version = ? AND status = 'active'`,
        )
        .run(
          input.timestamp,
          input.timestamp,
          input.deviceId,
          input.expectedDeviceVersion,
        );
      const session = this.database
        .prepare(
          `UPDATE remote_sessions_v9
           SET last_seen_at = ?, idle_expires_at = ?,
               session_version = session_version + 1
           WHERE session_id = ? AND device_id = ?
             AND session_version = ? AND status = 'active'`,
        )
        .run(
          input.timestamp,
          input.idleExpiresAt,
          input.sessionId,
          input.deviceId,
          input.expectedSessionVersion,
        );
      if (device.changes !== 1 || session.changes !== 1) {
        throw new AgentHostConflictError(
          "The remote authorization activity fence was lost.",
        );
      }
      this.audit({
        eventId: input.auditEventId,
        deviceId: input.deviceId,
        sessionId: input.sessionId,
        operation: input.operation,
        decision: "allowed",
        reasonCode: "policy_allowed",
        correlationHash: input.correlationHash,
        timestamp: input.timestamp,
      });
    }).immediate();
  }

  recordAuthorizationDenial(input: {
    deviceId: string;
    sessionId: string;
    operation: RemoteOperation;
    reasonCode: string;
    timestamp: string;
    auditEventId: string;
    correlationHash: string;
  }): void {
    assertHash(input.correlationHash);
    this.audit({
      eventId: input.auditEventId,
      deviceId: input.deviceId,
      sessionId: input.sessionId,
      operation: input.operation,
      decision: "denied",
      reasonCode: input.reasonCode,
      correlationHash: input.correlationHash,
      timestamp: input.timestamp,
    });
  }

  rotateSession(input: {
    currentSessionId: string;
    expectedVersion: number;
    nextSession: RemoteSession;
    timestamp: string;
    auditEventId: string;
    correlationHash: string;
  }): PublicRemoteSession {
    assertHash(input.correlationHash);
    const next = remoteSessionSchema.parse(input.nextSession);
    return this.database.transaction(() => {
      const current = this.session(input.currentSessionId);
      if (
        current.status !== "active" ||
        current.session_version !== input.expectedVersion ||
        next.status !== "active" ||
        next.deviceId !== current.device_id ||
        next.authEpoch !== current.auth_epoch ||
        next.rotatedFromSessionId !== current.session_id ||
        next.capabilities.some(
          (capability) =>
            !parseCapabilities(current.capabilities_json).includes(capability),
        )
      ) {
        throw new AgentHostConflictError(
          "The remote session rotation fence is invalid.",
        );
      }
      const changed = this.database
        .prepare(
          `UPDATE remote_sessions_v9
           SET status = 'rotated', revoked_at = ?,
               session_version = session_version + 1
           WHERE session_id = ? AND session_version = ? AND status = 'active'`,
        )
        .run(
          input.timestamp,
          input.currentSessionId,
          input.expectedVersion,
        );
      if (changed.changes !== 1) {
        throw new AgentHostConflictError(
          "The remote session rotation lost its version fence.",
        );
      }
      this.insertSession(next);
      this.audit({
        eventId: input.auditEventId,
        deviceId: next.deviceId,
        sessionId: next.id,
        operation: "session.rotate",
        decision: "recorded",
        reasonCode: "rotated",
        correlationHash: input.correlationHash,
        timestamp: input.timestamp,
      });
      return projectRemoteSession(next);
    }).immediate();
  }

  revokeDevice(input: {
    deviceId: string;
    expectedVersion: number;
    timestamp: string;
    auditEventId: string;
    correlationHash: string;
  }): PublicRemoteDevice {
    assertHash(input.correlationHash);
    return this.database.transaction(() => {
      const current = this.device(input.deviceId);
      if (
        current.status !== "active" ||
        current.device_version !== input.expectedVersion
      ) {
        throw new AgentHostConflictError(
          "The remote device revoke fence is invalid.",
        );
      }
      const changed = this.database
        .prepare(
          `UPDATE remote_devices_v9
           SET status = 'revoked', auth_epoch = auth_epoch + 1,
               revoked_at = ?, updated_at = ?,
               device_version = device_version + 1
           WHERE device_id = ? AND device_version = ? AND status = 'active'`,
        )
        .run(
          input.timestamp,
          input.timestamp,
          input.deviceId,
          input.expectedVersion,
        );
      if (changed.changes !== 1) {
        throw new AgentHostConflictError(
          "The remote device revoke lost its version fence.",
        );
      }
      this.database
        .prepare(
          `UPDATE remote_sessions_v9
           SET status = 'revoked', revoked_at = ?,
               session_version = session_version + 1
           WHERE device_id = ? AND status = 'active'`,
        )
        .run(input.timestamp, input.deviceId);
      this.audit({
        eventId: input.auditEventId,
        deviceId: input.deviceId,
        operation: "device.revoke",
        decision: "recorded",
        reasonCode: "incident_or_user_revoke",
        correlationHash: input.correlationHash,
        timestamp: input.timestamp,
      });
      return projectRemoteDevice(this.mapDevice(this.device(input.deviceId)));
    }).immediate();
  }

  byTokenHash(tokenHash: string): RemoteAuthorizationSnapshot | undefined {
    assertHash(tokenHash);
    const session = this.database
      .prepare(
        `SELECT * FROM remote_sessions_v9 WHERE token_hash = ?`,
      )
      .get(tokenHash) as SessionRow | undefined;
    if (!session) return undefined;
    const device = this.device(session.device_id);
    return {
      device: this.mapDevice(device),
      session: this.mapSession(session),
      deviceVersion: device.device_version,
      sessionVersion: session.session_version,
    };
  }

  pairingForVerification(
    challengeId: string,
  ): RemotePairingVerificationSnapshot {
    const row = this.pairing(challengeId);
    return pairingSnapshot(row, row.consumed_at !== null);
  }

  deviceForAuthentication(deviceId: string): {
    device: RemoteDevice;
    version: number;
  } {
    const row = this.device(deviceId);
    return {
      device: this.mapDevice(row),
      version: row.device_version,
    };
  }

  listDevices(): PublicRemoteDevice[] {
    return (
      this.database
        .prepare(
          `SELECT * FROM remote_devices_v9
           ORDER BY created_at ASC, device_id ASC`,
        )
        .all() as DeviceRow[]
    ).map((row) => projectRemoteDevice(this.mapDevice(row)));
  }

  listDeviceInventory(): RemoteDeviceAdminRecord[] {
    return (
      this.database
        .prepare(
          `SELECT * FROM remote_devices_v9
           ORDER BY created_at ASC, device_id ASC`,
        )
        .all() as DeviceRow[]
    ).map((row) => ({
      device: projectRemoteDevice(this.mapDevice(row)),
      version: row.device_version,
    }));
  }

  listSessions(deviceId: string): PublicRemoteSession[] {
    return (
      this.database
        .prepare(
          `SELECT * FROM remote_sessions_v9
           WHERE device_id = ?
           ORDER BY issued_at DESC, session_id ASC`,
        )
        .all(deviceId) as SessionRow[]
    ).map((row) => projectRemoteSession(this.mapSession(row)));
  }

  private insertSession(session: RemoteSession): void {
    this.database
      .prepare(
        `INSERT INTO remote_sessions_v9(
           session_id, device_id, auth_epoch, token_hash, csrf_secret_hash,
           status, capabilities_json, issued_at, last_seen_at,
           idle_expires_at, absolute_expires_at, rotated_from_session_id
         ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.deviceId,
        session.authEpoch,
        session.tokenHash,
        session.csrfSecretHash,
        canonicalJson(session.capabilities),
        session.issuedAt,
        session.lastSeenAt,
        session.idleExpiresAt,
        session.absoluteExpiresAt,
        session.rotatedFromSessionId ?? null,
      );
  }

  private audit(input: {
    eventId: string;
    deviceId?: string;
    sessionId?: string;
    operation: string;
    decision: "allowed" | "denied" | "recorded";
    reasonCode: string;
    correlationHash: string;
    timestamp: string;
  }): void {
    assertHash(input.correlationHash);
    this.database
      .prepare(
        `INSERT INTO remote_security_audit_v9(
           event_id, device_id, session_id, operation, decision,
           reason_code, correlation_hash, occurred_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.eventId,
        input.deviceId ?? null,
        input.sessionId ?? null,
        input.operation,
        input.decision,
        input.reasonCode,
        input.correlationHash,
        input.timestamp,
      );
  }

  private pairing(challengeId: string): PairingRow {
    const row = this.database
      .prepare(
        `SELECT * FROM remote_pairing_challenges_v9
         WHERE challenge_id = ?`,
      )
      .get(challengeId) as PairingRow | undefined;
    if (!row) {
      throw new AgentHostConflictError(
        "The remote pairing challenge is unavailable.",
      );
    }
    return row;
  }

  private device(deviceId: string): DeviceRow {
    const row = this.database
      .prepare("SELECT * FROM remote_devices_v9 WHERE device_id = ?")
      .get(deviceId) as DeviceRow | undefined;
    if (!row) {
      throw new AgentHostConflictError("The remote device is unavailable.");
    }
    return row;
  }

  private session(sessionId: string): SessionRow {
    const row = this.database
      .prepare("SELECT * FROM remote_sessions_v9 WHERE session_id = ?")
      .get(sessionId) as SessionRow | undefined;
    if (!row) {
      throw new AgentHostConflictError("The remote session is unavailable.");
    }
    return row;
  }

  private mapDevice(row: DeviceRow): RemoteDevice {
    try {
      return remoteDeviceSchema.parse({
        schemaVersion: 1,
        id: row.device_id,
        displayName: row.display_name,
        platform: row.platform,
        status: row.status,
        authEpoch: row.auth_epoch,
        capabilities: parseCapabilities(row.capabilities_json),
        credential: {
          credentialIdHash: row.credential_id_hash,
          publicKeyCose: row.public_key_cose,
          algorithm: row.credential_algorithm,
          signCount: row.credential_sign_count,
        },
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at ?? undefined,
        revokedAt: row.revoked_at ?? undefined,
      });
    } catch {
      throw new AgentHostIntegrityError(
        "A durable remote device record is invalid.",
      );
    }
  }

  private mapSession(row: SessionRow): RemoteSession {
    try {
      return remoteSessionSchema.parse({
        schemaVersion: 1,
        id: row.session_id,
        deviceId: row.device_id,
        authEpoch: row.auth_epoch,
        tokenHash: row.token_hash,
        csrfSecretHash: row.csrf_secret_hash,
        status: row.status,
        capabilities: parseCapabilities(row.capabilities_json),
        issuedAt: row.issued_at,
        lastSeenAt: row.last_seen_at,
        idleExpiresAt: row.idle_expires_at,
        absoluteExpiresAt: row.absolute_expires_at,
        rotatedFromSessionId: row.rotated_from_session_id ?? undefined,
        revokedAt: row.revoked_at ?? undefined,
      });
    } catch {
      throw new AgentHostIntegrityError(
        "A durable remote session record is invalid.",
      );
    }
  }
}

function parseCapabilities(value: string) {
  try {
    return remoteCapabilitiesSchema.parse(JSON.parse(value));
  } catch {
    throw new AgentHostIntegrityError(
      "A durable remote capability snapshot is invalid.",
    );
  }
}

function pairingSnapshot(
  row: PairingRow,
  consumed: boolean,
): RemotePairingVerificationSnapshot {
  return {
    id: row.challenge_id,
    pairingSecretHash: row.pairing_secret_hash,
    webauthnChallengeHash: row.webauthn_challenge_hash,
    requestedDisplayName: row.requested_display_name,
    requestedPlatform: row.requested_platform,
    expiresAt: row.expires_at,
    consumed,
  };
}

function assertHash(value: string) {
  if (!HASH.test(value)) {
    throw new AgentHostConflictError("A required remote hash is invalid.");
  }
}
