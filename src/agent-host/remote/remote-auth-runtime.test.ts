import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { RemoteAuthRuntime } from "./remote-auth-runtime";
import {
  decodeBase64Url,
  encodeBase64Url,
} from "./webauthn-es256";

const databases: AgentHostDatabase[] = [];
const directories: string[] = [];
const ORIGIN = "http://localhost:3100";
const RP_ID = "localhost";

afterEach(() => {
  while (databases.length) databases.pop()!.close();
  while (directories.length) {
    rmSync(directories.pop()!, { recursive: true, force: true });
  }
});

describe("RemoteAuthRuntime", () => {
  it("runs loopback registration, authentication, rotation and revoke", () => {
    let now = Date.parse("2026-07-30T00:00:00.000Z");
    const database = fixtureDatabase();
    const runtime = new RemoteAuthRuntime(database, () => now);
    const credential = credentialFixture();

    const pairing = runtime.beginPairing({
      displayName: "테스트 노트북",
      platform: "desktop",
      origin: ORIGIN,
      rpId: RP_ID,
    });
    const registration = credential.registration(pairing.challenge);
    const paired = runtime.completePairing({
      challengeId: pairing.challengeId,
      pairingSecret: pairing.pairingSecret,
      origin: ORIGIN,
      rpId: RP_ID,
      credentialId: encodeBase64Url(credential.id),
      clientDataJson: registration.clientData,
      authenticatorData: encodeBase64Url(registration.authenticatorData),
    });

    expect(paired.device).toMatchObject({
      displayName: "테스트 노트북",
      status: "active",
    });
    expect(() =>
      runtime.completePairing({
        challengeId: pairing.challengeId,
        pairingSecret: pairing.pairingSecret,
        origin: ORIGIN,
        rpId: RP_ID,
        credentialId: encodeBase64Url(credential.id),
        clientDataJson: registration.clientData,
        authenticatorData: encodeBase64Url(registration.authenticatorData),
      }),
    ).toThrow(/invalid|expired|consumed/i);

    now += 1_000;
    const authentication = runtime.beginAuthentication({
      deviceId: paired.device.id,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    const assertion = credential.assertion(authentication.challenge, 1);
    const authenticated = runtime.completeAuthentication({
      challengeId: authentication.challengeId,
      origin: ORIGIN,
      rpId: RP_ID,
      credentialId: encodeBase64Url(credential.id),
      clientDataJson: assertion.clientData,
      authenticatorData: encodeBase64Url(assertion.authenticatorData),
      signature: encodeBase64Url(assertion.signature),
    });

    expect(authenticated.session.status).toBe("active");
    expect(authenticated.accessToken).not.toContain("=");
    const tokenHash = secretHash(authenticated.accessToken);
    expect(
      runtime.inspectSession({
        tokenHash,
        timestamp: new Date(now).toISOString(),
      }).session.id,
    ).toBe(authenticated.session.id);

    const oneShot = runtime.beginAuthentication({
      deviceId: paired.device.id,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    const oneShotAssertion = credential.assertion(oneShot.challenge, 2);
    const assertionInput = {
      challengeId: oneShot.challengeId,
      origin: ORIGIN,
      rpId: RP_ID,
      credentialId: encodeBase64Url(credential.id),
      clientDataJson: oneShotAssertion.clientData,
      authenticatorData: encodeBase64Url(oneShotAssertion.authenticatorData),
      signature: encodeBase64Url(oneShotAssertion.signature),
    };
    expect(() =>
      runtime.completeAuthentication({
        ...assertionInput,
        signature: encodeBase64Url(
          Buffer.concat([
            oneShotAssertion.signature.subarray(0, -1),
            Buffer.of(0),
          ]),
        ),
      }),
    ).toThrow(/signature/i);
    expect(() => runtime.completeAuthentication(assertionInput)).toThrow(
      /invalid|expired/i,
    );

    now += 1_000;
    const rotated = runtime.rotateSession({
      tokenHash,
      csrfSecretHash: secretHash(authenticated.csrfToken),
      timestamp: new Date(now).toISOString(),
    });
    expect(rotated.session.id).not.toBe(authenticated.session.id);
    expect(
      database
        .remoteAccessJournalV9()
        .listSessions(paired.device.id)
        .find((session) => session.id === authenticated.session.id)?.status,
    ).toBe("rotated");
    expect(() =>
      runtime.inspectSession({
        tokenHash,
        timestamp: new Date(now).toISOString(),
      }),
    ).toThrow(/inactive/i);

    database.remoteAccessJournalV9().revokeDevice({
      deviceId: paired.device.id,
      expectedVersion: authenticated.deviceVersion,
      timestamp: new Date(now + 1_000).toISOString(),
      auditEventId: "70000000-0000-4000-8000-000000000001",
      correlationHash: "a".repeat(64),
    });
    expect(() =>
      runtime.inspectSession({
        tokenHash: secretHash(rotated.accessToken),
        timestamp: new Date(now + 1_000).toISOString(),
      }),
    ).toThrow(/inactive/i);
  });

  it("fails closed for non-loopback RP bindings", () => {
    const runtime = new RemoteAuthRuntime(fixtureDatabase());
    expect(() =>
      runtime.beginPairing({
        displayName: "외부 장치",
        platform: "unknown",
        origin: "https://example.test",
        rpId: "example.test",
      }),
    ).toThrow(/loopback/i);
  });

  it("consumes a pairing challenge after a failed secret proof", () => {
    const runtime = new RemoteAuthRuntime(fixtureDatabase());
    const credential = credentialFixture();
    const pairing = runtime.beginPairing({
      displayName: "실패 검증 장치",
      platform: "desktop",
      origin: ORIGIN,
      rpId: RP_ID,
    });
    const registration = credential.registration(pairing.challenge);
    const input = {
      challengeId: pairing.challengeId,
      pairingSecret: pairing.pairingSecret,
      origin: ORIGIN,
      rpId: RP_ID,
      credentialId: encodeBase64Url(credential.id),
      clientDataJson: registration.clientData,
      authenticatorData: encodeBase64Url(registration.authenticatorData),
    };
    expect(() =>
      runtime.completePairing({
        ...input,
        pairingSecret: encodeBase64Url(randomBytes(32)),
      }),
    ).toThrow(/invalid|expired/i);
    expect(() => runtime.completePairing(input)).toThrow(/consumed/i);
  });

  it("authorizes scoped operations, slides idle expiry and requires CSRF for R1", () => {
    let now = Date.parse("2026-07-30T00:00:00.000Z");
    const database = fixtureDatabase();
    const runtime = new RemoteAuthRuntime(database, () => now);
    const credential = credentialFixture();
    const pairing = runtime.beginPairing({
      displayName: "원격 승인 장치",
      platform: "desktop",
      origin: ORIGIN,
      rpId: RP_ID,
    });
    const registration = credential.registration(pairing.challenge);
    const paired = runtime.completePairing({
      challengeId: pairing.challengeId,
      pairingSecret: pairing.pairingSecret,
      origin: ORIGIN,
      rpId: RP_ID,
      credentialId: encodeBase64Url(credential.id),
      clientDataJson: registration.clientData,
      authenticatorData: encodeBase64Url(registration.authenticatorData),
    });
    now += 1_000;
    const authentication = runtime.beginAuthentication({
      deviceId: paired.device.id,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    const assertion = credential.assertion(authentication.challenge, 1);
    const authenticated = runtime.completeAuthentication({
      challengeId: authentication.challengeId,
      origin: ORIGIN,
      rpId: RP_ID,
      credentialId: encodeBase64Url(credential.id),
      clientDataJson: assertion.clientData,
      authenticatorData: encodeBase64Url(assertion.authenticatorData),
      signature: encodeBase64Url(assertion.signature),
    });
    const tokenHash = secretHash(authenticated.accessToken);

    now += 10 * 60_000;
    const timestamp = new Date(now).toISOString();
    expect(
      runtime.authorizeOperation({
        tokenHash,
        operation: "runs.read",
        timestamp,
        transportClass: "loopback",
        originVerified: true,
      }).decision,
    ).toMatchObject({ allowed: true, capability: "runs:read" });
    expect(
      runtime.inspectSession({ tokenHash, timestamp }).session,
    ).toMatchObject({
      lastSeenAt: timestamp,
      idleExpiresAt: new Date(now + 15 * 60_000).toISOString(),
    });

    expect(
      runtime.authorizeOperation({
        tokenHash,
        operation: "approval.r1.resolve",
        timestamp,
        transportClass: "loopback",
        originVerified: true,
      }).decision,
    ).toEqual({
      allowed: false,
      operation: "approval.r1.resolve",
      reason: "csrf_not_verified",
    });
    expect(
      runtime.authorizeOperation({
        tokenHash,
        csrfSecretHash: secretHash(authenticated.csrfToken),
        operation: "approval.r1.resolve",
        timestamp: new Date(now + 1).toISOString(),
        transportClass: "loopback",
        originVerified: true,
      }).decision.allowed,
    ).toBe(true);
    expect(
      runtime.authorizeOperation({
        tokenHash: "f".repeat(64),
        operation: "runs.read",
        timestamp,
        transportClass: "loopback",
        originVerified: true,
      }).decision,
    ).toMatchObject({ allowed: false, reason: "unauthenticated" });
  });
});

function fixtureDatabase() {
  const directory = mkdtempSync(path.join(tmpdir(), "ari-remote-auth-"));
  directories.push(directory);
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  databases.push(database);
  return database;
}

function credentialFixture() {
  const keyPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = keyPair.publicKey.export({ format: "jwk" });
  if (!jwk.x || !jwk.y) throw new Error("Test P-256 key is incomplete.");
  const cose = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from([0x22, 0x58, 0x20]),
    Buffer.from(jwk.y, "base64url"),
  ]);
  const id = randomBytes(32);
  return {
    id,
    registration(challenge: string) {
      const clientData = clientDataJson("webauthn.create", challenge);
      const authenticatorData = Buffer.concat([
        createHash("sha256").update(RP_ID).digest(),
        Buffer.from([0x45, 0, 0, 0, 0]),
        Buffer.alloc(16),
        Buffer.from([0, id.length]),
        id,
        cose,
      ]);
      return { clientData, authenticatorData };
    },
    assertion(challenge: string, signCount: number) {
      const clientData = clientDataJson("webauthn.get", challenge);
      const authenticatorData = Buffer.concat([
        createHash("sha256").update(RP_ID).digest(),
        Buffer.from([
          0x05,
          (signCount >>> 24) & 0xff,
          (signCount >>> 16) & 0xff,
          (signCount >>> 8) & 0xff,
          signCount & 0xff,
        ]),
      ]);
      return {
        clientData,
        authenticatorData,
        signature: sign(
          "sha256",
          Buffer.concat([
            authenticatorData,
            createHash("sha256")
              .update(Buffer.from(clientData, "base64url"))
              .digest(),
          ]),
          keyPair.privateKey,
        ),
      };
    },
  };
}

function clientDataJson(
  type: "webauthn.create" | "webauthn.get",
  challenge: string,
) {
  return encodeBase64Url(
    Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN })),
  );
}

function secretHash(value: string) {
  return createHash("sha256").update(decodeBase64Url(value)).digest("hex");
}
