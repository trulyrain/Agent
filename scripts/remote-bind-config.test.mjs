import { describe, expect, it } from "vitest";

import {
  addressInCidr,
  canaryShutdownDelay,
  resolveRemoteBindConfig,
} from "./lib/remote-bind-config.mjs";

describe("AC-07C6 remote listener startup gate", () => {
  it("keeps loopback available without enabling remote bind", () => {
    const config = resolveRemoteBindConfig({ hostname: "127.0.0.1", port: 3100 });
    expect(config.remote).toBe(false);
    expect(config.isClientAllowed("127.0.0.1")).toBe(true);
    expect(config.isClientAllowed("192.168.1.2")).toBe(false);
  });

  it("rejects non-loopback bind without explicit activation or bounded canary", () => {
    expect(() => resolveRemoteBindConfig(
      { hostname: "100.70.1.5", port: 3100 },
      {},
    )).toThrow("disabled");
    expect(() => resolveRemoteBindConfig(
      { hostname: "100.70.1.5", port: 3100 },
      {
        ARI_REMOTE_BIND_ENABLED: "1",
        ARI_REMOTE_ORIGIN: "https://ari.private.test:3100",
        ARI_REMOTE_RP_ID: "ari.private.test",
        ARI_REMOTE_TRUSTED_CIDRS: "100.64.0.0/10",
        ARI_REMOTE_CANARY_MODE: "1",
        ARI_REMOTE_CANARY_EXPIRES_AT: new Date(Date.now() - 1_000).toISOString(),
      },
      { localAddresses: ["100.70.1.5"] },
    )).toThrow("canary approval");
    expect(() => resolveRemoteBindConfig(
      { hostname: "172.16.1.5", port: 3100 },
      {
        ARI_REMOTE_BIND_ENABLED: "1",
        ARI_REMOTE_ORIGIN: "https://ari.private.test:3100",
        ARI_REMOTE_RP_ID: "ari.private.test",
        ARI_REMOTE_TRUSTED_CIDRS: "172.16.0.0/8",
      },
      { localAddresses: ["172.16.1.5"] },
    )).toThrow("CIDR list");
    expect(() => resolveRemoteBindConfig(
      { hostname: "100.70.1.5", port: 3100 },
      {
        ARI_REMOTE_BIND_ENABLED: "1",
        ARI_REMOTE_ORIGIN: "https://ari.private.test",
        ARI_REMOTE_RP_ID: "ari.private.test",
        ARI_REMOTE_TRUSTED_CIDRS: "100.64.0.0/10",
      },
      { localAddresses: ["100.70.1.5"] },
    )).toThrow("origin port");
    expect(() => resolveRemoteBindConfig(
      { hostname: "100.70.1.5", port: 3100 },
      {
        ARI_REMOTE_BIND_ENABLED: "1",
        ARI_REMOTE_ORIGIN: "https://100.70.1.5:3100",
        ARI_REMOTE_RP_ID: "100.70.1.5",
        ARI_REMOTE_TRUSTED_CIDRS: "100.64.0.0/10",
      },
      { localAddresses: ["100.70.1.5"] },
    )).toThrow("exact HTTPS origin");
    expect(() => resolveRemoteBindConfig(
      { hostname: "100.70.1.5", port: 3100 },
      {
        ARI_REMOTE_BIND_ENABLED: "1",
        ARI_REMOTE_ORIGIN: "https://desktop-e8nsl1e:3100",
        ARI_REMOTE_RP_ID: "desktop-e8nsl1e",
        ARI_REMOTE_TRUSTED_CIDRS: "100.64.0.0/10",
      },
      { localAddresses: ["100.70.1.5"] },
    )).toThrow("exact HTTPS origin");
    expect(() => resolveRemoteBindConfig(
      { hostname: "192.168.1.20", port: 3100 },
      {
        ARI_REMOTE_BIND_ENABLED: "1",
        ARI_REMOTE_ORIGIN: "https://ari.private.test:3100",
        ARI_REMOTE_RP_ID: "ari.private.test",
        ARI_REMOTE_TRUSTED_CIDRS: "100.64.0.0/10",
      },
      { localAddresses: ["192.168.1.20"] },
    )).toThrow("inside the trusted overlay");
    expect(() => resolveRemoteBindConfig(
      { hostname: "100.70.1.5", port: 3100 },
      {
        ARI_REMOTE_BIND_ENABLED: "1",
        ARI_REMOTE_ORIGIN: "https://ari.private.test:3100",
        ARI_REMOTE_RP_ID: "ari.private.test",
        ARI_REMOTE_TRUSTED_CIDRS: "100.64.0.0/10",
      },
      { localAddresses: ["100.70.1.6"] },
    )).toThrow("local network interface");
  });

  it("never treats public addresses as part of a private overlay CIDR", () => {
    expect(addressInCidr("100.70.1.5", "100.64.0.0/10")).toBe(true);
    expect(addressInCidr("1.1.1.1", "100.64.0.0/10")).toBe(false);
  });

  it("turns the bounded canary expiry into a fail-closed shutdown delay", () => {
    expect(canaryShutdownDelay("2026-08-01T00:00:01.000Z", Date.parse("2026-08-01T00:00:00.000Z"))).toBe(1_000);
    expect(canaryShutdownDelay("2026-08-01T00:00:00.000Z", Date.parse("2026-08-01T00:00:01.000Z"))).toBe(1);
    expect(() => canaryShutdownDelay("invalid", 0)).toThrow("expiry");
  });
});
