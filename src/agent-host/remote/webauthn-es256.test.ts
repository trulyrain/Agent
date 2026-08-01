import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  encodeBase64Url,
  verifyWebAuthnAssertion,
  verifyWebAuthnRegistration,
  webAuthnChallengeHash,
} from "./webauthn-es256";

const ORIGIN = "http://localhost:3100";
const RP_ID = "localhost";

describe("WebAuthn ES256 verification", () => {
  it("binds a registration and verifies a subsequent assertion", () => {
    const fixture = credentialFixture();
    const registered = verifyWebAuthnRegistration({
      expectedChallengeHash: webAuthnChallengeHash(
        fixture.registrationChallenge,
      ),
      expectedOrigin: ORIGIN,
      expectedRpId: RP_ID,
      credentialId: encodeBase64Url(fixture.credentialId),
      clientDataJson: fixture.registrationClientData,
      authenticatorData: encodeBase64Url(fixture.registrationAuthData),
    });

    expect(registered).toMatchObject({
      credentialIdHash: createHash("sha256")
        .update(fixture.credentialId)
        .digest("hex"),
      algorithm: -7,
      signCount: 0,
    });

    const assertion = fixture.assertion(1);
    expect(
      verifyWebAuthnAssertion({
        expectedChallengeHash: webAuthnChallengeHash(assertion.challenge),
        expectedOrigin: ORIGIN,
        expectedRpId: RP_ID,
        expectedCredentialIdHash: registered.credentialIdHash,
        publicKeyCose: registered.publicKeyCose,
        algorithm: registered.algorithm,
        previousSignCount: registered.signCount,
        credentialId: encodeBase64Url(fixture.credentialId),
        clientDataJson: assertion.clientData,
        authenticatorData: encodeBase64Url(assertion.authenticatorData),
        signature: encodeBase64Url(assertion.signature),
      }),
    ).toEqual({ signCount: 1 });
  });

  it.each([
    ["wrong origin", { origin: "http://localhost:3101" }],
    ["cross origin", { crossOrigin: true }],
  ])("rejects registration client binding: %s", (_label, override) => {
    const fixture = credentialFixture(override);
    expect(() =>
      verifyWebAuthnRegistration({
        expectedChallengeHash: webAuthnChallengeHash(
          fixture.registrationChallenge,
        ),
        expectedOrigin: ORIGIN,
        expectedRpId: RP_ID,
        credentialId: encodeBase64Url(fixture.credentialId),
        clientDataJson: fixture.registrationClientData,
        authenticatorData: encodeBase64Url(fixture.registrationAuthData),
      }),
    ).toThrow(/binding/i);
  });

  it("rejects a tampered assertion and a non-advancing counter", () => {
    const fixture = credentialFixture();
    const registered = verifyWebAuthnRegistration({
      expectedChallengeHash: webAuthnChallengeHash(
        fixture.registrationChallenge,
      ),
      expectedOrigin: ORIGIN,
      expectedRpId: RP_ID,
      credentialId: encodeBase64Url(fixture.credentialId),
      clientDataJson: fixture.registrationClientData,
      authenticatorData: encodeBase64Url(fixture.registrationAuthData),
    });
    const assertion = fixture.assertion(1);
    const common = {
      expectedChallengeHash: webAuthnChallengeHash(assertion.challenge),
      expectedOrigin: ORIGIN,
      expectedRpId: RP_ID,
      expectedCredentialIdHash: registered.credentialIdHash,
      publicKeyCose: registered.publicKeyCose,
      algorithm: registered.algorithm,
      credentialId: encodeBase64Url(fixture.credentialId),
      clientDataJson: assertion.clientData,
      authenticatorData: encodeBase64Url(assertion.authenticatorData),
      signature: encodeBase64Url(assertion.signature),
    };
    expect(() =>
      verifyWebAuthnAssertion({
        ...common,
        signature: encodeBase64Url(
          Buffer.concat([assertion.signature.subarray(0, -1), Buffer.of(0)]),
        ),
        previousSignCount: 0,
      }),
    ).toThrow(/signature/i);
    expect(() =>
      verifyWebAuthnAssertion({
        ...common,
        previousSignCount: 1,
      }),
    ).toThrow(/counter/i);
  });
});

function credentialFixture(
  clientOverride: { origin?: string; crossOrigin?: boolean } = {},
) {
  const keyPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = keyPair.publicKey.export({ format: "jwk" });
  if (!jwk.x || !jwk.y) throw new Error("Test P-256 key is incomplete.");
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  const cose = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    Buffer.from([0x22, 0x58, 0x20]),
    y,
  ]);
  const credentialId = randomBytes(32);
  const registrationChallenge = encodeBase64Url(randomBytes(32));
  const registrationClientData = clientData(
    "webauthn.create",
    registrationChallenge,
    clientOverride.origin ?? ORIGIN,
    clientOverride.crossOrigin,
  );
  const registrationAuthData = Buffer.concat([
    createHash("sha256").update(RP_ID).digest(),
    Buffer.from([0x45, 0, 0, 0, 0]),
    Buffer.alloc(16),
    Buffer.from([0, credentialId.length]),
    credentialId,
    cose,
  ]);

  return {
    credentialId,
    registrationChallenge,
    registrationClientData,
    registrationAuthData,
    assertion(signCount: number) {
      const challenge = encodeBase64Url(randomBytes(32));
      const data = clientData(
        "webauthn.get",
        challenge,
        ORIGIN,
      );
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
      const signature = sign(
        "sha256",
        Buffer.concat([
          authenticatorData,
          createHash("sha256")
            .update(Buffer.from(data, "base64url"))
            .digest(),
        ]),
        keyPair.privateKey,
      );
      return {
        challenge,
        clientData: data,
        authenticatorData,
        signature,
      };
    },
  };
}

function clientData(
  type: "webauthn.create" | "webauthn.get",
  challenge: string,
  origin: string,
  crossOrigin?: boolean,
) {
  return encodeBase64Url(
    Buffer.from(
      JSON.stringify({
        type,
        challenge,
        origin,
        ...(crossOrigin === undefined ? {} : { crossOrigin }),
      }),
    ),
  );
}
