import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify,
} from "node:crypto";

import { z } from "zod";

import { AgentHostConflictError } from "../errors";

const BASE64URL = /^[A-Za-z0-9_-]+$/u;
const HASH = /^[a-f0-9]{64}$/u;
const ES256 = -7;
const EC2 = 2;
const P256 = 1;
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_BS = 0x10;
const FLAG_AT = 0x40;

const collectedClientDataSchema = z
  .object({
    type: z.enum(["webauthn.create", "webauthn.get"]),
    challenge: z.string().regex(BASE64URL).max(512),
    origin: z.string().url().max(512),
    crossOrigin: z.boolean().optional(),
    topOrigin: z.string().url().max(512).optional(),
  })
  .passthrough();

export interface WebAuthnRegistrationInput {
  expectedChallengeHash: string;
  expectedOrigin: string;
  expectedRpId: string;
  credentialId: string;
  clientDataJson: string;
  authenticatorData: string;
}

export interface VerifiedWebAuthnRegistration {
  credentialIdHash: string;
  publicKeyCose: string;
  algorithm: typeof ES256;
  signCount: number;
}

export interface WebAuthnAssertionInput {
  expectedChallengeHash: string;
  expectedOrigin: string;
  expectedRpId: string;
  expectedCredentialIdHash: string;
  publicKeyCose: string;
  algorithm: number;
  previousSignCount: number;
  credentialId: string;
  clientDataJson: string;
  authenticatorData: string;
  signature: string;
}

export interface VerifiedWebAuthnAssertion {
  signCount: number;
}

export function verifyWebAuthnRegistration(
  input: WebAuthnRegistrationInput,
): VerifiedWebAuthnRegistration {
  assertHash(input.expectedChallengeHash);
  const clientData = verifyClientData(
    input.clientDataJson,
    "webauthn.create",
    input.expectedChallengeHash,
    input.expectedOrigin,
  );
  const authenticatorData = decodeBase64Url(input.authenticatorData);
  const parsed = parseAuthenticatorData(
    authenticatorData,
    input.expectedRpId,
    true,
  );
  const credentialId = decodeBase64Url(input.credentialId);
  if (
    !parsed.credentialId ||
    !constantTimeEqual(parsed.credentialId, credentialId)
  ) {
    throw invalidProof("Credential ID does not match authenticator data.");
  }
  if (!parsed.publicKeyCose) {
    throw invalidProof("Authenticator data does not include a public key.");
  }
  parseCoseEs256PublicKey(parsed.publicKeyCose);
  // Parsing client data before the authenticator data is intentional: both
  // bindings must be validated before any durable credential is created.
  void clientData;
  return {
    credentialIdHash: sha256Hex(credentialId),
    publicKeyCose: encodeBase64Url(parsed.publicKeyCose),
    algorithm: ES256,
    signCount: parsed.signCount,
  };
}

export function verifyWebAuthnAssertion(
  input: WebAuthnAssertionInput,
): VerifiedWebAuthnAssertion {
  assertHash(input.expectedChallengeHash);
  assertHash(input.expectedCredentialIdHash);
  if (input.algorithm !== ES256) {
    throw invalidProof("The stored WebAuthn algorithm is not supported.");
  }
  const clientDataJson = decodeBase64Url(input.clientDataJson);
  verifyClientDataBytes(
    clientDataJson,
    "webauthn.get",
    input.expectedChallengeHash,
    input.expectedOrigin,
  );
  const credentialId = decodeBase64Url(input.credentialId);
  if (
    !constantTimeEqual(
      Buffer.from(input.expectedCredentialIdHash, "hex"),
      createHash("sha256").update(credentialId).digest(),
    )
  ) {
    throw invalidProof("The assertion credential is not registered.");
  }
  const authenticatorData = decodeBase64Url(input.authenticatorData);
  const parsed = parseAuthenticatorData(
    authenticatorData,
    input.expectedRpId,
    false,
  );
  const publicKey = coseEs256PublicKey(
    decodeBase64Url(input.publicKeyCose),
  );
  const signed = Buffer.concat([
    authenticatorData,
    createHash("sha256").update(clientDataJson).digest(),
  ]);
  if (
    !verify(
      "sha256",
      signed,
      publicKey,
      decodeBase64Url(input.signature),
    )
  ) {
    throw invalidProof("The WebAuthn assertion signature is invalid.");
  }
  if (
    (input.previousSignCount !== 0 || parsed.signCount !== 0) &&
    parsed.signCount <= input.previousSignCount
  ) {
    throw invalidProof(
      "The WebAuthn signature counter did not advance.",
    );
  }
  return { signCount: parsed.signCount };
}

