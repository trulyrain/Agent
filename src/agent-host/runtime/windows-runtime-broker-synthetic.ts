import { resolveWindowsRuntimeBrokerAddon } from "./windows-runtime-broker-addon";

export const WINDOWS_SYNTHETIC_CONTROLLER_RECEIPT_BYTES = 192;

const RECEIPT_MAGIC = "ARICTRL1";
const RECEIPT_VERSION = 1;
const REQUIRED_FLAGS = 0b111_1111;
const MAXIMUM_ACTIVE_PROCESSES = 64;

const OPERATIONS = {
  prepare: 1,
  resume: 2,
  terminate: 3,
  query: 4,
} as const;

const STATES = {
  1: "armed-suspended",
  2: "running",
  3: "terminating",
  4: "empty",
} as const;

export type WindowsSyntheticControllerOperation = keyof typeof OPERATIONS;
export type WindowsSyntheticControllerState =
  (typeof STATES)[keyof typeof STATES];

export interface WindowsSyntheticControllerReceipt {
  schemaVersion: 1;
  operation: WindowsSyntheticControllerOperation;
  state: WindowsSyntheticControllerState;
  brokerProcessId: number;
  clientProcessId: number;
  rootProcessId: number;
  brokerCreationFileTime: string;
  clientCreationFileTime: string;
  rootCreationFileTime: string;
  controllerId: string;
  controllerVersion: number;
  activeProcessCount: number;
  armNonce: string | null;
  emptyProof: string | null;
  authenticatedBoundary: true;
  syntheticOnly: true;
  runtimeLaunchEnabled: false;
  productionReady: false;
  realProviderCalls: 0;
}

export class WindowsSyntheticControllerError extends Error {
  constructor(
    readonly code:
      | "controller_unavailable"
      | "controller_invalid"
      | "controller_rejected",
  ) {
    super("The synthetic Windows Runtime Broker audit failed safely.");
    this.name = "WindowsSyntheticControllerError";
  }
}

interface NativeSyntheticControllerAddon {
  prepareSyntheticReceipt(): Buffer;
  resumeSyntheticReceipt(
    controllerId: Buffer,
    armNonce: Buffer,
    expectedControllerVersion: number,
  ): Buffer;
  terminateSyntheticReceipt(
    controllerId: Buffer,
    expectedControllerVersion: number,
  ): Buffer;
  querySyntheticReceipt(
    controllerId: Buffer,
    expectedControllerVersion: number,
  ): Buffer;
  processIdentityAlive(
    processId: number,
    creationFileTime: bigint,
  ): boolean;
}

export interface WindowsSyntheticControllerClient {
  prepare(): WindowsSyntheticControllerReceipt;
  resume(input: {
    controllerId: string;
    armNonce: string;
    expectedControllerVersion: number;
  }): WindowsSyntheticControllerReceipt;
  terminate(input: {
    controllerId: string;
    expectedControllerVersion: number;
  }): WindowsSyntheticControllerReceipt;
  query(input: {
    controllerId: string;
    expectedControllerVersion: number;
  }): WindowsSyntheticControllerReceipt;
  isExactRootProcessAlive(
    receipt: WindowsSyntheticControllerReceipt,
  ): boolean;
}

