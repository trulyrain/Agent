import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import {
  authorizeRemoteOperation,
  type RemoteDevice,
  type RemotePairingChallenge,
  type RemoteSession,
} from "../../core/remote-access";
import { RemoteAccessJournalV9 } from "./remote-access-journal-v9";
import { REMOTE_ACCESS_SCHEMA_V9_SQL } from "./remote-access-schema-v9";

const databases: Database.Database[] = [];
const NOW = "2026-07-29T08:00:00.000Z";
const DEVICE_ID = "10000000-0000-4000-8000-000000000001";
const SESSION_ID = "20000000-0000-4000-8000-000000000001";
const CHALLENGE_ID = "30000000-0000-4000-8000-000000000001";

afterEach(() => {
  while (databases.length) databases.pop()!.close();
});

describe("RemoteAccessJournalV9", () => {
  it("completes a one-shot pairing and exposes only redacted inventory", () => {
    const { journal } = fixture();
    journal.createPairing(pairing());
    const result = journal.completePairing({
      challengeId: CHALLENGE_ID,
      pairingSecretHash: "d".repeat(64),
      webauthnChallengeVerified: true,
      device: device(),
      timestamp: NOW,
      auditEventId: "40000000-0000-4000-8000-000000000001",
      correlationHash: "e".repeat(64),
    });
    expect(result).toMatchObject({ id: DEVICE_ID, status: "active" });
    expect(JSON.stringify(journal.listDevices())).not.toContain("credential");
    expect(JSON.stringify(journal.listDevices())).not.toContain("a".repeat(64));
    expect(() =>
      journal.completePairing({
        challengeId: CHALLENGE_ID,
        pairingSecretHash: "d".repeat(64),
        webauthnChallengeVerified: true,
        device: { ...device(), id: "10000000-0000-4000-8000-000000000002" },
        timestamp: NOW,
        auditEventId: "40000000-0000-4000-8000-000000000002",
        correlationHash: "f".repeat(64),
      }),
    ).toThrow(/consumed|invalid/);
  });

  it("consumes a pairing challenge on the first failed proof", () => {
    const { journal } = fixture();
    journal.createPairing(pairing());
    const attempt = (pairingSecretHash: string) =>
      journal.completePairing({
        challengeId: CHALLENGE_ID,
        pairingSecretHash,
        webauthnChallengeVerified: true,
        device: device(),
        timestamp: NOW,
        auditEventId: "40000000-0000-4000-8000-000000000009",
        correlationHash: "1".repeat(64),
      });
    expect(() => attempt("c".repeat(64))).toThrow(/invalid/);
    expect(() => attempt("d".repeat(64))).toThrow(/consumed/);
    expect(journal.listDevices()).toEqual([]);
  });

  it("issues and rotates a session without projecting bearer-equivalent hashes", () => {
    const { journal } = pairedFixture();
    const first = journal.issueSession({
      session: session(),
      auditEventId: "40000000-0000-4000-8000-000000000002",
      correlationHash: "f".repeat(64),
    });
    expect(JSON.stringify(first)).not.toContain("token");
    expect(JSON.stringify(first)).not.toContain("csrf");

    const next = session({
      id: "20000000-0000-4000-8000-000000000002",
      tokenHash: "1".repeat(64),
      csrfSecretHash: "2".repeat(64),
      rotatedFromSessionId: SESSION_ID,
    });
    journal.rotateSession({
      currentSessionId: SESSION_ID,
      expectedVersion: 1,
      nextSession: next,
      timestamp: NOW,
      auditEventId: "40000000-0000-4000-8000-000000000003",
      correlationHash: "3".repeat(64),
    });
    expect(journal.byTokenHash("b".repeat(64))?.session.status).toBe(
      "rotated",
    );
    expect(journal.byTokenHash("1".repeat(64))?.session.status).toBe(
      "active",
    );
  });

  it("revokes the device and every active session in one transaction", () => {
    const { database, journal } = pairedFixture();
    journal.issueSession({
      session: session(),
      auditEventId: "40000000-0000-4000-8000-000000000004",
      correlationHash: "4".repeat(64),
    });
    journal.issueSession({
      session: session({
        id: "20000000-0000-4000-8000-000000000002",
        tokenHash: "5".repeat(64),
        csrfSecretHash: "6".repeat(64),
      }),
      auditEventId: "40000000-0000-4000-8000-000000000005",
      correlationHash: "7".repeat(64),
    });
    const revoked = journal.revokeDevice({
      deviceId: DEVICE_ID,
      expectedVersion: 1,
      timestamp: NOW,
      auditEventId: "40000000-0000-4000-8000-000000000006",
      correlationHash: "8".repeat(64),
    });
    expect(revoked.status).toBe("revoked");
    expect(
      journal.listSessions(DEVICE_ID).map((item) => item.status),
    ).toEqual(["revoked", "revoked"]);
    const auditCount = database
      .prepare(
        `SELECT COUNT(*) AS count FROM remote_security_audit_v9
         WHERE operation = 'device.revoke'`,
      )
      .get() as { count: number };
    expect(auditCount.count).toBe(1);

    const snapshot = journal.byTokenHash("b".repeat(64))!;
    expect(
      authorizeRemoteOperation({
        operation: "inbox.read",
        now: NOW,
        device: snapshot.device,
        session: snapshot.session,
        tokenVerified: true,
        tlsVerified: true,
        trustedPrivateNetwork: true,
        originVerified: true,
        csrfVerified: false,
      }),
    ).toMatchObject({ allowed: false, reason: "device_revoked" });
  });

  it("rejects expired/replayed pairing and capability escalation", () => {
    const { journal } = fixture();
    journal.createPairing(
      pairing({
        createdAt: "2026-07-29T07:50:00.000Z",
        expiresAt: "2026-07-29T07:55:00.000Z",
      }),
    );
    expect(() =>
      journal.completePairing({
        challengeId: CHALLENGE_ID,
        pairingSecretHash: "d".repeat(64),
        webauthnChallengeVerified: true,
        device: device(),
        timestamp: NOW,
        auditEventId: "40000000-0000-4000-8000-000000000007",
        correlationHash: "9".repeat(64),
      }),
    ).toThrow(/expired/);

    const paired = pairedFixture().journal;
    expect(() =>
      paired.issueSession({
        session: session({
          capabilities: [...session().capabilities, "terminal:input"],
        }),
        auditEventId: "40000000-0000-4000-8000-000000000008",
        correlationHash: "0".repeat(64),
      }),
    ).toThrow(/grant/);
  });

  it("fails closed when a durable capability snapshot is corrupted", () => {
    const { database, journal } = pairedFixture();
    database
      .prepare(
        "UPDATE remote_devices_v9 SET capabilities_json = ? WHERE device_id = ?",
      )
      .run('["unknown-capability"]', DEVICE_ID);
    expect(() => journal.listDevices()).toThrow(/invalid/);
  });
});

