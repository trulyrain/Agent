import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  initialize: vi.fn(),
  listRemoteDevices: vi.fn(),
  listRemoteSessions: vi.fn(),
  revokeRemoteDevice: vi.fn(),
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: { initialize: host.initialize },
}));
vi.mock("@/server/agent-host/client", () => ({
  requireAgentHostClient: () => ({
    listRemoteDevices: host.listRemoteDevices,
    listRemoteSessions: host.listRemoteSessions,
    revokeRemoteDevice: host.revokeRemoteDevice,
  }),
}));

import { GET as listDevices } from "./devices/route";
import { POST as revokeDevice } from "./devices/[deviceId]/revoke/route";
import { GET as listSessions } from "./devices/[deviceId]/sessions/route";

const DEVICE_ID = "10000000-0000-4000-8000-000000000001";
const OPERATION_ID = "40000000-0000-4000-8000-000000000001";
const NOW = "2026-07-29T08:00:00.000Z";

describe("AC-07 loopback remote access administration routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  it("returns only redacted device and session inventory with no-store", async () => {
    host.listRemoteDevices.mockResolvedValue({
      devices: [
        {
          device: {
            schemaVersion: 1,
            id: DEVICE_ID,
            displayName: "Jinu phone",
            platform: "android",
            status: "active",
            capabilities: ["inbox:read", "runs:read"],
            createdAt: NOW,
          },
          version: 1,
        },
      ],
    });
    host.listRemoteSessions.mockResolvedValue({
      sessions: [
        {
          schemaVersion: 1,
          id: "20000000-0000-4000-8000-000000000001",
          deviceId: DEVICE_ID,
          status: "active",
          capabilities: ["inbox:read"],
          issuedAt: NOW,
          lastSeenAt: NOW,
          idleExpiresAt: "2026-07-29T08:15:00.000Z",
          absoluteExpiresAt: "2026-07-29T16:00:00.000Z",
        },
      ],
    });

    const devicesResponse = await listDevices(loopbackRequest("/devices"));
    const devicesBody = await devicesResponse.json();
    expect(devicesResponse.headers.get("cache-control")).toBe("no-store");
    expect(devicesBody.remoteAccess).toMatchObject({
      activation: {
        state: "loopback_ready",
        reasonCode: "remote_bind_disabled",
        remoteBindEnabled: false,
      },
      devices: [{ device: { id: DEVICE_ID }, version: 1 }],
    });
    expect(JSON.stringify(devicesBody)).not.toMatch(
      /credential|publicKey|authEpoch|token|csrf/i,
    );

    const sessionsResponse = await listSessions(
      loopbackRequest(`/devices/${DEVICE_ID}/sessions`),
      { params: Promise.resolve({ deviceId: DEVICE_ID }) },
    );
    const sessionsBody = await sessionsResponse.json();
    expect(sessionsResponse.headers.get("cache-control")).toBe("no-store");
    expect(sessionsBody.remoteAccess.sessions).toMatchObject([
      { deviceId: DEVICE_ID, status: "active" },
    ]);
    expect(JSON.stringify(sessionsBody)).not.toMatch(/token|csrf|authEpoch/i);
  });

  it("projects only the bounded canary state and expiry to the loopback administrator", async () => {
    host.listRemoteDevices.mockResolvedValue({ devices: [] });
    const names = [
      "ARI_REMOTE_BIND_ENABLED",
      "ARI_REMOTE_ORIGIN",
      "ARI_REMOTE_RP_ID",
      "ARI_REMOTE_TRUSTED_CIDRS",
      "ARI_REMOTE_LISTENER_ACTIVE",
      "ARI_REMOTE_CANARY_EXPIRES_AT",
    ] as const;
    const previous = Object.fromEntries(
      names.map((name) => [name, process.env[name]]),
    );
    Object.assign(process.env, {
      ARI_REMOTE_BIND_ENABLED: "1",
      ARI_REMOTE_ORIGIN: "https://ari.private.test:3443",
      ARI_REMOTE_RP_ID: "ari.private.test",
      ARI_REMOTE_TRUSTED_CIDRS: "10.8.0.0/24",
      ARI_REMOTE_LISTENER_ACTIVE: "1",
      ARI_REMOTE_CANARY_EXPIRES_AT: "2026-07-29T08:45:00.000Z",
    });
    try {
      const response = await listDevices(loopbackRequest("/devices"));
      const body = await response.json();
      expect(body.remoteAccess.activation).toEqual({
        state: "bounded_canary",
        reasonCode: "bounded_canary_active",
        remoteBindEnabled: true,
        canaryExpiresAt: "2026-07-29T08:45:00.000Z",
      });
    } finally {
      for (const name of names) {
        if (previous[name] === undefined) delete process.env[name];
        else process.env[name] = previous[name];
      }
    }
  });

  it("turns one explicit local confirmation into an exact idempotent Host revoke", async () => {
    host.revokeRemoteDevice.mockResolvedValue({
      device: {
        schemaVersion: 1,
        id: DEVICE_ID,
        displayName: "Jinu phone",
        platform: "android",
        status: "revoked",
        capabilities: [],
        createdAt: NOW,
        revokedAt: NOW,
      },
    });
    const response = await revokeDevice(
      loopbackRequest(`/devices/${DEVICE_ID}/revoke`, {
        method: "POST",
        body: JSON.stringify({
          operationId: OPERATION_ID,
          requestedAt: NOW,
          expectedVersion: 3,
          confirmation: "revoke-device",
        }),
      }),
      { params: Promise.resolve({ deviceId: DEVICE_ID }) },
    );
    expect(response.status).toBe(200);
    expect(host.revokeRemoteDevice).toHaveBeenCalledTimes(1);
    const [params, key] = host.revokeRemoteDevice.mock.calls[0]!;
    expect(key).toBe(`remote-revoke:${OPERATION_ID}`);
    expect(params).toMatchObject({
      deviceId: DEVICE_ID,
      expectedVersion: 3,
      timestamp: NOW,
      auditEventId: OPERATION_ID,
      idempotencyKey: key,
    });
    expect(params.correlationHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("fails closed for hostile origins and stale confirmation payloads", async () => {
    const hostile = await listDevices(
      new Request("http://127.0.0.1:3100/api/remote-access/devices", {
        headers: {
          host: "127.0.0.1:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
        },
      }),
    );
    expect(hostile.status).toBe(409);
    expect(host.listRemoteDevices).not.toHaveBeenCalled();

    const stale = await revokeDevice(
      loopbackRequest(`/devices/${DEVICE_ID}/revoke`, {
        method: "POST",
        body: JSON.stringify({
          operationId: OPERATION_ID,
          requestedAt: "2026-07-29T07:00:00.000Z",
          expectedVersion: 1,
          confirmation: "revoke-device",
        }),
      }),
      { params: Promise.resolve({ deviceId: DEVICE_ID }) },
    );
    expect(stale.status).toBe(409);
    expect(host.revokeRemoteDevice).not.toHaveBeenCalled();
  });
});

function loopbackRequest(path: string, init?: RequestInit) {
  return new Request(`http://127.0.0.1:3100/api/remote-access${path}`, {
    ...init,
    headers: {
      host: "127.0.0.1:3100",
      origin: "http://127.0.0.1:3100",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      ...init?.headers,
    },
  });
}
