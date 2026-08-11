import type { Duplex } from "node:stream";

import { resolveWindowsRuntimeBrokerAddon } from "./windows-runtime-broker-addon";

export const WINDOWS_RUNTIME_BROKER_PIPE =
  "\\\\.\\pipe\\AriRuntimeBroker-v2";
export const WINDOWS_RUNTIME_BROKER_PROBE_BYTES = 48;

const REQUEST = Buffer.from("ARI2PROBE", "ascii");
const RECEIPT_MAGIC = "ARIPROBE";
const RECEIPT_VERSION = 5;
const FLAG_EXPLICIT_DACL = 1 << 0;
const FLAG_REMOTE_REJECTED = 1 << 1;
const FLAG_CLIENT_SID_VERIFIED = 1 << 2;
const FLAG_CLIENT_PROCESS_VERIFIED = 1 << 3;
const FLAG_RESTRICTED_SERVICE_SID = 1 << 4;
const FLAG_RESTRICTED_CLIENT_TOKEN = 1 << 5;
const FLAG_RESTRICTED_CLIENT_LAUNCH = 1 << 6;
const REQUIRED_FLAGS =
  FLAG_EXPLICIT_DACL |
  FLAG_REMOTE_REJECTED |
  FLAG_CLIENT_SID_VERIFIED |
  FLAG_CLIENT_PROCESS_VERIFIED |
  FLAG_RESTRICTED_SERVICE_SID |
  FLAG_RESTRICTED_CLIENT_TOKEN |
  FLAG_RESTRICTED_CLIENT_LAUNCH;

export interface WindowsRuntimeBrokerBoundaryReceipt {
  schemaVersion: 1;
  serviceBoundaryReady: true;
  explicitDacl: true;
  remoteClientsRejected: true;
  clientSidVerified: true;
  clientProcessVerified: true;
  restrictedServiceSid: true;
  restrictedClientToken: true;
  restrictedClientLaunch: true;
  brokerProcessId: number;
  clientProcessId: number;
  brokerCreationFileTime: string;
  clientCreationFileTime: string;
  failureStage: 0;
  runtimeLaunchEnabled: false;
  productionReady: false;
}

export class WindowsRuntimeBrokerProbeError extends Error {
  constructor(
    readonly code:
      | "probe_unavailable"
      | "probe_timeout"
      | "probe_truncated"
      | "probe_invalid",
  ) {
    super("The Windows Runtime Broker boundary probe failed safely.");
    this.name = "WindowsRuntimeBrokerProbeError";
  }
}

export async function probeInstalledWindowsRuntimeBroker(input: {
  timeoutMs?: number;
  expectedClientProcessId?: number;
  open?: (pipePath: string) => Duplex;
  nativeProbe?: () => Buffer;
} = {}): Promise<WindowsRuntimeBrokerBoundaryReceipt> {
  const timeoutMs = input.timeoutMs ?? 5_000;
  const expectedClientProcessId = input.expectedClientProcessId ?? process.pid;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60_000 ||
    !Number.isInteger(expectedClientProcessId) ||
    expectedClientProcessId < 1 ||
    expectedClientProcessId > 0xffff_ffff ||
    (input.open !== undefined && typeof input.open !== "function") ||
    (input.nativeProbe !== undefined && typeof input.nativeProbe !== "function") ||
    (input.open !== undefined && input.nativeProbe !== undefined)
  ) {
    throw new WindowsRuntimeBrokerProbeError("probe_invalid");
  }
  let stream: Duplex | undefined;
  let frame: Buffer | undefined;
  try {
    if (input.open) {
      stream = input.open(WINDOWS_RUNTIME_BROKER_PIPE);
      frame = await exchangeProbe(stream, timeoutMs);
    } else {
      const value = (input.nativeProbe ?? loadNativeProbeAddon())();
      if (!Buffer.isBuffer(value)) {
        throw new WindowsRuntimeBrokerProbeError("probe_invalid");
      }
      frame = Buffer.from(value);
      value.fill(0);
    }
    return parseWindowsRuntimeBrokerBoundaryReceipt(
      frame,
      expectedClientProcessId,
    );
  } catch (error) {
    if (error instanceof WindowsRuntimeBrokerProbeError) throw error;
    const code =
      error instanceof Error &&
      "code" in error &&
      (error as Error & { code?: unknown }).code === "probe_timeout"
        ? "probe_timeout"
        : "probe_unavailable";
    throw new WindowsRuntimeBrokerProbeError(code);
  } finally {
    frame?.fill(0);
    stream?.destroy();
  }
}

