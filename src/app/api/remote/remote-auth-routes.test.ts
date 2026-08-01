import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  initialize: vi.fn(),
  beginRemotePairing: vi.fn(),
  completeRemotePairing: vi.fn(),
  beginRemoteAuthentication: vi.fn(),
  completeRemoteAuthentication: vi.fn(),
  inspectRemoteSession: vi.fn(),
  rotateRemoteSession: vi.fn(),
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: { initialize: host.initialize },
}));
vi.mock("@/server/agent-host/client", () => ({
  requireAgentHostClient: () => host,
}));

import { POST as beginPairing } from "../remote-access/pairing/options/route";
import { POST as completePairing } from "../remote-access/pairing/complete/route";
import { POST as beginAuthentication } from "./auth/options/route";
import { POST as completeAuthentication } from "./auth/verify/route";
import { GET as inspectSession } from "./session/route";
import { POST as rotateSession } from "./session/rotate/route";
import { resetRemoteRateLimitsForTest } from "@/server/remote-rate-limit";

const NOW = "2026-07-30T00:00:00.000Z";
const DEVICE_ID = "10000000-0000-4000-8000-000000000001";
const SESSION_ID = "20000000-0000-4000-8000-000000000001";
const CHALLENGE_ID = "30000000-0000-4000-8000-000000000001";
const BINARY_A = Buffer.alloc(32, 0x11).toString("base64url");
const BINARY_B = Buffer.alloc(32, 0x22).toString("base64url");
const BINARY_C = Buffer.alloc(64, 0x33).toString("base64url");

