import { resolveWindowsRuntimeBrokerAddon } from "./agent-host/runtime/windows-runtime-broker-addon";
import { parseWindowsRuntimeBrokerBoundaryReceipt } from "./agent-host/runtime/windows-runtime-broker-probe";

interface NativeWindowsProcessIdentityAddon {
  probeReceipt(): Buffer;
  processIdentityAlive(
    processId: number,
    creationFileTime: bigint,
  ): boolean;
}

export interface WindowsProcessIdentity {
  processId: number;
  creationFileTime: string;
}

export interface WindowsProcessIdentityClient {
  current(): WindowsProcessIdentity;
  isAlive(identity: WindowsProcessIdentity): boolean;
}

export class WindowsProcessIdentityError extends Error {
  constructor(readonly code: "process_identity_unavailable" | "process_identity_invalid") {
    super("The trusted Windows process identity check failed safely.");
    this.name = "WindowsProcessIdentityError";
  }
}

/**
 * Uses only the hash/ABI-verified Runtime Broker addon. The current identity
 * comes from the Broker-authenticated boundary receipt; liveness compares the
 * PID and Windows process creation FILETIME as one indivisible identity.
 */
export function createInstalledWindowsProcessIdentityClient(input: {
  addon?: NativeWindowsProcessIdentityAddon;
  expectedProcessId?: number;
} = {}): WindowsProcessIdentityClient {
  const expectedProcessId = input.expectedProcessId ?? process.pid;
  if (!validProcessId(expectedProcessId)) {
    throw new WindowsProcessIdentityError("process_identity_invalid");
  }
  const addon = input.addon ?? loadAddon();
  if (
    typeof addon.probeReceipt !== "function" ||
    typeof addon.processIdentityAlive !== "function"
  ) {
    throw new WindowsProcessIdentityError("process_identity_invalid");
  }

  return Object.freeze({
    current(): WindowsProcessIdentity {
      let source: Buffer | undefined;
      let frame: Buffer | undefined;
      try {
        source = addon.probeReceipt();
        if (!Buffer.isBuffer(source)) {
          throw new WindowsProcessIdentityError("process_identity_invalid");
        }
        frame = Buffer.from(source);
        source.fill(0);
        source = undefined;
        const receipt = parseWindowsRuntimeBrokerBoundaryReceipt(
          frame,
          expectedProcessId,
        );
        return Object.freeze({
          processId: receipt.clientProcessId,
          creationFileTime: receipt.clientCreationFileTime,
        });
      } catch (error) {
        if (error instanceof WindowsProcessIdentityError) throw error;
        throw new WindowsProcessIdentityError("process_identity_unavailable");
      } finally {
        source?.fill(0);
        frame?.fill(0);
      }
    },
    isAlive(identity: WindowsProcessIdentity): boolean {
      if (!validIdentity(identity)) {
        throw new WindowsProcessIdentityError("process_identity_invalid");
      }
      try {
        const result = addon.processIdentityAlive(
          identity.processId,
          BigInt(identity.creationFileTime),
        );
        if (typeof result !== "boolean") {
          throw new WindowsProcessIdentityError("process_identity_invalid");
        }
        return result;
      } catch (error) {
        if (error instanceof WindowsProcessIdentityError) throw error;
        throw new WindowsProcessIdentityError("process_identity_unavailable");
      }
    },
  });
}

function loadAddon(): NativeWindowsProcessIdentityAddon {
  try {
    const { addonPath } = resolveWindowsRuntimeBrokerAddon();
    return require(
      /* turbopackIgnore: true */ addonPath,
    ) as NativeWindowsProcessIdentityAddon;
  } catch {
    throw new WindowsProcessIdentityError("process_identity_unavailable");
  }
}

function validProcessId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= 0xffff_ffff
  );
}

function validIdentity(value: unknown): value is WindowsProcessIdentity {
  return (
    typeof value === "object" &&
    value !== null &&
    validProcessId((value as WindowsProcessIdentity).processId) &&
    typeof (value as WindowsProcessIdentity).creationFileTime === "string" &&
    /^[1-9][0-9]*$/u.test(
      (value as WindowsProcessIdentity).creationFileTime,
    )
  );
}