export function createInstalledWindowsSyntheticControllerClient(input: {
  addon?: NativeSyntheticControllerAddon;
  expectedClientProcessId?: number;
} = {}): WindowsSyntheticControllerClient {
  const expectedClientProcessId =
    input.expectedClientProcessId ?? process.pid;
  if (
    !Number.isInteger(expectedClientProcessId) ||
    expectedClientProcessId < 1 ||
    expectedClientProcessId > 0xffff_ffff
  ) {
    throw new WindowsSyntheticControllerError("controller_invalid");
  }
  const addon = input.addon ?? loadAddon();
  assertAddon(addon);

  const invoke = (
    operation: WindowsSyntheticControllerOperation,
    callback: () => Buffer,
  ): WindowsSyntheticControllerReceipt => {
    let frame: Buffer | undefined;
    try {
      const value = callback();
      if (!Buffer.isBuffer(value)) {
        throw new WindowsSyntheticControllerError("controller_invalid");
      }
      frame = Buffer.from(value);
      value.fill(0);
      return parseWindowsSyntheticControllerReceipt(
        frame,
        operation,
        expectedClientProcessId,
      );
    } catch (error) {
      if (error instanceof WindowsSyntheticControllerError) throw error;
      throw new WindowsSyntheticControllerError("controller_unavailable");
    } finally {
      frame?.fill(0);
    }
  };

  return Object.freeze({
    prepare: () => invoke("prepare", () => addon.prepareSyntheticReceipt()),
    resume: (command: {
      controllerId: string;
      armNonce: string;
      expectedControllerVersion: number;
    }) => {
      const controllerId = decodeCapability(command.controllerId);
      const armNonce = decodeCapability(command.armNonce);
      const version = checkedVersion(command.expectedControllerVersion);
      try {
        return invoke("resume", () =>
          addon.resumeSyntheticReceipt(controllerId, armNonce, version),
        );
      } finally {
        controllerId.fill(0);
        armNonce.fill(0);
      }
    },
    terminate: (command: {
      controllerId: string;
      expectedControllerVersion: number;
    }) => {
      const controllerId = decodeCapability(command.controllerId);
      const version = checkedVersion(command.expectedControllerVersion);
      try {
        return invoke("terminate", () =>
          addon.terminateSyntheticReceipt(controllerId, version),
        );
      } finally {
        controllerId.fill(0);
      }
    },
    query: (command: {
      controllerId: string;
      expectedControllerVersion: number;
    }) => {
      const controllerId = decodeCapability(command.controllerId);
      const version = checkedVersion(command.expectedControllerVersion);
      try {
        return invoke("query", () =>
          addon.querySyntheticReceipt(controllerId, version),
        );
      } finally {
        controllerId.fill(0);
      }
    },
    isExactRootProcessAlive: (
      receipt: WindowsSyntheticControllerReceipt,
    ) => {
      if (
        !receipt ||
        receipt.schemaVersion !== 1 ||
        !Number.isInteger(receipt.rootProcessId) ||
        receipt.rootProcessId < 1 ||
        !/^[1-9][0-9]*$/u.test(receipt.rootCreationFileTime)
      ) {
        throw new WindowsSyntheticControllerError("controller_invalid");
      }
      try {
        const alive = addon.processIdentityAlive(
          receipt.rootProcessId,
          BigInt(receipt.rootCreationFileTime),
        );
        if (typeof alive !== "boolean") {
          throw new WindowsSyntheticControllerError("controller_invalid");
        }
        return alive;
      } catch (error) {
        if (error instanceof WindowsSyntheticControllerError) throw error;
        throw new WindowsSyntheticControllerError("controller_unavailable");
      }
    },
  });
}