interface NativeProbeAddon {
  probeReceipt(): Buffer;
}

function loadNativeProbeAddon(): () => Buffer {
  try {
    const { addonPath } = resolveWindowsRuntimeBrokerAddon();
    const addon = require(
      /* turbopackIgnore: true */ addonPath,
    ) as Partial<NativeProbeAddon>;
    if (typeof addon.probeReceipt !== "function") {
      throw new WindowsRuntimeBrokerProbeError("probe_unavailable");
    }
    return addon.probeReceipt.bind(addon);
  } catch (error) {
    if (error instanceof WindowsRuntimeBrokerProbeError) throw error;
    throw new WindowsRuntimeBrokerProbeError("probe_unavailable");
  }
}

function exchangeProbe(stream: Duplex, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let byteCount = 0;
    let settled = false;
    const timer = setTimeout(() => {
      finish(new WindowsRuntimeBrokerProbeError("probe_timeout"));
    }, timeoutMs);
    timer.unref?.();

    function cleanup(): void {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("error", onError);
      stream.off("end", onEnd);
      stream.off("close", onClose);
      for (const chunk of chunks) chunk.fill(0);
    }
    function finish(error?: Error, value?: Buffer): void {
      if (settled) {
        value?.fill(0);
        return;
      }
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value!);
    }
    function onData(chunk: Buffer): void {
      const owned = Buffer.from(chunk);
      chunks.push(owned);
      byteCount += owned.byteLength;
      if (byteCount > WINDOWS_RUNTIME_BROKER_PROBE_BYTES) {
        finish(new WindowsRuntimeBrokerProbeError("probe_invalid"));
        return;
      }
      if (byteCount === WINDOWS_RUNTIME_BROKER_PROBE_BYTES) {
        const frame = Buffer.concat(chunks, byteCount);
        finish(undefined, frame);
      }
    }
    function onError(): void {
      finish(new WindowsRuntimeBrokerProbeError("probe_unavailable"));
    }
    function onEnd(): void {
      finish(new WindowsRuntimeBrokerProbeError("probe_truncated"));
    }
    function onClose(): void {
      if (!settled) onEnd();
    }

    stream.on("data", onData);
    stream.once("error", onError);
    stream.once("end", onEnd);
    stream.once("close", onClose);
    stream.write(REQUEST, (error) => {
      if (error) onError();
    });
  });
}

export function parseWindowsRuntimeBrokerBoundaryReceipt(
  frame: Buffer,
  expectedClientProcessId: number,
): WindowsRuntimeBrokerBoundaryReceipt {
  if (frame.byteLength !== WINDOWS_RUNTIME_BROKER_PROBE_BYTES) {
    throw new WindowsRuntimeBrokerProbeError("probe_truncated");
  }
  const magic = frame.toString("ascii", 0, 8);
  const version = frame.readUInt32LE(8);
  const flags = frame.readUInt32LE(12);
  const brokerProcessId = frame.readUInt32LE(16);
  const clientProcessId = frame.readUInt32LE(20);
  const brokerCreationFileTime = frame.readBigUInt64LE(24);
  const clientCreationFileTime = frame.readBigUInt64LE(32);
  const failureStage = frame.readUInt32LE(40);
  if (
    magic !== RECEIPT_MAGIC ||
    version !== RECEIPT_VERSION ||
    (flags & REQUIRED_FLAGS) !== REQUIRED_FLAGS ||
    brokerProcessId === 0 ||
    clientProcessId !== expectedClientProcessId ||
    brokerCreationFileTime === 0n ||
    clientCreationFileTime === 0n ||
    failureStage !== 0 ||
    frame.readUInt32LE(44) !== 0
  ) {
    throw new WindowsRuntimeBrokerProbeError("probe_invalid");
  }
  return Object.freeze({
    schemaVersion: 1,
    serviceBoundaryReady: true,
    explicitDacl: true,
    remoteClientsRejected: true,
    clientSidVerified: true,
    clientProcessVerified: true,
    restrictedServiceSid: true,
    restrictedClientToken: true,
    restrictedClientLaunch: true,
    brokerProcessId,
    clientProcessId,
    brokerCreationFileTime: brokerCreationFileTime.toString(),
    clientCreationFileTime: clientCreationFileTime.toString(),
    failureStage: 0,
    runtimeLaunchEnabled: false,
    productionReady: false,
  });
}
