import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

import {
  REMOTE_PAIRING_TIMEOUT_MS,
  REMOTE_SESSION_ABSOLUTE_TIMEOUT_MS,
  REMOTE_SESSION_IDLE_TIMEOUT_MS,
  authorizeRemoteOperation,
  projectRemoteDevice,
  projectRemoteSession,
  type RemoteCapability,
  type RemoteOperation,
  type RemoteSession,
} from "../../core/remote-access";
import { canonicalJson, sha256 } from "../canonical";
import type { AgentHostDatabase } from "../database";
import { AgentHostConflictError } from "../errors";
import {
  type RemoteAuthenticationBeginParams,
  type RemoteAuthenticationCompleteParams,
  type RemotePairingBeginParams,
  type RemotePairingCompleteParams,
} from "./remote-auth-protocol";
import {
  decodeBase64Url,
  encodeBase64Url,
  verifyWebAuthnAssertion,
  verifyWebAuthnRegistration,
  webAuthnChallengeHash,
} from "./webauthn-es256";

const LOOPBACK_RP_IDS = new Set(["localhost", "127.0.0.1"]);
const DEFAULT_CAPABILITIES: readonly RemoteCapability[] = Object.freeze([
  "inbox:read",
  "runs:read",
  "agents:read",
  "artifacts:read",
  "diff:read",
  "question:respond",
  "approval:r1",
]);

interface AuthenticationChallenge {
  deviceId: string;
  challengeHash: string;
  origin: string;
  rpId: string;
  expiresAt: number;
}

interface PairingBinding {
  origin: string;
  rpId: string;
  expiresAt: number;
}

export class RemoteAuthRuntime {
  private readonly pairingBindings = new Map<string, PairingBinding>();
  private readonly authenticationChallenges =
    new Map<string, AuthenticationChallenge>();