export function webAuthnChallengeHash(challenge: string): string {
  return sha256Hex(decodeBase64Url(challenge));
}

export function encodeBase64Url(value: Uint8Array): string {
  return Buffer.from(value).toString("base64url");
}

export function decodeBase64Url(value: string): Buffer {
  if (!value || !BASE64URL.test(value) || value.length > 16_384) {
    throw invalidProof("A WebAuthn binary value is invalid.");
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) {
    throw invalidProof("A WebAuthn binary value is not canonical.");
  }
  return decoded;
}

function verifyClientData(
  encoded: string,
  type: "webauthn.create" | "webauthn.get",
  expectedChallengeHash: string,
  expectedOrigin: string,
) {
  return verifyClientDataBytes(
    decodeBase64Url(encoded),
    type,
    expectedChallengeHash,
    expectedOrigin,
  );
}

function verifyClientDataBytes(
  bytes: Buffer,
  type: "webauthn.create" | "webauthn.get",
  expectedChallengeHash: string,
  expectedOrigin: string,
) {
  if (bytes.length === 0 || bytes.length > 16_384) {
    throw invalidProof("WebAuthn client data has an invalid size.");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalidProof("WebAuthn client data is not valid UTF-8 JSON.");
  }
  const parsed = collectedClientDataSchema.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.type !== type ||
    parsed.data.origin !== expectedOrigin ||
    parsed.data.crossOrigin === true ||
    parsed.data.topOrigin !== undefined
  ) {
    throw invalidProof("WebAuthn client data binding is invalid.");
  }
  const actualChallengeHash = createHash("sha256")
    .update(decodeBase64Url(parsed.data.challenge))
    .digest();
  if (
    !constantTimeEqual(
      Buffer.from(expectedChallengeHash, "hex"),
      actualChallengeHash,
    )
  ) {
    throw invalidProof("The WebAuthn challenge does not match.");
  }
  return parsed.data;
}

function parseAuthenticatorData(
  value: Buffer,
  expectedRpId: string,
  registration: boolean,
) {
  if (value.length < 37 || value.length > 16_384) {
    throw invalidProof("Authenticator data has an invalid size.");
  }
  const expectedRpIdHash = createHash("sha256")
    .update(expectedRpId, "utf8")
    .digest();
  if (!constantTimeEqual(value.subarray(0, 32), expectedRpIdHash)) {
    throw invalidProof("The WebAuthn RP ID hash does not match.");
  }
  const flags = value[32] ?? 0;
  if ((flags & FLAG_UP) === 0 || (flags & FLAG_UV) === 0) {
    throw invalidProof("User presence and verification are required.");
  }
  if ((flags & FLAG_BS) !== 0 && (flags & FLAG_BE) === 0) {
    throw invalidProof("Authenticator backup flags are inconsistent.");
  }
  const hasAttestedCredentialData = (flags & FLAG_AT) !== 0;
  if (registration !== hasAttestedCredentialData) {
    throw invalidProof(
      registration
        ? "Registration authenticator data is missing attested credential data."
        : "Assertion authenticator data unexpectedly contains attestation data.",
    );
  }
  const signCount = value.readUInt32BE(33);
  if (!registration) {
    return { signCount };
  }
  if (value.length < 55) {
    throw invalidProof("Attested credential data is truncated.");
  }
  const credentialIdLength = value.readUInt16BE(53);
  const credentialIdStart = 55;
  const credentialIdEnd = credentialIdStart + credentialIdLength;
  if (
    credentialIdLength < 16 ||
    credentialIdLength > 1_024 ||
    credentialIdEnd >= value.length
  ) {
    throw invalidProof("The attested credential ID is invalid.");
  }
  const cose = readCoseItem(value, credentialIdEnd);
  return {
    signCount,
    credentialId: value.subarray(credentialIdStart, credentialIdEnd),
    publicKeyCose: value.subarray(credentialIdEnd, cose.end),
  };
}

