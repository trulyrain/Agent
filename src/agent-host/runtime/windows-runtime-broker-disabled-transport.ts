import { payloadHash } from "../canonical";
import {
  WINDOWS_BROKER_DISABLED_PRODUCTION_CAPABILITIES,
  WINDOWS_RUNTIME_BROKER_ABI,
  WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES,
  WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
  decodeWindowsBrokerRequest,
  encodeWindowsBrokerResponse,
  type WindowsBrokerDescriptor,
  WindowsBrokerProtocolError,
  type WindowsBrokerResponse,
  type WindowsBrokerTransport,
} from "./windows-broker-protocol";
import {
  resolveWindowsRuntimeBrokerAddon,
  type VerifiedWindowsRuntimeBrokerAddon,
} from "./windows-runtime-broker-addon";
import {
  probeInstalledWindowsRuntimeBroker,
  type WindowsRuntimeBrokerBoundaryReceipt,
} from "./windows-runtime-broker-probe";

export interface DisabledInstalledWindowsBrokerAdapter {
  descriptor: WindowsBrokerDescriptor;
  transport: WindowsBrokerTransport;
  runtimeLaunchEnabled: false;
  productionReady: false;
}

export interface CreateDisabledInstalledWindowsBrokerAdapterOptions {
  resolveAddon?: () => VerifiedWindowsRuntimeBrokerAddon;
  probe?: () => Promise<WindowsRuntimeBrokerBoundaryReceipt>;
}

/**
 * Exposes the installed/authenticated service boundary to the existing strict
 * JSON protocol without claiming that a process-capable native transport
 * exists. Only broker.describe succeeds. Every controller method returns a
 * stable broker_disabled response and never reaches a spawn-capable path.
 */
export async function createDisabledInstalledWindowsBrokerAdapter(
  input: CreateDisabledInstalledWindowsBrokerAdapterOptions = {},
): Promise<DisabledInstalledWindowsBrokerAdapter> {
  if (
    (input.resolveAddon !== undefined &&
      typeof input.resolveAddon !== "function") ||
    (input.probe !== undefined && typeof input.probe !== "function")
  ) {
    throw new WindowsBrokerProtocolError("protocol_invalid");
  }
  const addon = (input.resolveAddon ?? resolveWindowsRuntimeBrokerAddon)();
  const receipt = await (
    input.probe ?? probeInstalledWindowsRuntimeBroker
  )();
  if (
    addon.runtimeLaunchEnabled !== false ||
    addon.productionReady !== false ||
    receipt.runtimeLaunchEnabled !== false ||
    receipt.productionReady !== false
  ) {
    throw new WindowsBrokerProtocolError("broker_attestation_invalid");
  }

  const authenticatedChannelBindingHash = payloadHash({
    schemaVersion: 1,
    boundaryKind: "windows-runtime-broker-probe-v5",
    addonSha256: addon.addonSha256,
    brokerProcessId: receipt.brokerProcessId,
    clientProcessId: receipt.clientProcessId,
    brokerCreationFileTime: receipt.brokerCreationFileTime,
    clientCreationFileTime: receipt.clientCreationFileTime,
    explicitDacl: receipt.explicitDacl,
    remoteClientsRejected: receipt.remoteClientsRejected,
    clientSidVerified: receipt.clientSidVerified,
    clientProcessVerified: receipt.clientProcessVerified,
    restrictedServiceSid: receipt.restrictedServiceSid,
    restrictedClientToken: receipt.restrictedClientToken,
    restrictedClientLaunch: receipt.restrictedClientLaunch,
  });
  const descriptor = Object.freeze({
    protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
    abi: WINDOWS_RUNTIME_BROKER_ABI,
    implementationKind: "native" as const,
    status: "disabled" as const,
    brokerInstanceId: payloadHash({
      schemaVersion: 1,
      brokerProcessId: receipt.brokerProcessId,
      brokerCreationFileTime: receipt.brokerCreationFileTime,
      addonSha256: addon.addonSha256,
    }),
    buildId: addon.addonSha256,
    authenticatedChannelBindingHash,
    maxFrameBytes: WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES,
    productionCapabilities:
      WINDOWS_BROKER_DISABLED_PRODUCTION_CAPABILITIES,
  }) satisfies WindowsBrokerDescriptor;

  const transport: WindowsBrokerTransport = async (requestFrame, context) => {
    if (context.signal.aborted) {
      throw new WindowsBrokerProtocolError("broker_unavailable", true);
    }
    const request = decodeWindowsBrokerRequest(requestFrame);
    if (
      request.requestId !== context.requestId ||
      request.method !== context.method
    ) {
      throw new WindowsBrokerProtocolError("protocol_invalid");
    }
    const response: WindowsBrokerResponse =
      request.method === "broker.describe"
        ? {
            protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
            abi: WINDOWS_RUNTIME_BROKER_ABI,
            requestId: request.requestId,
            broker: descriptor,
            ok: true,
            method: "broker.describe",
            result: descriptor,
          }
        : {
            protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
            abi: WINDOWS_RUNTIME_BROKER_ABI,
            requestId: request.requestId,
            broker: descriptor,
            ok: false,
            method: request.method,
            error: {
              code: "broker_disabled",
              retryable: false,
            },
          };
    return encodeWindowsBrokerResponse(response);
  };

  return Object.freeze({
    descriptor,
    transport,
    runtimeLaunchEnabled: false,
    productionReady: false,
  });
}