function fixture() {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  database.exec(REMOTE_ACCESS_SCHEMA_V9_SQL);
  databases.push(database);
  return { database, journal: new RemoteAccessJournalV9(database) };
}

function pairedFixture() {
  const result = fixture();
  result.journal.createPairing(pairing());
  result.journal.completePairing({
    challengeId: CHALLENGE_ID,
    pairingSecretHash: "d".repeat(64),
    webauthnChallengeVerified: true,
    device: device(),
    timestamp: NOW,
    auditEventId: "40000000-0000-4000-8000-000000000001",
    correlationHash: "e".repeat(64),
  });
  return result;
}

function pairing(
  overrides: Partial<RemotePairingChallenge> = {},
): RemotePairingChallenge {
  return {
    schemaVersion: 1,
    id: CHALLENGE_ID,
    pairingSecretHash: "d".repeat(64),
    webauthnChallengeHash: "e".repeat(64),
    requestedDisplayName: "Jinu phone",
    requestedPlatform: "android",
    createdAt: NOW,
    expiresAt: "2026-07-29T08:05:00.000Z",
    ...overrides,
  };
}

function device(overrides: Partial<RemoteDevice> = {}): RemoteDevice {
  return {
    schemaVersion: 1,
    id: DEVICE_ID,
    displayName: "Jinu phone",
    platform: "android",
    status: "active",
    authEpoch: 1,
    capabilities: [
      "inbox:read",
      "runs:read",
      "agents:read",
      "question:respond",
      "approval:r1",
    ],
    credential: {
      credentialIdHash: "a".repeat(64),
      publicKeyCose: "AQIDBA",
      algorithm: -7,
      signCount: 0,
    },
    createdAt: NOW,
    ...overrides,
  };
}

function session(overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    schemaVersion: 1,
    id: SESSION_ID,
    deviceId: DEVICE_ID,
    authEpoch: 1,
    tokenHash: "b".repeat(64),
    csrfSecretHash: "c".repeat(64),
    status: "active",
    capabilities: [...device().capabilities],
    issuedAt: NOW,
    lastSeenAt: NOW,
    idleExpiresAt: "2026-07-29T08:15:00.000Z",
    absoluteExpiresAt: "2026-07-29T16:00:00.000Z",
    ...overrides,
  };
}
