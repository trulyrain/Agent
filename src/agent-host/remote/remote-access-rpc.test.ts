import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type {
  RemoteDevice,
  RemotePairingChallenge,
  RemoteSession,
} from "../../core/remote-access";
import { AgentHostDatabase } from "../database";
import {
  AGENT_HOST_PROTOCOL_VERSION,
  rpcRequestSchema,
} from "../protocol";
import { AgentHostService } from "../service";

const roots: string[] = [];
const databases: AgentHostDatabase[] = [];
const NOW = "2026-07-29T08:00:00.000Z";
const DEVICE_ID = "10000000-0000-4000-8000-000000000001";

afterEach(() => {
  while (databases.length) {
    const database = databases.pop()!;
    database.close();
  }
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("AC-07 authenticated Host RPC", () => {
  it("lists redacted inventory and revokes exactly once under idempotency replay", async () => {
    const { database, service } = fixture();
    seed(database);
    const devices = await service.handle(
      request("remote.device.list", {}),
    );
    expect(devices).toMatchObject({
      devices: [
        {
          device: { id: DEVICE_ID, status: "active" },
          version: 1,
        },
      ],
    });
    expect(JSON.stringify(devices)).not.toContain("credential");
    expect(JSON.stringify(devices)).not.toContain("a".repeat(64));

    const sessions = await service.handle(
      request("remote.session.list", { deviceId: DEVICE_ID }),
    );
    expect(sessions).toMatchObject({
      sessions: [{ deviceId: DEVICE_ID, status: "active" }],
    });
    expect(JSON.stringify(sessions)).not.toContain("token");
    expect(JSON.stringify(sessions)).not.toContain("csrf");

    const idempotencyKey = "remote-revoke-device-0001";
    const params = {
      deviceId: DEVICE_ID,
      expectedVersion: 1,
      timestamp: NOW,
      auditEventId: "40000000-0000-4000-8000-000000000003",
      correlationHash: "3".repeat(64),
      idempotencyKey,
    };
    const first = await service.handle(
      request("remote.device.revoke", params, idempotencyKey),
    );
    const replay = await service.handle(
      request("remote.device.revoke", params, idempotencyKey),
    );
    expect(first).toEqual(replay);
    expect(first).toMatchObject({
      device: { id: DEVICE_ID, status: "revoked" },
    });
    expect(database.remoteAccessJournalV9().listSessions(DEVICE_ID)).toMatchObject([
      { status: "revoked" },
    ]);
  });

  it("authorizes a hashed session proof through the service boundary", async () => {
    const { database, service } = fixture();
    seed(database);

    const read = await service.handle(
      request("remote.operation.authorize", {
        tokenHash: "b".repeat(64),
        operation: "runs.read",
        timestamp: "2026-07-29T08:01:00.000Z",
        transportClass: "loopback",
        originVerified: true,
      }),
    );
    expect(read).toMatchObject({
      decision: {
        allowed: true,
        operation: "runs.read",
        capability: "runs:read",
      },
    });

    const denied = await service.handle(
      request("remote.operation.authorize", {
        tokenHash: "b".repeat(64),
        operation: "approval.r1.resolve",
        timestamp: "2026-07-29T08:02:00.000Z",
        transportClass: "loopback",
        originVerified: true,
      }),
    );
    expect(denied).toEqual({
      decision: {
        allowed: false,
        operation: "approval.r1.resolve",
        reason: "csrf_not_verified",
      },
    });
  });

  it("rejects missing and mismatched idempotency keys before dispatch", () => {
    const params = {
      deviceId: DEVICE_ID,
      expectedVersion: 1,
      timestamp: NOW,
      auditEventId: "40000000-0000-4000-8000-000000000003",
      correlationHash: "3".repeat(64),
      idempotencyKey: "remote-revoke-device-0001",
    };
    expect(() => request("remote.device.revoke", params)).toThrow(
      /idempotency/i,
    );
    expect(() =>
      request(
        "remote.device.revoke",
        params,
        "remote-revoke-device-other",
      ),
    ).toThrow(/match/i);
  });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "ari-remote-rpc-"));
  roots.push(root);
  const database = new AgentHostDatabase(path.join(root, "host.db"));
  databases.push(database);
  const service = new AgentHostService(database, {
    hostId: "host-remote-rpc",
  });
  return { database, service };
}

function request(
  method:
    | "remote.device.list"
    | "remote.session.list"
    | "remote.device.revoke"
    | "remote.operation.authorize",
  params: unknown,
  idempotencyKey?: string,
) {
  return rpcRequestSchema.parse({
    protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
    requestId: `request-${method}`,
    method,
    params,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });
}

function seed(database: AgentHostDatabase) {
  const journal = database.remoteAccessJournalV9();
  journal.createPairing(pairing());
  journal.completePairing({
    challengeId: "30000000-0000-4000-8000-000000000001",
    pairingSecretHash: "d".repeat(64),
    webauthnChallengeVerified: true,
    device: device(),
    timestamp: NOW,
    auditEventId: "40000000-0000-4000-8000-000000000001",
    correlationHash: "e".repeat(64),
  });
  journal.issueSession({
    session: session(),
    auditEventId: "40000000-0000-4000-8000-000000000002",
    correlationHash: "f".repeat(64),
  });
}

function pairing(): RemotePairingChallenge {
  return {
    schemaVersion: 1,
    id: "30000000-0000-4000-8000-000000000001",
    pairingSecretHash: "d".repeat(64),
    webauthnChallengeHash: "e".repeat(64),
    requestedDisplayName: "Jinu phone",
    requestedPlatform: "android",
    createdAt: NOW,
    expiresAt: "2026-07-29T08:05:00.000Z",
  };
}

function device(): RemoteDevice {
  return {
    schemaVersion: 1,
    id: DEVICE_ID,
    displayName: "Jinu phone",
    platform: "android",
    status: "active",
    authEpoch: 1,
    capabilities: ["inbox:read", "runs:read", "approval:r1"],
    credential: {
      credentialIdHash: "a".repeat(64),
      publicKeyCose: "AQIDBA",
      algorithm: -7,
      signCount: 0,
    },
    createdAt: NOW,
  };
}

function session(): RemoteSession {
  return {
    schemaVersion: 1,
    id: "20000000-0000-4000-8000-000000000001",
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
  };
}