  constructor(
    private readonly database: AgentHostDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  beginPairing(input: RemotePairingBeginParams) {
    assertLoopbackRpBinding(input.origin, input.rpId);
    this.purgeExpiredChallenges();
    const createdAtMs = this.now();
    const createdAt = new Date(createdAtMs).toISOString();
    const expiresAt = new Date(
      createdAtMs + REMOTE_PAIRING_TIMEOUT_MS,
    ).toISOString();
    const challengeId = randomUUID();
    const pairingSecret = randomSecret();
    const challenge = randomSecret();
    this.database.remoteAccessJournalV9().createPairing({
      schemaVersion: 1,
      id: challengeId,
      pairingSecretHash: secretHash(pairingSecret),
      webauthnChallengeHash: webAuthnChallengeHash(challenge),
      requestedDisplayName: input.displayName,
      requestedPlatform: input.platform,
      createdAt,
      expiresAt,
    });
    this.pairingBindings.set(challengeId, {
      origin: input.origin,
      rpId: input.rpId,
      expiresAt: Date.parse(expiresAt),
    });
    return {
      challengeId,
      pairingSecret,
      challenge,
      userId: randomSecret(),
      rpId: input.rpId,
      expiresAt,
    };
  }

  completePairing(input: RemotePairingCompleteParams) {
    assertLoopbackRpBinding(input.origin, input.rpId);
    const now = new Date(this.now()).toISOString();
    const journal = this.database.remoteAccessJournalV9();
    const pairing = journal.consumePairingForVerification(
      input.challengeId,
      now,
    );
    const binding = this.pairingBindings.get(input.challengeId);
    this.pairingBindings.delete(input.challengeId);
    if (
      !binding ||
      binding.origin !== input.origin ||
      binding.rpId !== input.rpId ||
      binding.expiresAt <= this.now() ||
      Date.parse(pairing.expiresAt) <= Date.parse(now) ||
      !hashesEqual(pairing.pairingSecretHash, secretHash(input.pairingSecret))
    ) {
      throw new AgentHostConflictError(
        "The remote pairing challenge is invalid or expired.",
      );
    }
    const credential = verifyWebAuthnRegistration({
      expectedChallengeHash: pairing.webauthnChallengeHash,
      expectedOrigin: input.origin,
      expectedRpId: input.rpId,
      credentialId: input.credentialId,
      clientDataJson: input.clientDataJson,
      authenticatorData: input.authenticatorData,
    });
    const deviceId = randomUUID();
    const device = journal.recordClaimedPairing({
      challengeId: input.challengeId,
      consumedAt: now,
      device: {
        schemaVersion: 1,
        id: deviceId,
        displayName: pairing.requestedDisplayName,
        platform: pairing.requestedPlatform,
        status: "active",
        authEpoch: 1,
        capabilities: [...DEFAULT_CAPABILITIES],
        credential,
        createdAt: now,
      },
      timestamp: now,
      auditEventId: randomUUID(),
      correlationHash: sha256(
        canonicalJson({
          operation: "pairing.complete",
          challengeId: input.challengeId,
          deviceId,
          credentialIdHash: credential.credentialIdHash,
        }),
      ),
    });
    return { device };
  }

  beginAuthentication(input: RemoteAuthenticationBeginParams) {
    assertLoopbackRpBinding(input.origin, input.rpId);
    const snapshot = this.database
      .remoteAccessJournalV9()
      .deviceForAuthentication(input.deviceId);
    if (snapshot.device.status !== "active") {
      throw new AgentHostConflictError(
        "The remote device is not active.",
      );
    }
    this.purgeExpiredChallenges();
    const challengeId = randomUUID();
    const challenge = randomSecret();
    const expiresAtMs = this.now() + REMOTE_PAIRING_TIMEOUT_MS;
    this.authenticationChallenges.set(challengeId, {
      deviceId: input.deviceId,
      challengeHash: webAuthnChallengeHash(challenge),
      origin: input.origin,
      rpId: input.rpId,
      expiresAt: expiresAtMs,
    });
    return {
      challengeId,
      challenge,
      rpId: input.rpId,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  completeAuthentication(input: RemoteAuthenticationCompleteParams) {
    assertLoopbackRpBinding(input.origin, input.rpId);
    const challenge = this.authenticationChallenges.get(input.challengeId);
    // Every verification attempt consumes the challenge, including a failed
    // assertion. This prevents online retries against the same proof.
    this.authenticationChallenges.delete(input.challengeId);
    if (
      !challenge ||
      challenge.expiresAt <= this.now() ||
      challenge.origin !== input.origin ||
      challenge.rpId !== input.rpId
    ) {
      throw new AgentHostConflictError(
        "The WebAuthn authentication challenge is invalid or expired.",
      );
    }
    const journal = this.database.remoteAccessJournalV9();
    const current = journal.deviceForAuthentication(challenge.deviceId);
    const verified = verifyWebAuthnAssertion({
      expectedChallengeHash: challenge.challengeHash,
      expectedOrigin: challenge.origin,
      expectedRpId: challenge.rpId,
      expectedCredentialIdHash:
        current.device.credential.credentialIdHash,
      publicKeyCose: current.device.credential.publicKeyCose,
      algorithm: current.device.credential.algorithm,
      previousSignCount: current.device.credential.signCount,
      credentialId: input.credentialId,
      clientDataJson: input.clientDataJson,
      authenticatorData: input.authenticatorData,
      signature: input.signature,
    });
    const issuedAtMs = this.now();
    const issuedAt = new Date(issuedAtMs).toISOString();
    const accessToken = randomSecret();
    const csrfToken = randomSecret();
    const session = activeSession({
      deviceId: current.device.id,
      authEpoch: current.device.authEpoch,
      capabilities: current.device.capabilities,
      accessToken,
      csrfToken,
      issuedAtMs,
    });
    const result = journal.issueSessionAfterAssertion({
      deviceId: current.device.id,
      expectedDeviceVersion: current.version,
      expectedSignCount: current.device.credential.signCount,
      nextSignCount: verified.signCount,
      session,
      timestamp: issuedAt,
      auditEventId: randomUUID(),
      correlationHash: sha256(
        canonicalJson({
          operation: "session.issue",
          deviceId: current.device.id,
          sessionId: session.id,
          challengeId: input.challengeId,
        }),
      ),
    });
    return {
      ...result,
      accessToken,
      csrfToken,
    };
  }

  inspectSession(input: { tokenHash: string; timestamp: string }) {
    const snapshot = this.database
      .remoteAccessJournalV9()
      .byTokenHash(input.tokenHash);
    if (!snapshot) {
      throw new AgentHostConflictError(
        "The remote session is unavailable.",
      );
    }
    assertActiveSnapshot(snapshot, input.timestamp);
    return {
      device: projectRemoteDevice(snapshot.device),
      deviceVersion: snapshot.deviceVersion,
      session: projectRemoteSession(snapshot.session),
      sessionVersion: snapshot.sessionVersion,
    };
  }

  rotateSession(input: {
    tokenHash: string;
    csrfSecretHash: string;
    timestamp: string;
  }) {
    const journal = this.database.remoteAccessJournalV9();
    const snapshot = journal.byTokenHash(input.tokenHash);
    if (
      !snapshot ||
      !hashesEqual(
        snapshot.session.csrfSecretHash,
        input.csrfSecretHash,
      )
    ) {
      throw new AgentHostConflictError(
        "The remote session proof is invalid.",
      );
    }
    assertActiveSnapshot(snapshot, input.timestamp);
    const issuedAtMs = Date.parse(input.timestamp);
    const accessToken = randomSecret();
    const csrfToken = randomSecret();
    const next = activeSession({
      deviceId: snapshot.device.id,
      authEpoch: snapshot.device.authEpoch,
      capabilities: snapshot.session.capabilities,
      accessToken,
      csrfToken,
      issuedAtMs,
      rotatedFromSessionId: snapshot.session.id,
      absoluteExpiresAt: snapshot.session.absoluteExpiresAt,
    });
    const session = journal.rotateSession({
      currentSessionId: snapshot.session.id,
      expectedVersion: snapshot.sessionVersion,
      nextSession: next,
      timestamp: input.timestamp,
      auditEventId: randomUUID(),
      correlationHash: sha256(
        canonicalJson({
          operation: "session.rotate",
          currentSessionId: snapshot.session.id,
          nextSessionId: next.id,
        }),
      ),
    });
    return { session, accessToken, csrfToken };
  }

  authorizeOperation(input: {
    tokenHash: string;
    csrfSecretHash?: string;
    operation: RemoteOperation;
    timestamp: string;
    transportClass: "loopback" | "private-tls";
    originVerified: boolean;
  }) {
    const journal = this.database.remoteAccessJournalV9();
    const snapshot = journal.byTokenHash(input.tokenHash);
    const decision = authorizeRemoteOperation({
      operation: input.operation,
      now: input.timestamp,
      ...(snapshot
        ? { device: snapshot.device, session: snapshot.session }
        : {}),
      tokenVerified: Boolean(snapshot),
      loopbackVerified: input.transportClass === "loopback",
      tlsVerified: input.transportClass === "private-tls",
      trustedPrivateNetwork: input.transportClass === "private-tls",
      originVerified: input.originVerified,
      csrfVerified: Boolean(
        snapshot &&
          input.csrfSecretHash &&
          hashesEqual(
            snapshot.session.csrfSecretHash,
            input.csrfSecretHash,
          ),
      ),
    });
    if (!snapshot) return { decision };
    const correlationHash = sha256(
      canonicalJson({
        operation: input.operation,
        deviceId: snapshot.device.id,
        sessionId: snapshot.session.id,
        timestamp: input.timestamp,
        decision: decision.allowed ? "allowed" : decision.reason,
      }),
    );
    if (!decision.allowed) {
      journal.recordAuthorizationDenial({
        deviceId: snapshot.device.id,
        sessionId: snapshot.session.id,
        operation: input.operation,
        reasonCode: decision.reason,
        timestamp: input.timestamp,
        auditEventId: randomUUID(),
        correlationHash,
      });
      return { decision };
    }
    const timestampMs = Date.parse(input.timestamp);
    const idleExpiresAt = new Date(
      Math.min(
        timestampMs + REMOTE_SESSION_IDLE_TIMEOUT_MS,
        Date.parse(snapshot.session.absoluteExpiresAt),
      ),
    ).toISOString();
    journal.touchAuthorizedSession({
      deviceId: snapshot.device.id,
      sessionId: snapshot.session.id,
      expectedDeviceVersion: snapshot.deviceVersion,
      expectedSessionVersion: snapshot.sessionVersion,
      timestamp: input.timestamp,
      idleExpiresAt,
      operation: input.operation,
      auditEventId: randomUUID(),
      correlationHash,
    });
    return { decision };
  }

  private purgeExpiredChallenges() {
    const now = this.now();
    for (const [id, challenge] of this.pairingBindings) {
      if (challenge.expiresAt <= now) {
        this.pairingBindings.delete(id);
      }
    }
    for (const [id, challenge] of this.authenticationChallenges) {
      if (challenge.expiresAt <= now) {
        this.authenticationChallenges.delete(id);
      }
    }
  }
}

function activeSession(input: {
  deviceId: string;
  authEpoch: number;
  capabilities: readonly RemoteCapability[];
  accessToken: string;
  csrfToken: string;
  issuedAtMs: number;
  rotatedFromSessionId?: string;
  absoluteExpiresAt?: string;
}): RemoteSession {
  const issuedAt = new Date(input.issuedAtMs).toISOString();
  const absoluteExpiresAt =
    input.absoluteExpiresAt ??
    new Date(
      input.issuedAtMs + REMOTE_SESSION_ABSOLUTE_TIMEOUT_MS,
    ).toISOString();
  const idleExpiresAt = new Date(
    Math.min(
      input.issuedAtMs + REMOTE_SESSION_IDLE_TIMEOUT_MS,
      Date.parse(absoluteExpiresAt),
    ),
  ).toISOString();
  return {
    schemaVersion: 1,
    id: randomUUID(),
    deviceId: input.deviceId,
    authEpoch: input.authEpoch,
    tokenHash: secretHash(input.accessToken),
    csrfSecretHash: secretHash(input.csrfToken),
    status: "active",
    capabilities: [...input.capabilities],
    issuedAt,
    lastSeenAt: issuedAt,
    idleExpiresAt,
    absoluteExpiresAt,
    ...(input.rotatedFromSessionId
      ? { rotatedFromSessionId: input.rotatedFromSessionId }
      : {}),
  };
}

function assertActiveSnapshot(
  snapshot: NonNullable<
    ReturnType<
      ReturnType<AgentHostDatabase["remoteAccessJournalV9"]>["byTokenHash"]
    >
  >,
  timestamp: string,
) {
  const now = Date.parse(timestamp);
  if (
    snapshot.device.status !== "active" ||
    snapshot.session.status !== "active" ||
    snapshot.device.id !== snapshot.session.deviceId ||
    snapshot.device.authEpoch !== snapshot.session.authEpoch ||
    !Number.isFinite(now) ||
    now >= Date.parse(snapshot.session.idleExpiresAt) ||
    now >= Date.parse(snapshot.session.absoluteExpiresAt)
  ) {
    throw new AgentHostConflictError(
      "The remote session is inactive or expired.",
    );
  }
}

function assertLoopbackRpBinding(origin: string, rpId: string) {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new AgentHostConflictError(
      "The WebAuthn origin is invalid.",
    );
  }
  if (
    parsed.origin !== origin ||
    parsed.protocol !== "http:" ||
    !LOOPBACK_RP_IDS.has(parsed.hostname.toLowerCase()) ||
    parsed.hostname.toLowerCase() !== rpId.toLowerCase() ||
    parsed.username ||
    parsed.password
  ) {
    throw new AgentHostConflictError(
      "Only an exact loopback WebAuthn RP binding is enabled.",
    );
  }
}

function randomSecret() {
  return encodeBase64Url(randomBytes(32));
}

function secretHash(value: string) {
  return createHash("sha256").update(decodeBase64Url(value)).digest("hex");
}

function hashesEqual(left: string, right: string) {
  return (
    left.length === right.length &&
    timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"))
  );
}