function coseEs256PublicKey(cose: Buffer) {
  const key = parseCoseEs256PublicKey(cose);
  try {
    return createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: encodeBase64Url(key.x),
        y: encodeBase64Url(key.y),
      },
      format: "jwk",
    });
  } catch {
    throw invalidProof("The WebAuthn public key is invalid.");
  }
}

function parseCoseEs256PublicKey(cose: Buffer) {
  const parsed = readCoseItem(cose, 0);
  if (parsed.end !== cose.length) {
    throw invalidProof("The WebAuthn COSE key has trailing data.");
  }
  const kty = parsed.values.get(1);
  const alg = parsed.values.get(3);
  const crv = parsed.values.get(-1);
  const x = parsed.values.get(-2);
  const y = parsed.values.get(-3);
  if (
    kty !== EC2 ||
    alg !== ES256 ||
    crv !== P256 ||
    !Buffer.isBuffer(x) ||
    !Buffer.isBuffer(y) ||
    x.length !== 32 ||
    y.length !== 32 ||
    parsed.values.size !== 5
  ) {
    throw invalidProof("Only a canonical ES256 P-256 COSE key is allowed.");
  }
  return { x, y };
}

function readCoseItem(source: Buffer, start: number) {
  const mapHead = readHead(source, start);
  if (mapHead.major !== 5 || mapHead.value < 1 || mapHead.value > 16) {
    throw invalidProof("The WebAuthn COSE key must be a bounded map.");
  }
  let offset = mapHead.end;
  const values = new Map<number, number | Buffer>();
  for (let index = 0; index < mapHead.value; index += 1) {
    const keyHead = readHead(source, offset);
    const key = integerFromHead(keyHead);
    offset = keyHead.end;
    if (values.has(key)) {
      throw invalidProof("The WebAuthn COSE key contains duplicate labels.");
    }
    const valueHead = readHead(source, offset);
    if (valueHead.major === 0 || valueHead.major === 1) {
      values.set(key, integerFromHead(valueHead));
      offset = valueHead.end;
      continue;
    }
    if (valueHead.major !== 2 || valueHead.value > 128) {
      throw invalidProof("The WebAuthn COSE key contains an invalid value.");
    }
    const end = valueHead.end + valueHead.value;
    if (end > source.length) {
      throw invalidProof("The WebAuthn COSE key is truncated.");
    }
    values.set(key, source.subarray(valueHead.end, end));
    offset = end;
  }
  return { values, end: offset };
}

function readHead(source: Buffer, offset: number) {
  if (offset >= source.length) {
    throw invalidProof("The WebAuthn CBOR value is truncated.");
  }
  const first = source[offset]!;
  const major = first >> 5;
  const additional = first & 0x1f;
  if (additional < 24) {
    return { major, value: additional, end: offset + 1 };
  }
  if (additional === 24 && offset + 1 < source.length) {
    const value = source[offset + 1]!;
    if (value < 24) {
      throw invalidProof("The WebAuthn CBOR value is not canonical.");
    }
    return { major, value, end: offset + 2 };
  }
  if (additional === 25 && offset + 2 < source.length) {
    const value = source.readUInt16BE(offset + 1);
    if (value <= 0xff) {
      throw invalidProof("The WebAuthn CBOR value is not canonical.");
    }
    return { major, value, end: offset + 3 };
  }
  if (additional === 26 && offset + 4 < source.length) {
    const value = source.readUInt32BE(offset + 1);
    if (value <= 0xffff) {
      throw invalidProof("The WebAuthn CBOR value is not canonical.");
    }
    return { major, value, end: offset + 5 };
  }
  throw invalidProof("The WebAuthn CBOR value is unsupported.");
}

function integerFromHead(head: {
  major: number;
  value: number;
  end: number;
}) {
  if (head.major === 0) return head.value;
  if (head.major === 1) return -1 - head.value;
  throw invalidProof("The WebAuthn COSE key label is invalid.");
}

function sha256Hex(value: Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

function assertHash(value: string) {
  if (!HASH.test(value)) {
    throw invalidProof("A WebAuthn binding hash is invalid.");
  }
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array) {
  return (
    left.length === right.length &&
    timingSafeEqual(Buffer.from(left), Buffer.from(right))
  );
}

function invalidProof(message: string) {
  return new AgentHostConflictError(message);
}
