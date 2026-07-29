import { describe, expect, it, vi } from "vitest";

import { sha256 } from "../canonical";
import {
  authenticatedChannelFromLocalAttestation,
  sealWindowsBrokerLocalChannelAttestation,
  windowsBrokerLocalChannelAttestationSchema,
  type WindowsBrokerLocalChannelAttestationPayload,
} from "./windows-broker-local-channel";

describe("Windows Broker authenticated local channel contract", () => {
  it("seals only an explicit local DACL and restricted service SID binding", () => {
    const sealed = sealWindowsBrokerLocalChannelAttestation(payload());
    expect(sealed).toMatchObject({
      schemaVersion: 1,
      transport: "windows-named-pipe-v1",
      pipeScope: "local-machine-only",
      remoteClientsRejected: true,
      explicitDacl: true,
      defaultDaclUsed: false,
      brokerServiceSidType: "restricted",
    });
    expect(sealed.bindingHash).toMatch(/^[a-f0-9]{64}$/u);

    const verifier = vi.fn(async () => true);
    expect(
      authenticatedChannelFromLocalAttestation(sealed, verifier),
    ).toEqual({
      schemaVersion: 1,
      bindingHash: sealed.bindingHash,
      verifyBrokerAttestation: verifier,
    });
  });

  it("rejects default DACL, remote access, unrestricted service SID, and raw pipe metadata", () => {
    for (const mutation of [
      { defaultDaclUsed: true },
      { explicitDacl: false },
      { remoteClientsRejected: false },
      { pipeScope: "network" },
      { brokerServiceSidType: "unrestricted" },
      { pipeName: "private-pipe-name-canary" },
      { brokerServiceSid: "raw-service-sid-canary" },
      { connectionNonce: "raw-connection-nonce-canary" },
    ]) {
      expect(() =>
        sealWindowsBrokerLocalChannelAttestation({
          ...payload(),
          ...mutation,
        } as WindowsBrokerLocalChannelAttestationPayload),
      ).toThrow();
    }
  });

  it("rejects any binding mutation or unknown field after sealing", () => {
    const sealed = sealWindowsBrokerLocalChannelAttestation(payload());
    expect(
      windowsBrokerLocalChannelAttestationSchema.safeParse({
        ...sealed,
        hostProcessId: sealed.hostProcessId + 1,
      }).success,
    ).toBe(false);
    expect(
      windowsBrokerLocalChannelAttestationSchema.safeParse({
        ...sealed,
        bindingHash: sha256("forged-binding"),
      }).success,
    ).toBe(false);
    expect(
      windowsBrokerLocalChannelAttestationSchema.safeParse({
        ...sealed,
        credential: "credential-canary",
      }).success,
    ).toBe(false);
  });
});

function payload(): WindowsBrokerLocalChannelAttestationPayload {
  return {
    schemaVersion: 1,
    transport: "windows-named-pipe-v1",
    pipeScope: "local-machine-only",
    remoteClientsRejected: true,
    explicitDacl: true,
    defaultDaclUsed: false,
    brokerServiceSidType: "restricted",
    brokerServiceSidHash: sha256("broker-service-sid"),
    hostLogonSidHash: sha256("host-logon-sid"),
    brokerProcessId: 2100,
    brokerProcessCreationTime: "2026-07-22T00:00:00.000Z",
    hostProcessId: 2200,
    hostProcessCreationTime: "2026-07-22T00:00:01.000Z",
    brokerInstanceId: "broker_instance_1234567890123456789012345",
    brokerBuildHash: sha256("broker-build"),
    connectionNonceHash: sha256("connection-nonce"),
    issuedAt: "2026-07-22T00:00:02.000Z",
  };
}