export function parseWindowsSyntheticControllerReceipt(
  frame: Buffer,
  expectedOperation: WindowsSyntheticControllerOperation,
  expectedClientProcessId: number,
): WindowsSyntheticControllerReceipt {
  if (
    !Buffer.isBuffer(frame) ||
    frame.byteLength !== WINDOWS_SYNTHETIC_CONTROLLER_RECEIPT_BYTES ||
    !(expectedOperation in OPERATIONS) ||
    !Number.isInteger(expectedClientProcessId) ||
    expectedClientProcessId < 1 ||
    expectedClientProcessId > 0xffff_ffff
  ) {
    throw new WindowsSyntheticControllerError("controller_invalid");
  }
  const magic = frame.toString("ascii", 0, 8);
  const version = frame.readUInt32LE(8);
  const operation = frame.readUInt32LE(12);
  const status = frame.readUInt32LE(16);
  const flags = frame.readUInt32LE(20);
  const brokerProcessId = frame.readUInt32LE(24);
  const clientProcessId = frame.readUInt32LE(28);
  const rootProcessId = frame.readUInt32LE(32);
  const stateCode = frame.readUInt32LE(36) as keyof typeof STATES;
  const controllerVersion = frame.readUInt32LE(40);
  const activeProcessCount = frame.readUInt32LE(44);
  const brokerCreationFileTime = frame.readBigUInt64LE(48);
  const clientCreationFileTime = frame.readBigUInt64LE(56);
  const rootCreationFileTime = frame.readBigUInt64LE(64);
  const controllerId = frame.subarray(72, 104);
  const armNonce = frame.subarray(104, 136);
  const emptyProof = frame.subarray(136, 168);
  const failureStage = frame.readUInt32LE(168);
  const reserved = frame.subarray(172, 192);
  const state = STATES[stateCode];
  const allReservedZero = reserved.every((value) => value === 0);
  const controllerIdPresent = controllerId.some((value) => value !== 0);
  const armNoncePresent = armNonce.some((value) => value !== 0);
  const emptyProofPresent = emptyProof.some((value) => value !== 0);
  if (status !== 0) {
    throw new WindowsSyntheticControllerError("controller_rejected");
  }
  if (
    magic !== RECEIPT_MAGIC ||
    version !== RECEIPT_VERSION ||
    operation !== OPERATIONS[expectedOperation] ||
    flags !== REQUIRED_FLAGS ||
    brokerProcessId === 0 ||
    clientProcessId !== expectedClientProcessId ||
    rootProcessId === 0 ||
    !state ||
    controllerVersion === 0 ||
    activeProcessCount > MAXIMUM_ACTIVE_PROCESSES ||
    brokerCreationFileTime === 0n ||
    clientCreationFileTime === 0n ||
    rootCreationFileTime === 0n ||
    !controllerIdPresent ||
    failureStage !== 0 ||
    !allReservedZero ||
    (state === "armed-suspended") !== armNoncePresent ||
    (state === "empty") !== emptyProofPresent ||
    (state === "empty" && activeProcessCount !== 0) ||
    ((state === "armed-suspended" || state === "running") &&
      activeProcessCount !== 1) ||
    (expectedOperation === "prepare" && state !== "armed-suspended") ||
    (expectedOperation === "resume" && state !== "running") ||
    (expectedOperation === "terminate" && state !== "empty")
  ) {
    throw new WindowsSyntheticControllerError("controller_invalid");
  }
  return Object.freeze({
    schemaVersion: 1,
    operation: expectedOperation,
    state,
    brokerProcessId,
    clientProcessId,
    rootProcessId,
    brokerCreationFileTime: brokerCreationFileTime.toString(),
    clientCreationFileTime: clientCreationFileTime.toString(),
    rootCreationFileTime: rootCreationFileTime.toString(),
    controllerId: controllerId.toString("base64url"),
    controllerVersion,
    activeProcessCount,
    armNonce: armNoncePresent ? armNonce.toString("base64url") : null,
    emptyProof: emptyProofPresent
      ? emptyProof.toString("base64url")
      : null,
    authenticatedBoundary: true,
    syntheticOnly: true,
    runtimeLaunchEnabled: false,
    productionReady: false,
    realProviderCalls: 0,
  });
}

function loadAddon(): NativeSyntheticControllerAddon {
  try {
    const { addonPath } = resolveWindowsRuntimeBrokerAddon();
    return require(addonPath) as NativeSyntheticControllerAddon;
  } catch {
    throw new WindowsSyntheticControllerError("controller_unavailable");
  }
}

function assertAddon(
  addon: Partial<NativeSyntheticControllerAddon>,
): asserts addon is NativeSyntheticControllerAddon {
  if (
    typeof addon?.prepareSyntheticReceipt !== "function" ||
    typeof addon.resumeSyntheticReceipt !== "function" ||
    typeof addon.terminateSyntheticReceipt !== "function" ||
    typeof addon.querySyntheticReceipt !== "function" ||
    typeof addon.processIdentityAlive !== "function"
  ) {
    throw new WindowsSyntheticControllerError("controller_unavailable");
  }
}

function decodeCapability(value: string): Buffer {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/u.test(value)
  ) {
    throw new WindowsSyntheticControllerError("controller_invalid");
  }
  const decoded = Buffer.from(value, "base64url");
  if (
    decoded.byteLength !== 32 ||
    decoded.every((byte) => byte === 0) ||
    decoded.toString("base64url") !== value
  ) {
    decoded.fill(0);
    throw new WindowsSyntheticControllerError("controller_invalid");
  }
  return decoded;
}

function checkedVersion(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 0xffff_ffff) {
    throw new WindowsSyntheticControllerError("controller_invalid");
  }
  return value;
}
