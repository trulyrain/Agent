import { afterEach, describe, expect, it } from "vitest";

import {
  addressInCidr,
  assertRemoteNetworkRequest,
  remoteNetworkPolicy,
} from "./remote-network-policy";
import {
  consumeRemotePairingInvitation,
  createRemotePairingInvitation,
  resetRemotePairingInvitationsForTest,
} from "./remote-pairing-invitations";

const original = {
  enabled: process.env.ARI_REMOTE_BIND_ENABLED,
  origin: process.env.ARI_REMOTE_ORIGIN,
  rpId: process.env.ARI_REMOTE_RP_ID,
  cidrs: process.env.ARI_REMOTE_TRUSTED_CIDRS,
};

afterEach(() => {
  setEnvironment("ARI_REMOTE_BIND_ENABLED", original.enabled);
  setEnvironment("ARI_REMOTE_ORIGIN", original.origin);
  setEnvironment("ARI_REMOTE_RP_ID", original.rpId);
  setEnvironment("ARI_REMOTE_TRUSTED_CIDRS", original.cidrs);
  resetRemotePairingInvitationsForTest();
});

describe("AC-07C6 remote network policy", () => {
  it("fails closed by default and accepts only bounded private CIDRs", () => {
    delete process.env.ARI_REMOTE_BIND_ENABLED;
    expect(remoteNetworkPolicy()).toEqual({ enabled: false, trustedCidrs: [] });
    expect(addressInCidr("100.70.2.3", "100.64.0.0/10")).toBe(true);
    expect(addressInCidr("8.8.8.8", "100.64.0.0/10")).toBe(false);
    expect(() => remoteNetworkPolicy({
      ARI_REMOTE_BIND_ENABLED: "1",
      ARI_REMOTE_ORIGIN: "https://ari.example.test:3100",
      ARI_REMOTE_RP_ID: "ari.example.test",
      ARI_REMOTE_TRUSTED_CIDRS: "0.0.0.0/0",
    })).toThrow("private overlay");
    expect(() => remoteNetworkPolicy({
      ARI_REMOTE_BIND_ENABLED: "1",
      ARI_REMOTE_ORIGIN: "https://ari.example.test:3100",
      ARI_REMOTE_RP_ID: "ari.example.test",
      ARI_REMOTE_TRUSTED_CIDRS: "172.16.0.0/8",
    })).toThrow("private overlay");
    expect(() => remoteNetworkPolicy({
      ARI_REMOTE_BIND_ENABLED: "1",
      ARI_REMOTE_ORIGIN: "https://100.70.1.5:3100",
      ARI_REMOTE_RP_ID: "100.70.1.5",
      ARI_REMOTE_TRUSTED_CIDRS: "100.64.0.0/10",
    })).toThrow("exact HTTPS origin");
    expect(() => remoteNetworkPolicy({
      ARI_REMOTE_BIND_ENABLED: "1",
      ARI_REMOTE_ORIGIN: "https://desktop-e8nsl1e:3100",
      ARI_REMOTE_RP_ID: "desktop-e8nsl1e",
      ARI_REMOTE_TRUSTED_CIDRS: "100.64.0.0/10",
    })).toThrow("exact HTTPS origin");
  });

  it("requires exact HTTPS origin and injected direct client address", () => {
    process.env.ARI_REMOTE_BIND_ENABLED = "1";
    process.env.ARI_REMOTE_ORIGIN = "https://ari.private.test:3100";
    process.env.ARI_REMOTE_RP_ID = "ari.private.test";
    process.env.ARI_REMOTE_TRUSTED_CIDRS = "100.64.0.0/10";
    const request = new Request("https://ari.private.test:3100/api/remote/inbox", {
      headers: {
        host: "ari.private.test:3100",
        origin: "https://ari.private.test:3100",
        "sec-fetch-site": "same-origin",
        "x-ari-client-address": "100.70.1.2",
      },
    });
    expect(assertRemoteNetworkRequest(request)).toMatchObject({ enabled: true });
    expect(() => assertRemoteNetworkRequest(new Request(request, {
      headers: { ...Object.fromEntries(request.headers), "x-forwarded-for": "100.70.1.2" },
    }))).toThrow("origin");
    expect(() => assertRemoteNetworkRequest(new Request(request, {
      headers: { ...Object.fromEntries(request.headers), "x-ari-client-address": "8.8.8.8" },
    }))).toThrow("outside");
  });

  it("consumes a pairing invitation exactly once and rejects expiry", () => {
    const issued = createRemotePairingInvitation(1_000);
    expect(() => consumeRemotePairingInvitation(issued.token, 2_000)).not.toThrow();
    expect(() => consumeRemotePairingInvitation(issued.token, 2_000)).toThrow("invalid or expired");
    const expired = createRemotePairingInvitation(1_000);
    expect(() => consumeRemotePairingInvitation(expired.token, 301_001)).toThrow("invalid or expired");
  });
});

function setEnvironment(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