describe("AC-07C loopback WebAuthn and session routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRemoteRateLimitsForTest();
  });

  it("returns bounded pairing options and forwards the ceremony to Host", async () => {
    host.beginRemotePairing.mockResolvedValue({
      challengeId: CHALLENGE_ID,
      pairingSecret: BINARY_A,
      challenge: BINARY_B,
      userId: BINARY_C,
      rpId: "localhost",
      expiresAt: "2026-07-30T00:05:00.000Z",
    });
    const options = await beginPairing(
      request("/api/remote-access/pairing/options", {
        body: { displayName: "Test browser", platform: "desktop" },
      }),
    );
    const optionsBody = await options.json();
    expect(options.status).toBe(200);
    expect(options.headers.get("cache-control")).toBe("no-store");
    expect(optionsBody.pairing.publicKey).toMatchObject({
      challenge: BINARY_B,
      rp: { id: "localhost" },
      attestation: "none",
      authenticatorSelection: { userVerification: "required" },
    });
    expect(host.beginRemotePairing).toHaveBeenCalledWith({
      displayName: "Test browser",
      platform: "desktop",
      origin: "http://localhost:3100",
      rpId: "localhost",
    });

    host.completeRemotePairing.mockResolvedValue({
      device: publicDevice(),
    });
    const completed = await completePairing(
      request("/api/remote-access/pairing/complete", {
        body: {
          challengeId: CHALLENGE_ID,
          pairingSecret: BINARY_A,
          credentialId: BINARY_B,
          clientDataJson: BINARY_C,
          authenticatorData: BINARY_C,
        },
      }),
    );
    expect(completed.status).toBe(200);
    expect(host.completeRemotePairing).toHaveBeenCalledWith(
      expect.objectContaining({
        challengeId: CHALLENGE_ID,
        origin: "http://localhost:3100",
        rpId: "localhost",
      }),
    );
  });

  it("sets bearer only as HttpOnly cookie and keeps it out of JSON", async () => {
    host.beginRemoteAuthentication.mockResolvedValue({
      challengeId: CHALLENGE_ID,
      challenge: BINARY_A,
      rpId: "localhost",
      expiresAt: "2026-07-30T00:05:00.000Z",
    });
    const options = await beginAuthentication(
      request("/api/remote/auth/options", {
        body: { deviceId: DEVICE_ID },
      }),
    );
    expect((await options.json()).authentication.publicKey).toMatchObject({
      challenge: BINARY_A,
      rpId: "localhost",
    });

    host.completeRemoteAuthentication.mockResolvedValue({
      device: publicDevice(),
      deviceVersion: 2,
      session: publicSession(),
      accessToken: BINARY_A,
      csrfToken: BINARY_B,
    });
    const verified = await completeAuthentication(
      request("/api/remote/auth/verify", {
        body: {
          challengeId: CHALLENGE_ID,
          credentialId: BINARY_A,
          clientDataJson: BINARY_C,
          authenticatorData: BINARY_C,
          signature: BINARY_C,
        },
      }),
    );
    const bodyText = await verified.text();
    expect(bodyText).not.toContain(BINARY_A);
    expect(bodyText).not.toContain(BINARY_B);
    const cookies = verified.headers.getSetCookie();
    expect(cookies.some((value) => value.includes("ari_remote_session="))).toBe(
      true,
    );
    expect(
      cookies.some(
        (value) =>
          value.includes("ari_remote_session=") &&
          value.toLowerCase().includes("httponly"),
      ),
    ).toBe(true);
  });

  it("inspects and rotates by hashes while rejecting a missing CSRF proof", async () => {
    host.inspectRemoteSession.mockResolvedValue({
      device: publicDevice(),
      deviceVersion: 2,
      session: publicSession(),
      sessionVersion: 1,
    });
    const inspected = await inspectSession(
      request("/api/remote/session", {
        method: "GET",
        includeOrigin: false,
        cookie: `ari_remote_session=${BINARY_A}`,
      }),
    );
    expect(inspected.status).toBe(200);
    expect(host.inspectRemoteSession).toHaveBeenCalledWith({
      tokenHash: hashBinary(BINARY_A),
      timestamp: expect.any(String),
    });

    const denied = await rotateSession(
      request("/api/remote/session/rotate", {
        cookie: `ari_remote_session=${BINARY_A}`,
        body: {},
      }),
    );
    expect(denied.status).toBe(409);
    expect(host.rotateRemoteSession).not.toHaveBeenCalled();

    host.rotateRemoteSession.mockResolvedValue({
      session: {
        ...publicSession(),
        id: "20000000-0000-4000-8000-000000000002",
      },
      accessToken: BINARY_C,
      csrfToken: BINARY_A,
    });
    const rotated = await rotateSession(
      request("/api/remote/session/rotate", {
        cookie:
          `ari_remote_session=${BINARY_A}; ari_remote_csrf=${BINARY_B}`,
        headers: { "x-ari-csrf": BINARY_B },
        body: {},
      }),
    );
    expect(rotated.status).toBe(200);
    expect(host.rotateRemoteSession).toHaveBeenCalledWith({
      tokenHash: hashBinary(BINARY_A),
      csrfSecretHash: hashBinary(BINARY_B),
      timestamp: expect.any(String),
    });
  });

  it("rejects hostile origins before any Host ceremony", async () => {
    const response = await beginAuthentication(
      new Request("http://localhost:3100/api/remote/auth/options", {
        method: "POST",
        headers: {
          host: "localhost:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify({ deviceId: DEVICE_ID }),
      }),
    );
    expect(response.status).toBe(409);
    expect(host.beginRemoteAuthentication).not.toHaveBeenCalled();
  });
});

function request(
  pathname: string,
  input: {
    method?: string;
    body?: unknown;
    cookie?: string;
    headers?: Record<string, string>;
    includeOrigin?: boolean;
  } = {},
) {
  return new Request(`http://localhost:3100${pathname}`, {
    method: input.method ?? "POST",
    headers: {
      host: "localhost:3100",
      ...(input.includeOrigin === false
        ? {}
        : { origin: "http://localhost:3100" }),
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      ...(input.cookie ? { cookie: input.cookie } : {}),
      ...input.headers,
    },
    ...(input.body === undefined
      ? {}
      : { body: JSON.stringify(input.body) }),
  });
}

function publicDevice() {
  return {
    schemaVersion: 1,
    id: DEVICE_ID,
    displayName: "Test browser",
    platform: "desktop",
    status: "active",
    capabilities: ["inbox:read"],
    createdAt: NOW,
  };
}

function publicSession() {
  return {
    schemaVersion: 1,
    id: SESSION_ID,
    deviceId: DEVICE_ID,
    status: "active",
    capabilities: ["inbox:read"],
    issuedAt: NOW,
    lastSeenAt: NOW,
    idleExpiresAt: "2026-07-30T00:15:00.000Z",
    absoluteExpiresAt: "2026-07-30T08:00:00.000Z",
  };
}

function hashBinary(value: string) {
  return createHash("sha256")
    .update(Buffer.from(value, "base64url"))
    .digest("hex");
}
