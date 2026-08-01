import { describe, expect, it } from "vitest";

import {
  authorizeRemoteOperation,
  expireRemoteSession,
  projectRemoteDevice,
  projectRemoteSession,
  remoteDeviceSchema,
  remotePairingChallengeSchema,
  remoteSessionSchema,
  revokeRemoteDevice,
  type RemoteAuthorizationInput,
  type RemoteDevice,
  type RemoteSession,
} from "./remote-access";

const NOW = "2026-07-29T08:00:00.000Z";
const DEVICE_ID = "10000000-0000-4000-8000-000000000001";
const SESSION_ID = "20000000-0000-4000-8000-000000000001";

describe("AC-07 remote access contract", () => {
  it("accepts strict device, session and pairing records without raw bearer values", () => {
    expect(remoteDeviceSchema.parse(device())).toMatchObject({
      id: DEVICE_ID,
      status: "active",
    });
    expect(remoteSessionSchema.parse(session())).toMatchObject({
      id: SESSION_ID,
      status: "active",
    });
    expect(
      remotePairingChallengeSchema.parse({
        schemaVersion: 1,
        id: "30000000-0000-4000-8000-000000000001",
        pairingSecretHash: "d".repeat(64),
        webauthnChallengeHash: "e".repeat(64),
        requestedDisplayName: "Jinu phone",
        requestedPlatform: "android",
        createdAt: NOW,
        expiresAt: "2026-07-29T08:05:00.000Z",
      }),
    ).not.toHaveProperty("pairingSecret");
  });

  it("returns public inventory without credential or bearer-equivalent hashes", () => {
    const publicDevice = projectRemoteDevice(device());
    const publicSession = projectRemoteSession(session());
    expect(JSON.stringify(publicDevice)).not.toContain("credential");
    expect(JSON.stringify(publicDevice)).not.toContain("a".repeat(64));
    expect(JSON.stringify(publicSession)).not.toContain("token");
    expect(JSON.stringify(publicSession)).not.toContain("csrf");
    expect(JSON.stringify(publicSession)).not.toContain("b".repeat(64));
  });

  it("denies every operation when authentication evidence is missing", () => {
    expect(
      authorizeRemoteOperation({
        ...authorization(),
        device: undefined,
        session: undefined,
        tokenVerified: false,
      }),
    ).toEqual({
      allowed: false,
      operation: "inbox.read",
      reason: "unauthenticated",
    });
  });

  it("requires TLS, trusted private network, exact origin and CSRF for mutation", () => {
    expectDecision({ tlsVerified: false }, "transport_not_secure");
    expectDecision({ trustedPrivateNetwork: false }, "untrusted_network");
    expectDecision({ originVerified: false }, "origin_not_verified");
    expectDecision(
      { operation: "question.respond", csrfVerified: false },
      "csrf_not_verified",
    );
  });

  it("allows an explicitly verified loopback transport without weakening remote TLS", () => {
    expect(
      authorizeRemoteOperation(
        authorization({
          loopbackVerified: true,
          tlsVerified: false,
          trustedPrivateNetwork: false,
        }),
      ).allowed,
    ).toBe(true);
    expectDecision(
      {
        loopbackVerified: false,
        tlsVerified: false,
        trustedPrivateNetwork: true,
      },
      "transport_not_secure",
    );
  });

  it("allows scoped reads and R1 actions but never local-only or R3 operations", () => {
    expect(authorizeRemoteOperation(authorization()).allowed).toBe(true);
    expect(
      authorizeRemoteOperation(
        authorization({
          operation: "approval.r1.resolve",
          csrfVerified: true,
        }),
      ).allowed,
    ).toBe(true);

    const privileged = authorization({
      device: device({
        capabilities: [
          ...device().capabilities,
          "terminal:input",
          "approval:r3",
          "forge:write",
        ],
      }),
      session: session({
        capabilities: [
          ...session().capabilities,
          "terminal:input",
          "approval:r3",
          "forge:write",
        ],
      }),
      csrfVerified: true,
    });
    for (const operation of [
      "terminal.input",
      "approval.r3.resolve",
      "forge.write",
    ] as const) {
      expect(
        authorizeRemoteOperation({ ...privileged, operation }),
      ).toMatchObject({
        allowed: false,
        reason: "operation_local_only",
      });
    }
  });

  it("invalidates all active sessions immediately when a device is revoked", () => {
    const otherSession = session({
      id: "20000000-0000-4000-8000-000000000002",
      deviceId: "10000000-0000-4000-8000-000000000002",
    });
    const revoked = revokeRemoteDevice(device(), [session(), otherSession], NOW);
    expect(revoked.device).toMatchObject({
      status: "revoked",
      authEpoch: 2,
      revokedAt: NOW,
    });
    expect(revoked.sessions[0]).toMatchObject({
      status: "revoked",
      revokedAt: NOW,
    });
    expect(revoked.sessions[1]).toEqual(otherSession);
    expect(
      authorizeRemoteOperation(
        authorization({
          device: revoked.device,
          session: revoked.sessions[0],
        }),
      ),
    ).toMatchObject({ allowed: false, reason: "device_revoked" });
  });

  it("rejects rotated, stale-epoch, mismatched and expired sessions", () => {
    expectDecision(
      { session: session({ status: "rotated", revokedAt: NOW }) },
      "session_inactive",
    );
    expectDecision(
      { session: session({ authEpoch: 2 }) },
      "session_epoch_stale",
    );
    expectDecision(
      {
        session: session({
          deviceId: "10000000-0000-4000-8000-000000000002",
        }),
      },
      "session_device_mismatch",
    );
    expectDecision(
      { now: "2026-07-29T08:16:00.000Z" },
      "session_expired",
    );
    expect(expireRemoteSession(session(), NOW)).toMatchObject({
      status: "expired",
      revokedAt: NOW,
    });
  });

  it("requires the capability on both the device and session snapshot", () => {
    expectDecision(
      { session: session({ capabilities: ["runs:read"] }) },
      "capability_missing",
    );
    expectDecision(
      { device: device({ capabilities: ["runs:read"] }) },
      "capability_missing",
    );
  });
});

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
      "artifacts:read",
      "diff:read",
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

function authorization(
  overrides: Partial<RemoteAuthorizationInput> = {},
): RemoteAuthorizationInput {
  return {
    operation: "inbox.read",
    now: NOW,
    device: device(),
    session: session(),
    tokenVerified: true,
    tlsVerified: true,
    trustedPrivateNetwork: true,
    originVerified: true,
    csrfVerified: false,
    ...overrides,
  };
}

function expectDecision(
  overrides: Partial<RemoteAuthorizationInput>,
  reason: string,
) {
  expect(
    authorizeRemoteOperation(authorization(overrides)),
  ).toMatchObject({ allowed: false, reason });
}
