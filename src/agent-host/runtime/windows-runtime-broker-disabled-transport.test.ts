import { describe, expect, it } from "vitest";

import {
  WINDOWS_RUNTIME_BROKER_ABI,
  WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
  WindowsBrokerProtocolClient,
  WindowsBrokerProtocolError,
  decodeWindowsBrokerResponse,
  encodeWindowsBrokerRequest,
  type WindowsBrokerTransportContext,
} from "./windows-broker-protocol";
import {
  createDisabledInstalledWindowsBrokerAdapter,
} from "./windows-runtime-broker-disabled-transport";

const ADDON_HASH = "a".repeat(64);

describe("installed Windows Runtime Broker launch-disabled adapter", () => {
  it("describes the authenticated installed boundary without enabling launch", async () => {
    const adapter = await adapterFixture();
    const client = new WindowsBrokerProtocolClient({
      transport: adapter.transport,
      expectedBuildId: ADDON_HASH,
      requestId: () => "request-describe",
    });

    await expect(client.describe()).resolves.toEqual(adapter.descriptor);
    expect(adapter.descriptor).toMatchObject({
      implementationKind: "native",
      status: "disabled",
      buildId: ADDON_HASH,
      productionCapabilities: {
        authenticatedHostChannel: "disabled",
        pinnedBundle: "disabled",
        durableControllerJournal: "disabled",
        currentFenceAttestation: "disabled",
        crashTakeover: "disabled",
      },
    });
    expect(adapter.runtimeLaunchEnabled).toBe(false);
    expect(adapter.productionReady).toBe(false);
  });

  it("blocks prepare after describe without sending a controller mutation", async () => {
    const adapter = await adapterFixture();
    const methods: string[] = [];
    const client = new WindowsBrokerProtocolClient({
      expectedBuildId: ADDON_HASH,
      requestId: () => "request-prepare",
      transport: async (frame, context) => {
        methods.push(context.method);
        return adapter.transport(frame, context);
      },
    });

    await expect(
      client.prepareAndBind({
        operationId: "operation-1",
        sessionId: "session-1",
        generation: 1,
        bundleId: "codex-bundle",
        bundleHash: "b".repeat(64),
        launchIdentityHash: "c".repeat(64),
        ownerHostId: "host-1",
        ownerHostCreationTime: "2026-07-23T00:00:00.000Z",
        schedulerLeaseName: "scheduler-1",
        schedulerEpoch: 1,
        effectiveSandbox: "read-only",
      }),
    ).rejects.toMatchObject({ code: "broker_disabled" });
    expect(methods).toEqual(["broker.describe"]);
  });

  it("returns broker_disabled to a direct controller frame", async () => {
    const adapter = await adapterFixture();
    const request = {
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      requestId: "request-direct",
      method: "controller.query-empty" as const,
      params: {
        operationId: "operation-direct",
        controllerId: "d".repeat(43),
        brokerInstanceId: adapter.descriptor.brokerInstanceId,
        buildId: adapter.descriptor.buildId,
        sessionId: "session-direct",
        generation: 1,
        bundleId: "codex-bundle",
        bundleHash: "b".repeat(64),
        launchIdentityHash: "c".repeat(64),
        rootPid: 1234,
        rootCreationTime: "2026-07-23T00:00:00.000Z",
        ownerHostId: "host-1",
        ownerHostCreationTime: "2026-07-23T00:00:00.000Z",
        schedulerLeaseName: "scheduler-1",
        schedulerEpoch: 1,
        expectedControllerVersion: 1,
      },
    };
    const frame = encodeWindowsBrokerRequest(request);
    const responseFrame = await adapter.transport(
      frame,
      contextFor(request.requestId, request.method),
    );
    try {
      expect(decodeWindowsBrokerResponse(responseFrame)).toMatchObject({
        ok: false,
        method: "controller.query-empty",
        error: { code: "broker_disabled", retryable: false },
      });
    } finally {
      frame.fill(0);
      responseFrame.fill(0);
    }
  });

  it("rejects mismatched transport context and aborted calls", async () => {
    const adapter = await adapterFixture();
    const frame = encodeWindowsBrokerRequest({
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      requestId: "request-context",
      method: "broker.describe",
      params: {},
    });
    const wrong = contextFor("different-request", "broker.describe");
    await expect(adapter.transport(frame, wrong)).rejects.toMatchObject({
      code: "protocol_invalid",
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      adapter.transport(frame, {
        ...contextFor("request-context", "broker.describe"),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "broker_unavailable" });
    frame.fill(0);
  });

  it("rejects malformed dependencies before probing", async () => {
    await expect(
      createDisabledInstalledWindowsBrokerAdapter({
        resolveAddon: "invalid" as never,
      }),
    ).rejects.toBeInstanceOf(WindowsBrokerProtocolError);
  });
});

async function adapterFixture() {
  return createDisabledInstalledWindowsBrokerAdapter({
    resolveAddon: () => ({
      addonPath: "C:\\Program Files\\Ari Runtime Broker\\addons\\a\\client.node",
      addonSha256: ADDON_HASH,
      manifestPath: "C:\\Program Files\\Ari Runtime Broker\\addons\\a\\manifest.json",
      trustMode: "installed",
      runtimeLaunchEnabled: false,
      productionReady: false,
    }),
    probe: async () => ({
      schemaVersion: 1,
      serviceBoundaryReady: true,
      explicitDacl: true,
      remoteClientsRejected: true,
      clientSidVerified: true,
      clientProcessVerified: true,
      restrictedServiceSid: true,
      restrictedClientToken: true,
      restrictedClientLaunch: true,
      brokerProcessId: 1234,
      clientProcessId: 5678,
      brokerCreationFileTime: "134292371636357108",
      clientCreationFileTime: "134292492447157952",
      failureStage: 0,
      runtimeLaunchEnabled: false,
      productionReady: false,
    }),
  });
}

function contextFor(
  requestId: string,
  method: WindowsBrokerTransportContext["method"],
): WindowsBrokerTransportContext {
  return {
    requestId,
    method,
    signal: new AbortController().signal,
  };
}
