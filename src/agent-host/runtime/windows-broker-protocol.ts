import { randomBytes, randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";

import { z } from "zod";

import { payloadHash, sha256 } from "../canonical";

export const WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION = 1 as const;
export const WINDOWS_RUNTIME_BROKER_ABI =
  "ari.windows-runtime-broker.v1" as const;
export const WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES = 64 * 1024;

const MAX_CONTROLLERS = 128;
const MAX_COMMANDS = 1_024;
const MAX_PROCESS_IDS = 1_024;
const DEFAULT_TRANSPORT_TIMEOUT_MS = 5_000;
const DEFAULT_VERIFIER_TIMEOUT_MS = 2_000;
const DEFAULT_MAX_IN_FLIGHT = 32;
const HARD_TIMEOUT_MS = 60_000;
const HARD_MAX_IN_FLIGHT = 128;
const WINDOWS_DWORD_MAX = 0xffff_ffff;
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const OPAQUE_CAPABILITY = /^[A-Za-z0-9_-]{32,160}$/;
const OPAQUE_NONCE = /^[A-Za-z0-9_-]{43,160}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const identifierSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(SAFE_IDENTIFIER);
const opaqueCapabilitySchema = z
  .string()
  .min(32)
  .max(160)
  .regex(OPAQUE_CAPABILITY);
const opaqueNonceSchema = z
  .string()
  .min(43)
  .max(160)
  .regex(OPAQUE_NONCE);
const sha256HexSchema = z.string().length(64).regex(SHA256_HEX);
const positiveSafeIntegerSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
const windowsProcessIdSchema = z
  .number()
  .int()
  .positive()
  .max(WINDOWS_DWORD_MAX);
const timestampSchema = z
  .string()
  .min(20)
  .max(40)
  .regex(TIMESTAMP)
  .refine(
    (value) => Number.isFinite(Date.parse(value)),
    "Timestamp must be a valid ISO-8601 instant.",
  );

export const windowsBrokerImplementationKindSchema = z.enum([
  "native",
  "fake",
]);
export const windowsBrokerStatusSchema = z.enum(["ready", "disabled"]);
export const windowsBrokerProductionCapabilitiesSchema = z
  .object({
    authenticatedHostChannel: z.enum([
      "disabled",
      "authenticated-local-v1",
    ]),
    pinnedBundle: z.enum(["disabled", "pinned-bundle-v1"]),
    durableControllerJournal: z.enum([
      "disabled",
      "durable-controller-journal-v1",
    ]),
    currentFenceAttestation: z.enum([
      "disabled",
      "current-fence-attestation-v1",
    ]),
    crashTakeover: z.enum(["disabled", "crash-takeover-v1"]),
  })
  .strict();

/**
 * Explicitly fail-closed P0 contract. A future native adapter may advertise
 * the ready values only after an authenticated Host channel, pinned bundle,
 * durable controller journal, current-fence attestation, and crash-takeover
 * journal exist; none is implemented by this module.
 */
export const WINDOWS_BROKER_DISABLED_PRODUCTION_CAPABILITIES = Object.freeze({
  authenticatedHostChannel: "disabled" as const,
  pinnedBundle: "disabled" as const,
  durableControllerJournal: "disabled" as const,
  currentFenceAttestation: "disabled" as const,
  crashTakeover: "disabled" as const,
});
export const windowsBrokerControllerStateSchema = z.enum([
  "armed-suspended",
  "running",
  "terminating",
  "empty",
]);

export const windowsBrokerDescriptorSchema = z
  .object({
    protocolVersion: z.literal(WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION),
    abi: z.literal(WINDOWS_RUNTIME_BROKER_ABI),
    implementationKind: windowsBrokerImplementationKindSchema,
    status: windowsBrokerStatusSchema,
    brokerInstanceId: opaqueCapabilitySchema,
    buildId: sha256HexSchema,
    authenticatedChannelBindingHash: sha256HexSchema.nullable(),
    maxFrameBytes: z.literal(WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES),
    productionCapabilities: windowsBrokerProductionCapabilitiesSchema,
  })
  .strict();

export type WindowsBrokerDescriptor = z.infer<
  typeof windowsBrokerDescriptorSchema
>;

export const windowsBrokerControllerSchema = z
  .object({
    schemaVersion: z.literal(1),
    controllerId: opaqueCapabilitySchema,
    brokerInstanceId: opaqueCapabilitySchema,
    buildId: sha256HexSchema,
    sessionId: identifierSchema,
    generation: positiveSafeIntegerSchema,
    bundleId: identifierSchema,
    bundleHash: sha256HexSchema,
    launchIdentityHash: sha256HexSchema,
    ownerHostId: identifierSchema,
    ownerHostCreationTime: timestampSchema,
    schedulerLeaseName: identifierSchema,
    schedulerEpoch: positiveSafeIntegerSchema,
    rootPid: windowsProcessIdSchema,
    rootCreationTime: timestampSchema,
    state: windowsBrokerControllerStateSchema,
    controllerVersion: positiveSafeIntegerSchema,
  })
  .strict();

export type WindowsBrokerController = z.infer<
  typeof windowsBrokerControllerSchema
>;

export const windowsBrokerDurableArmProofSchema = z
  .object({
    schemaVersion: z.literal(1),
    controllerId: opaqueCapabilitySchema,
    brokerInstanceId: opaqueCapabilitySchema,
    buildId: sha256HexSchema,
    sessionId: identifierSchema,
    generation: positiveSafeIntegerSchema,
    bundleId: identifierSchema,
    bundleHash: sha256HexSchema,
    launchIdentityHash: sha256HexSchema,
    rootPid: windowsProcessIdSchema,
    rootCreationTime: timestampSchema,
    ownerHostId: identifierSchema,
    ownerHostCreationTime: timestampSchema,
    schedulerLeaseName: identifierSchema,
    schedulerEpoch: positiveSafeIntegerSchema,
    preparedControllerVersion: positiveSafeIntegerSchema,
    armNonceHash: sha256HexSchema,
    durableReceiptHash: sha256HexSchema,
    committedAt: timestampSchema,
  })
  .strict();

export type WindowsBrokerDurableArmProof = z.infer<
  typeof windowsBrokerDurableArmProofSchema
>;

export const windowsBrokerRecoveryClaimSchema = z
  .object({
    schemaVersion: z.literal(1),
    controllerId: opaqueCapabilitySchema,
    brokerInstanceId: opaqueCapabilitySchema,
    buildId: sha256HexSchema,
    bundleId: identifierSchema,
    bundleHash: sha256HexSchema,
    launchIdentityHash: sha256HexSchema,
    sessionId: identifierSchema,
    generation: positiveSafeIntegerSchema,
    rootPid: windowsProcessIdSchema,
    rootCreationTime: timestampSchema,
    priorOwnerHostId: identifierSchema,
    priorOwnerHostCreationTime: timestampSchema,
    priorSchedulerLeaseName: identifierSchema,
    priorSchedulerEpoch: positiveSafeIntegerSchema,
    priorControllerVersion: positiveSafeIntegerSchema,
    recoveryOwnerId: identifierSchema,
    recoveryOwnerCreationTime: timestampSchema,
    recoveryEpoch: positiveSafeIntegerSchema,
    recoveryNonce: opaqueNonceSchema,
    durableClaimHash: sha256HexSchema,
    claimedAt: timestampSchema,
  })
  .strict();

export type WindowsBrokerRecoveryClaim = z.infer<
  typeof windowsBrokerRecoveryClaimSchema
>;

const windowsBrokerEmptyProofPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    proofKind: z.enum([
      "windows-job-empty-v1",
      "fake-controller-empty-v1",
    ]),
    controllerId: opaqueCapabilitySchema,
    brokerInstanceId: opaqueCapabilitySchema,
    buildId: sha256HexSchema,
    bundleHash: sha256HexSchema,
    launchIdentityHash: sha256HexSchema,
    sessionId: identifierSchema,
    generation: positiveSafeIntegerSchema,
    originalOwnerHostId: identifierSchema,
    originalOwnerHostCreationTime: timestampSchema,
    originalSchedulerLeaseName: identifierSchema,
    originalSchedulerEpoch: positiveSafeIntegerSchema,
    rootPid: windowsProcessIdSchema,
    rootCreationTime: timestampSchema,
    controllerVersion: positiveSafeIntegerSchema,
    ownerAuthorityRevoked: z.literal(true),
    activeProcessCount: z.literal(0),
    processIds: z.array(windowsProcessIdSchema).length(0),
    recoveryOwnerId: identifierSchema.optional(),
    recoveryEpoch: positiveSafeIntegerSchema.optional(),
    recoveryClaimHash: sha256HexSchema.nullable(),
    issuedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.recoveryOwnerId === undefined) !==
      (value.recoveryEpoch === undefined)
    ) {
      context.addIssue({
        code: "custom",
        message: "Recovery provenance must be complete or absent.",
      });
    }
  });

export const windowsBrokerEmptyProofSchema =
  windowsBrokerEmptyProofPayloadSchema
    .and(
      z
        .object({
          proofPayloadHash: sha256HexSchema,
          brokerProof: opaqueNonceSchema,
        })
        .strict(),
    )
    .superRefine((value, context) => {
      if (
        payloadHash(emptyProofPayload(value)) !== value.proofPayloadHash
      ) {
        context.addIssue({
          code: "custom",
          message: "The empty proof payload hash does not match.",
        });
      }
    });

export type WindowsBrokerEmptyProof = z.infer<
  typeof windowsBrokerEmptyProofSchema
>;

export const windowsBrokerPrepareParamsSchema = z
  .object({
    operationId: identifierSchema,
    expectedBrokerInstanceId: opaqueCapabilitySchema,
    expectedBuildId: sha256HexSchema,
    sessionId: identifierSchema,
    generation: positiveSafeIntegerSchema,
    bundleId: identifierSchema,
    bundleHash: sha256HexSchema,
    launchIdentityHash: sha256HexSchema,
    ownerHostId: identifierSchema,
    ownerHostCreationTime: timestampSchema,
    schedulerLeaseName: identifierSchema,
    schedulerEpoch: positiveSafeIntegerSchema,
    effectiveSandbox: z.literal("read-only"),
  })
  .strict();

export type WindowsBrokerPrepareParams = z.infer<
  typeof windowsBrokerPrepareParamsSchema
>;
export type WindowsBrokerPrepareInput = Omit<
  WindowsBrokerPrepareParams,
  "expectedBrokerInstanceId" | "expectedBuildId"
>;

export const windowsBrokerResumeParamsSchema = z
  .object({
    operationId: identifierSchema,
    controllerId: opaqueCapabilitySchema,
    armNonce: opaqueNonceSchema,
    durableArmProof: windowsBrokerDurableArmProofSchema,
  })
  .strict();

export type WindowsBrokerResumeParams = z.infer<
  typeof windowsBrokerResumeParamsSchema
>;

export const windowsBrokerTerminateParamsSchema = z
  .object({
    operationId: identifierSchema,
    controllerId: opaqueCapabilitySchema,
    brokerInstanceId: opaqueCapabilitySchema,
    buildId: sha256HexSchema,
    sessionId: identifierSchema,
    generation: positiveSafeIntegerSchema,
    bundleId: identifierSchema,
    bundleHash: sha256HexSchema,
    launchIdentityHash: sha256HexSchema,
    rootPid: windowsProcessIdSchema,
    rootCreationTime: timestampSchema,
    ownerHostId: identifierSchema,
    ownerHostCreationTime: timestampSchema,
    schedulerLeaseName: identifierSchema,
    schedulerEpoch: positiveSafeIntegerSchema,
    expectedControllerVersion: positiveSafeIntegerSchema,
    reason: z.enum(["cancel", "timeout", "shutdown", "startup-failure"]),
  })
  .strict();

export type WindowsBrokerTerminateParams = z.infer<
  typeof windowsBrokerTerminateParamsSchema
>;

export const windowsBrokerQueryEmptyParamsSchema = z
  .object({
    operationId: identifierSchema,
    controllerId: opaqueCapabilitySchema,
    brokerInstanceId: opaqueCapabilitySchema,
    buildId: sha256HexSchema,
    sessionId: identifierSchema,
    generation: positiveSafeIntegerSchema,
    bundleId: identifierSchema,
    bundleHash: sha256HexSchema,
    launchIdentityHash: sha256HexSchema,
    rootPid: windowsProcessIdSchema,
    rootCreationTime: timestampSchema,
    ownerHostId: identifierSchema,
    ownerHostCreationTime: timestampSchema,
    schedulerLeaseName: identifierSchema,
    schedulerEpoch: positiveSafeIntegerSchema,
    expectedControllerVersion: positiveSafeIntegerSchema,
  })
  .strict();

export type WindowsBrokerQueryEmptyParams = z.infer<
  typeof windowsBrokerQueryEmptyParamsSchema
>;

export const windowsBrokerRecoverRevokeParamsSchema = z
  .object({
    operationId: identifierSchema,
    controllerId: opaqueCapabilitySchema,
    recoveryClaim: windowsBrokerRecoveryClaimSchema,
  })
  .strict();

export type WindowsBrokerRecoverRevokeParams = z.infer<
  typeof windowsBrokerRecoverRevokeParamsSchema
>;

export const windowsBrokerPrepareResultSchema = z
  .object({
    controller: windowsBrokerControllerSchema.extend({
      state: z.literal("armed-suspended"),
    }),
    armNonce: opaqueNonceSchema,
    replayed: z.boolean(),
  })
  .strict();

export type WindowsBrokerPrepareResult = z.infer<
  typeof windowsBrokerPrepareResultSchema
>;

export const windowsBrokerControllerResultSchema = z
  .object({
    controller: windowsBrokerControllerSchema,
    activeProcessCount: z
      .number()
      .int()
      .nonnegative()
      .max(MAX_PROCESS_IDS),
    processIds: z.array(windowsProcessIdSchema).max(MAX_PROCESS_IDS),
    emptyProof: windowsBrokerEmptyProofSchema.optional(),
    replayed: z.boolean(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.activeProcessCount !== value.processIds.length) {
      context.addIssue({
        code: "custom",
        message: "The process count does not match the bounded process list.",
      });
    }
    if (new Set(value.processIds).size !== value.processIds.length) {
      context.addIssue({
        code: "custom",
        message: "The process list cannot contain duplicate identities.",
      });
    }
    if (value.controller.state === "empty") {
      if (
        value.activeProcessCount !== 0 ||
        value.processIds.length !== 0 ||
        !value.emptyProof ||
        value.emptyProof.controllerId !== value.controller.controllerId ||
        value.emptyProof.brokerInstanceId !==
          value.controller.brokerInstanceId ||
        value.emptyProof.buildId !== value.controller.buildId ||
        value.emptyProof.bundleHash !== value.controller.bundleHash ||
        value.emptyProof.launchIdentityHash !==
          value.controller.launchIdentityHash ||
        value.emptyProof.sessionId !== value.controller.sessionId ||
        value.emptyProof.generation !== value.controller.generation ||
        value.emptyProof.originalOwnerHostId !==
          value.controller.ownerHostId ||
        value.emptyProof.originalOwnerHostCreationTime !==
          value.controller.ownerHostCreationTime ||
        value.emptyProof.originalSchedulerLeaseName !==
          value.controller.schedulerLeaseName ||
        value.emptyProof.originalSchedulerEpoch !==
          value.controller.schedulerEpoch ||
        value.emptyProof.rootPid !== value.controller.rootPid ||
        value.emptyProof.rootCreationTime !==
          value.controller.rootCreationTime ||
        value.emptyProof.controllerVersion !==
          value.controller.controllerVersion
      ) {
        context.addIssue({
          code: "custom",
          message: "An empty controller requires its exact empty proof.",
        });
      }
    } else if (value.emptyProof) {
      context.addIssue({
        code: "custom",
        message: "A non-empty controller cannot carry an empty proof.",
      });
    }
  });

export type WindowsBrokerControllerResult = z.infer<
  typeof windowsBrokerControllerResultSchema
>;

export const windowsBrokerErrorCodeSchema = z.enum([
  "broker_unavailable",
  "broker_disabled",
  "broker_not_native",
  "broker_prerequisite_unavailable",
  "broker_capacity",
  "broker_timeout",
  "broker_attestation_invalid",
  "broker_reconciliation_required",
  "broker_abi_mismatch",
  "broker_build_mismatch",
  "protocol_version_mismatch",
  "protocol_frame_too_large",
  "protocol_invalid",
  "controller_not_found",
  "controller_conflict",
  "controller_state_invalid",
  "arm_proof_required",
  "arm_proof_invalid",
  "recovery_claim_invalid",
  "broker_proof_invalid",
  "broker_internal_error",
]);

export type WindowsBrokerErrorCode = z.infer<
  typeof windowsBrokerErrorCodeSchema
>;

const brokerMethodSchema = z.enum([
  "broker.describe",
  "controller.prepare-and-bind",
  "controller.resume",
  "controller.terminate",
  "controller.query-empty",
  "controller.recover-revoke",
]);

const requestBase = {
  protocolVersion: z.literal(WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION),
  abi: z.literal(WINDOWS_RUNTIME_BROKER_ABI),
  requestId: identifierSchema,
};

const describeRequestSchema = z
  .object({
    ...requestBase,
    method: z.literal("broker.describe"),
    params: z.object({}).strict(),
  })
  .strict();
const prepareRequestSchema = z
  .object({
    ...requestBase,
    method: z.literal("controller.prepare-and-bind"),
    params: windowsBrokerPrepareParamsSchema,
  })
  .strict();
const resumeRequestSchema = z
  .object({
    ...requestBase,
    method: z.literal("controller.resume"),
    params: windowsBrokerResumeParamsSchema,
  })
  .strict();
const terminateRequestSchema = z
  .object({
    ...requestBase,
    method: z.literal("controller.terminate"),
    params: windowsBrokerTerminateParamsSchema,
  })
  .strict();
const queryEmptyRequestSchema = z
  .object({
    ...requestBase,
    method: z.literal("controller.query-empty"),
    params: windowsBrokerQueryEmptyParamsSchema,
  })
  .strict();
const recoverRevokeRequestSchema = z
  .object({
    ...requestBase,
    method: z.literal("controller.recover-revoke"),
    params: windowsBrokerRecoverRevokeParamsSchema,
  })
  .strict();

export const windowsBrokerRequestSchema = z.discriminatedUnion("method", [
  describeRequestSchema,
  prepareRequestSchema,
  resumeRequestSchema,
  terminateRequestSchema,
  queryEmptyRequestSchema,
  recoverRevokeRequestSchema,
]);

export type WindowsBrokerRequest = z.infer<
  typeof windowsBrokerRequestSchema
>;

const responseBase = {
  protocolVersion: z.literal(WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION),
  abi: z.literal(WINDOWS_RUNTIME_BROKER_ABI),
  requestId: identifierSchema,
  broker: windowsBrokerDescriptorSchema,
};

const describeSuccessSchema = z
  .object({
    ...responseBase,
    ok: z.literal(true),
    method: z.literal("broker.describe"),
    result: windowsBrokerDescriptorSchema,
  })
  .strict();
const prepareSuccessSchema = z
  .object({
    ...responseBase,
    ok: z.literal(true),
    method: z.literal("controller.prepare-and-bind"),
    result: windowsBrokerPrepareResultSchema,
  })
  .strict();
const resumeSuccessSchema = z
  .object({
    ...responseBase,
    ok: z.literal(true),
    method: z.literal("controller.resume"),
    result: windowsBrokerControllerResultSchema,
  })
  .strict();
const terminateSuccessSchema = z
  .object({
    ...responseBase,
    ok: z.literal(true),
    method: z.literal("controller.terminate"),
    result: windowsBrokerControllerResultSchema,
  })
  .strict();
const queryEmptySuccessSchema = z
  .object({
    ...responseBase,
    ok: z.literal(true),
    method: z.literal("controller.query-empty"),
    result: windowsBrokerControllerResultSchema,
  })
  .strict();
const recoverRevokeSuccessSchema = z
  .object({
    ...responseBase,
    ok: z.literal(true),
    method: z.literal("controller.recover-revoke"),
    result: windowsBrokerControllerResultSchema,
  })
  .strict();
const failureResponseSchema = z
  .object({
    ...responseBase,
    ok: z.literal(false),
    method: brokerMethodSchema,
    error: z
      .object({
        code: windowsBrokerErrorCodeSchema,
        retryable: z.boolean(),
      })
      .strict(),
  })
  .strict();

export const windowsBrokerResponseSchema = z.union([
  describeSuccessSchema,
  prepareSuccessSchema,
  resumeSuccessSchema,
  terminateSuccessSchema,
  queryEmptySuccessSchema,
  recoverRevokeSuccessSchema,
  failureResponseSchema,
]);

export type WindowsBrokerResponse = z.infer<
  typeof windowsBrokerResponseSchema
>;

const ERROR_MESSAGES: Readonly<Record<WindowsBrokerErrorCode, string>> =
  Object.freeze({
    broker_unavailable: "The Windows Runtime Broker is unavailable.",
    broker_disabled: "The Windows Runtime Broker is disabled.",
    broker_not_native:
      "A synthetic Windows Runtime Broker cannot be used for production execution.",
    broker_prerequisite_unavailable:
      "The Windows Runtime Broker production prerequisites are unavailable.",
    broker_capacity: "The Windows Runtime Broker is at capacity.",
    broker_timeout: "The Windows Runtime Broker operation timed out.",
    broker_attestation_invalid:
      "The Windows Runtime Broker attestation is invalid.",
    broker_reconciliation_required:
      "The Windows Runtime Broker outcome requires reconciliation.",
    broker_abi_mismatch: "The Windows Runtime Broker ABI does not match.",
    broker_build_mismatch: "The Windows Runtime Broker build does not match.",
    protocol_version_mismatch:
      "The Windows Runtime Broker protocol version does not match.",
    protocol_frame_too_large:
      "The Windows Runtime Broker frame exceeds its safety limit.",
    protocol_invalid: "The Windows Runtime Broker frame is invalid.",
    controller_not_found: "The Windows Runtime controller does not exist.",
    controller_conflict: "The Windows Runtime controller request conflicts.",
    controller_state_invalid:
      "The Windows Runtime controller is not in the required state.",
    arm_proof_required:
      "A durable arm proof is required before the suspended process can resume.",
    arm_proof_invalid: "The durable arm proof is invalid.",
    recovery_claim_invalid: "The Runtime recovery claim is invalid.",
    broker_proof_invalid: "The Windows Runtime Broker proof is invalid.",
    broker_internal_error: "The Windows Runtime Broker failed safely.",
  });

export class WindowsBrokerProtocolError extends Error {
  constructor(
    readonly code: WindowsBrokerErrorCode,
    readonly retryable = false,
    options?: ErrorOptions,
  ) {
    super(ERROR_MESSAGES[code], options);
    this.name = "WindowsBrokerProtocolError";
  }
}

export function decodeWindowsBrokerRequest(
  frame: Uint8Array,
): WindowsBrokerRequest {
  return parseWindowsBrokerFrame(frame, windowsBrokerRequestSchema);
}

export function decodeWindowsBrokerResponse(
  frame: Uint8Array,
): WindowsBrokerResponse {
  return parseWindowsBrokerFrame(frame, windowsBrokerResponseSchema);
}

export function encodeWindowsBrokerRequest(
  value: unknown,
): Uint8Array {
  return encodeWindowsBrokerFrame(value, windowsBrokerRequestSchema);
}

export function encodeWindowsBrokerResponse(
  value: unknown,
): Uint8Array {
  return encodeWindowsBrokerFrame(value, windowsBrokerResponseSchema);
}

export interface WindowsBrokerOperationContext {
  readonly signal: AbortSignal;
}

export interface WindowsBrokerTransportContext
  extends WindowsBrokerOperationContext {
  readonly requestId: string;
  readonly method: WindowsBrokerRequest["method"];
}

export type WindowsBrokerTransport = (
  request: Uint8Array,
  context: WindowsBrokerTransportContext,
) => Promise<Uint8Array>;

export type WindowsBrokerTransportClose = (
  reason: "timeout" | "protocol-failure",
  context: Omit<WindowsBrokerTransportContext, "signal">,
) => void | Promise<void>;

export type WindowsBrokerEmptyProofVerifier = (
  proof: WindowsBrokerEmptyProof,
  broker: WindowsBrokerDescriptor,
  context: WindowsBrokerOperationContext,
) => boolean | Promise<boolean>;

export type WindowsBrokerAttestationVerifier = (
  broker: WindowsBrokerDescriptor,
  context: WindowsBrokerOperationContext,
) => boolean | Promise<boolean>;

export interface WindowsBrokerAuthenticatedChannel {
  readonly schemaVersion: 1;
  readonly bindingHash: string;
  readonly verifyBrokerAttestation: WindowsBrokerAttestationVerifier;
}

interface SyntheticTestAuthorityBinding {
  brokerInstanceId: string;
  buildId: string;
}

const SYNTHETIC_TEST_AUTHORITIES = new WeakMap<
  object,
  SyntheticTestAuthorityBinding
>();
const EXPLICIT_WINDOWS_BROKER_TEST_RUNTIME =
  process.env.NODE_ENV === "test" && process.env.VITEST === "true";
const WINDOWS_BROKER_TEST_RUNTIME_GATES = new WeakSet<object>();
const WINDOWS_BROKER_TEST_GATE_BRAND: unique symbol = Symbol(
  "ari.windows-broker.test-runtime-gate",
);

export interface WindowsBrokerTestRuntimeGate {
  readonly [WINDOWS_BROKER_TEST_GATE_BRAND]: true;
}

/** @internal Test builds only; production runtimes fail closed. */
export function issueWindowsBrokerTestRuntimeGate(): WindowsBrokerTestRuntimeGate {
  if (!EXPLICIT_WINDOWS_BROKER_TEST_RUNTIME) {
    throw protocolError("broker_not_native");
  }
  const gate = Object.freeze(Object.create(null) as object);
  WINDOWS_BROKER_TEST_RUNTIME_GATES.add(gate);
  return gate as WindowsBrokerTestRuntimeGate;
}

export interface WindowsBrokerProtocolClientOptions {
  transport?: WindowsBrokerTransport;
  closeTransport?: WindowsBrokerTransportClose;
  expectedBuildId: string;
  syntheticTestAuthority?: object;
  authenticatedChannel?: WindowsBrokerAuthenticatedChannel;
  verifyEmptyProof?: WindowsBrokerEmptyProofVerifier;
  transportTimeoutMs?: number;
  proofVerifierTimeoutMs?: number;
  maxInFlight?: number;
  requestId?: () => string;
}

export class WindowsBrokerProtocolClient {
  readonly #transport?: WindowsBrokerTransport;
  readonly #closeTransport?: WindowsBrokerTransportClose;
  readonly #expectedBuildId: string;
  readonly #syntheticTestAuthority?: object;
  readonly #authenticatedChannel?: WindowsBrokerAuthenticatedChannel;
  readonly #verifyEmptyProof?: WindowsBrokerEmptyProofVerifier;
  readonly #transportTimeoutMs: number;
  readonly #proofVerifierTimeoutMs: number;
  readonly #maxInFlight: number;
  readonly #requestId: () => string;
  #inFlight = 0;
  #reconciliationRequired = false;

  constructor(options: WindowsBrokerProtocolClientOptions) {
    const parsedBuild = sha256HexSchema.safeParse(options.expectedBuildId);
    if (!parsedBuild.success) throw protocolError("protocol_invalid");
    if (
      options.transport !== undefined &&
      typeof options.transport !== "function"
    ) {
      throw protocolError("protocol_invalid");
    }
    if (
      options.closeTransport !== undefined &&
      typeof options.closeTransport !== "function"
    ) {
      throw protocolError("protocol_invalid");
    }
    if (options.requestId !== undefined && typeof options.requestId !== "function") {
      throw protocolError("protocol_invalid");
    }
    this.#transport = options.transport;
    this.#closeTransport = options.closeTransport;
    this.#expectedBuildId = parsedBuild.data;
    if (
      options.syntheticTestAuthority !== undefined &&
      (typeof options.syntheticTestAuthority !== "object" ||
        options.syntheticTestAuthority === null)
    ) {
      throw protocolError("protocol_invalid");
    }
    if (
      options.verifyEmptyProof !== undefined &&
      typeof options.verifyEmptyProof !== "function"
    ) {
      throw protocolError("protocol_invalid");
    }
    this.#syntheticTestAuthority = options.syntheticTestAuthority;
    if (options.authenticatedChannel !== undefined) {
      const bindingHash = sha256HexSchema.safeParse(
        options.authenticatedChannel.bindingHash,
      );
      if (
        options.authenticatedChannel.schemaVersion !== 1 ||
        !bindingHash.success ||
        typeof options.authenticatedChannel.verifyBrokerAttestation !==
          "function"
      ) {
        throw protocolError("protocol_invalid");
      }
      this.#authenticatedChannel = Object.freeze({
        schemaVersion: 1,
        bindingHash: bindingHash.data,
        verifyBrokerAttestation:
          options.authenticatedChannel.verifyBrokerAttestation,
      });
    }
    this.#verifyEmptyProof = options.verifyEmptyProof;
    this.#transportTimeoutMs = boundedMilliseconds(
      options.transportTimeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS,
    );
    this.#proofVerifierTimeoutMs = boundedMilliseconds(
      options.proofVerifierTimeoutMs ?? DEFAULT_VERIFIER_TIMEOUT_MS,
    );
    this.#maxInFlight = boundedCapacity(
      options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT,
      HARD_MAX_IN_FLIGHT,
    );
    this.#requestId = options.requestId ?? randomUUID;
  }

  get reconciliationRequired(): boolean {
    return this.#reconciliationRequired;
  }

  async describe(): Promise<WindowsBrokerDescriptor> {
    const response = await this.#send({
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      requestId: this.#nextRequestId(),
      method: "broker.describe",
      params: {},
    });
    if (!response.ok) throw responseError(response);
    if (response.method !== "broker.describe") throw protocolError("protocol_invalid");
    if (
      response.broker.brokerInstanceId !== response.result.brokerInstanceId ||
      response.broker.buildId !== response.result.buildId ||
      response.broker.implementationKind !==
        response.result.implementationKind ||
      response.broker.status !== response.result.status
    ) {
      throw protocolError("protocol_invalid");
    }
    return response.result;
  }

  async prepareAndBind(
    input: WindowsBrokerPrepareInput,
  ): Promise<WindowsBrokerPrepareResult> {
    this.#assertMutationAllowed();
    const broker = await this.#compatibleBroker();
    const params = parseProtocolValue(windowsBrokerPrepareParamsSchema, {
      ...input,
      expectedBrokerInstanceId: broker.brokerInstanceId,
      expectedBuildId: broker.buildId,
    });
    const response = await this.#send({
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      requestId: this.#nextRequestId(),
      method: "controller.prepare-and-bind",
      params,
    });
    return (await this.#controllerResponse(
      response,
      "controller.prepare-and-bind",
      broker,
      params,
    )) as WindowsBrokerPrepareResult;
  }

  async resume(
    params: WindowsBrokerResumeParams,
  ): Promise<WindowsBrokerControllerResult> {
    this.#assertMutationAllowed();
    const broker = await this.#compatibleBroker();
    const validated = parseProtocolValue(windowsBrokerResumeParamsSchema, params);
    const response = await this.#send({
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      requestId: this.#nextRequestId(),
      method: "controller.resume",
      params: validated,
    });
    return (await this.#controllerResponse(
      response,
      "controller.resume",
      broker,
      validated,
    )) as WindowsBrokerControllerResult;
  }

  async terminate(
    params: WindowsBrokerTerminateParams,
  ): Promise<WindowsBrokerControllerResult> {
    this.#assertMutationAllowed();
    const broker = await this.#compatibleBroker();
    const validated = parseProtocolValue(
      windowsBrokerTerminateParamsSchema,
      params,
    );
    const response = await this.#send({
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      requestId: this.#nextRequestId(),
      method: "controller.terminate",
      params: validated,
    });
    return (await this.#controllerResponse(
      response,
      "controller.terminate",
      broker,
      validated,
    )) as WindowsBrokerControllerResult;
  }

  async queryEmpty(
    params: WindowsBrokerQueryEmptyParams,
  ): Promise<WindowsBrokerControllerResult> {
    const broker = await this.#compatibleBroker();
    const validated = parseProtocolValue(
      windowsBrokerQueryEmptyParamsSchema,
      params,
    );
    const response = await this.#send({
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      requestId: this.#nextRequestId(),
      method: "controller.query-empty",
      params: validated,
    });
    return (await this.#controllerResponse(
      response,
      "controller.query-empty",
      broker,
      validated,
    )) as WindowsBrokerControllerResult;
  }

  async recoverRevoke(
    params: WindowsBrokerRecoverRevokeParams,
  ): Promise<WindowsBrokerControllerResult> {
    this.#assertMutationAllowed();
    const broker = await this.#compatibleBroker();
    const validated = parseProtocolValue(
      windowsBrokerRecoverRevokeParamsSchema,
      params,
    );
    const response = await this.#send({
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      requestId: this.#nextRequestId(),
      method: "controller.recover-revoke",
      params: validated,
    });
    return (await this.#controllerResponse(
      response,
      "controller.recover-revoke",
      broker,
      validated,
    )) as WindowsBrokerControllerResult;
  }

  async #compatibleBroker(): Promise<WindowsBrokerDescriptor> {
    const broker = await this.describe();
    if (broker.status !== "ready") throw protocolError("broker_disabled", true);
    if (broker.buildId !== this.#expectedBuildId) {
      throw protocolError("broker_build_mismatch");
    }
    if (broker.implementationKind === "fake") {
      const authority = this.#syntheticTestAuthority
        ? SYNTHETIC_TEST_AUTHORITIES.get(this.#syntheticTestAuthority)
        : undefined;
      if (
        !authority ||
        authority.brokerInstanceId !== broker.brokerInstanceId ||
        authority.buildId !== broker.buildId
      ) {
        throw protocolError("broker_not_native");
      }
    } else {
      const channel = this.#authenticatedChannel;
      if (
        !hasProductionBrokerPrerequisites(broker) ||
        !channel ||
        !this.#verifyEmptyProof ||
        broker.authenticatedChannelBindingHash !== channel.bindingHash
      ) {
        throw protocolError("broker_prerequisite_unavailable");
      }
      let attested = false;
      try {
        attested = await runVerifierWithTimeout(
          (signal) =>
            channel.verifyBrokerAttestation(broker, { signal }),
          this.#proofVerifierTimeoutMs,
          "broker_attestation_invalid",
        );
      } catch {
        attested = false;
      }
      if (!attested) throw protocolError("broker_attestation_invalid");
    }
    return broker;
  }

  async #send(request: WindowsBrokerRequest): Promise<WindowsBrokerResponse> {
    const transport = this.#transport;
    if (!transport) throw protocolError("broker_unavailable", true);
    if (this.#inFlight >= this.#maxInFlight) {
      throw protocolError("broker_capacity", true);
    }
    this.#inFlight += 1;
    let requestFrame: Uint8Array | undefined;
    let responseFrame: Uint8Array | undefined;
    const context = {
      requestId: request.requestId,
      method: request.method,
    } as const;
    try {
      requestFrame = encodeWindowsBrokerRequest(request);
      const received = await runTransportWithTimeout(
        (signal) =>
          transport(requestFrame!, {
            ...context,
            signal,
          }),
        this.#transportTimeoutMs,
        () => this.#closeTransportSafely("timeout", context),
      );
      responseFrame = received;
      const response = decodeWindowsBrokerResponse(received);
      if (
        response.requestId !== request.requestId ||
        response.method !== request.method
      ) {
        throw protocolError("protocol_invalid");
      }
      return response;
    } catch (error) {
      if (error instanceof WindowsBrokerProtocolError) {
        if (
          isUnknownTransportOutcome(error.code) &&
          isMutationMethod(request.method)
        ) {
          this.#reconciliationRequired = true;
        }
        if (isTransportProtocolFailure(error.code)) {
          this.#closeTransportSafely("protocol-failure", context);
        }
        throw error;
      }
      if (isMutationMethod(request.method)) {
        this.#reconciliationRequired = true;
      }
      this.#closeTransportSafely("protocol-failure", context);
      throw protocolError("broker_unavailable", true);
    } finally {
      requestFrame?.fill(0);
      responseFrame?.fill(0);
      this.#inFlight -= 1;
    }
  }

  async #controllerResponse(
    response: WindowsBrokerResponse,
    method: Exclude<WindowsBrokerRequest["method"], "broker.describe">,
    broker: WindowsBrokerDescriptor,
    params:
      | WindowsBrokerPrepareParams
      | WindowsBrokerResumeParams
      | WindowsBrokerTerminateParams
      | WindowsBrokerQueryEmptyParams
      | WindowsBrokerRecoverRevokeParams,
  ): Promise<WindowsBrokerPrepareResult | WindowsBrokerControllerResult> {
    if (!response.ok) throw responseError(response);
    try {
      if (
        response.method !== method ||
        response.broker.brokerInstanceId !== broker.brokerInstanceId ||
        response.broker.buildId !== broker.buildId ||
        response.broker.implementationKind !== broker.implementationKind ||
        response.broker.status !== "ready" ||
        !sameDescriptor(response.broker, broker) ||
        response.result.controller.brokerInstanceId !== broker.brokerInstanceId ||
        response.result.controller.buildId !== broker.buildId
      ) {
        throw protocolError("protocol_invalid");
      }
      const result = response.result as
        | WindowsBrokerPrepareResult
        | WindowsBrokerControllerResult;
      assertExactControllerResponse(method, result, params);
      if ("emptyProof" in result && result.emptyProof) {
        await this.#authenticateEmptyProof(result.emptyProof, broker);
      }
      return result;
    } catch (error) {
      if (isMutationMethod(method)) this.#reconciliationRequired = true;
      throw error;
    }
  }

  async #authenticateEmptyProof(
    proof: WindowsBrokerEmptyProof,
    broker: WindowsBrokerDescriptor,
  ): Promise<void> {
    const expectedKind =
      broker.implementationKind === "native"
        ? "windows-job-empty-v1"
        : "fake-controller-empty-v1";
    if (proof.proofKind !== expectedKind || !this.#verifyEmptyProof) {
      throw protocolError("broker_proof_invalid");
    }
    const verifier = this.#verifyEmptyProof;
    let authentic = false;
    try {
      authentic = await runVerifierWithTimeout(
        (signal) => verifier(proof, broker, { signal }),
        this.#proofVerifierTimeoutMs,
        "broker_proof_invalid",
      );
    } catch {
      authentic = false;
    }
    if (!authentic) throw protocolError("broker_proof_invalid");
  }

  #assertMutationAllowed(): void {
    if (this.#reconciliationRequired) {
      throw protocolError("broker_reconciliation_required");
    }
  }

  #closeTransportSafely(
    reason: "timeout" | "protocol-failure",
    context: Omit<WindowsBrokerTransportContext, "signal">,
  ): void {
    if (!this.#closeTransport) return;
    try {
      void Promise.resolve(this.#closeTransport(reason, context)).catch(
        () => undefined,
      );
    } catch {
      // Closing is best effort; timeout remains the only public error.
    }
  }

  #nextRequestId(): string {
    const parsed = identifierSchema.safeParse(this.#requestId());
    if (!parsed.success) throw protocolError("protocol_invalid");
    return parsed.data;
  }
}

interface FakeControllerRecord extends WindowsBrokerController {
  state: z.infer<typeof windowsBrokerControllerStateSchema>;
  controllerVersion: number;
  armNonceHash: string;
  armNonce?: string;
  acceptedArmBindingHash?: string;
  authorityRevoked: boolean;
  recoveryClaimHash?: string;
  recoveryOwnerId?: string;
  recoveryEpoch?: number;
  emptyProof?: WindowsBrokerEmptyProof;
}

interface FakeCommandRecord {
  method: WindowsBrokerRequest["method"];
  requestHash: string;
  state: "pending" | "completed" | "retired";
  result?: WindowsBrokerPrepareResult | WindowsBrokerControllerResult;
  controllerId?: string;
  nonceBearing: boolean;
  completion?: Promise<
    WindowsBrokerPrepareResult | WindowsBrokerControllerResult | undefined
  >;
  complete?: (
    result:
      | WindowsBrokerPrepareResult
      | WindowsBrokerControllerResult
      | undefined,
  ) => void;
}

interface FakeLaunchRecord {
  requestHash: string;
  controllerId: string;
  result?: WindowsBrokerPrepareResult;
  retired: boolean;
}

export interface FakeWindowsRuntimeBrokerOptions {
  buildId: string;
  brokerInstanceId?: string;
  enabled?: boolean;
  clock?: () => string;
  nextProcessId?: () => number;
  controllerId?: () => string;
  nonce?: () => string;
  maxControllers?: number;
  maxCommands?: number;
  maxInFlight?: number;
  verifierTimeoutMs?: number;
  verifyDurableArmProof?: (
    proof: WindowsBrokerDurableArmProof,
    context: WindowsBrokerOperationContext,
  ) => boolean | Promise<boolean>;
  verifyRecoveryClaim?: (
    claim: WindowsBrokerRecoveryClaim,
    context: WindowsBrokerOperationContext,
  ) => boolean | Promise<boolean>;
  signEmptyProof?: (proofPayloadHash: string) => string;
}

export interface FakeWindowsRuntimeBrokerHarness {
  readonly broker: FakeWindowsRuntimeBroker;
  readonly authority: object;
  readonly transport: WindowsBrokerTransport;
  dispatch(frame: Uint8Array): Promise<Uint8Array>;
}

/**
 * Contract-only controller. It never creates an OS process and always reports
 * `implementationKind: "fake"`, so the production client rejects it unless a
 * test explicitly opts in. Its counters describe synthetic state transitions,
 * not native process activity or Job Object proof.
 */
export class FakeWindowsRuntimeBroker {
  readonly descriptor: WindowsBrokerDescriptor;
  readonly #clock: () => string;
  readonly #nextProcessId: () => number;
  readonly #controllerId: () => string;
  readonly #nonce: () => string;
  readonly #maxControllers: number;
  readonly #maxCommands: number;
  readonly #maxInFlight: number;
  readonly #verifierTimeoutMs: number;
  readonly #verifyDurableArmProof: NonNullable<
    FakeWindowsRuntimeBrokerOptions["verifyDurableArmProof"]
  >;
  readonly #verifyRecoveryClaim: NonNullable<
    FakeWindowsRuntimeBrokerOptions["verifyRecoveryClaim"]
  >;
  readonly #signEmptyProof: NonNullable<
    FakeWindowsRuntimeBrokerOptions["signEmptyProof"]
  >;
  readonly #controllers = new Map<string, FakeControllerRecord>();
  readonly #commands = new Map<string, FakeCommandRecord>();
  readonly #launches = new Map<string, FakeLaunchRecord>();
  readonly #controllerLocks = new Map<string, Promise<void>>();
  #syntheticSpawnCount = 0;
  #syntheticResumeCount = 0;
  #syntheticTerminationCount = 0;
  #inFlight = 0;

  private constructor(options: FakeWindowsRuntimeBrokerOptions) {
    const brokerInstanceId =
      options.brokerInstanceId ?? randomOpaqueCapability("broker");
    const descriptor = windowsBrokerDescriptorSchema.safeParse({
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      implementationKind: "fake",
      status: options.enabled === false ? "disabled" : "ready",
      brokerInstanceId,
      buildId: options.buildId,
      authenticatedChannelBindingHash: null,
      maxFrameBytes: WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES,
      productionCapabilities:
        WINDOWS_BROKER_DISABLED_PRODUCTION_CAPABILITIES,
    });
    if (!descriptor.success) throw protocolError("protocol_invalid");
    this.descriptor = Object.freeze(descriptor.data);
    this.#clock = options.clock ?? (() => new Date().toISOString());
    let nextPid = 10_000;
    this.#nextProcessId = options.nextProcessId ?? (() => nextPid++);
    this.#controllerId =
      options.controllerId ?? (() => randomOpaqueCapability("controller"));
    this.#nonce = options.nonce ?? randomOpaqueNonce;
    this.#maxControllers = boundedCapacity(
      options.maxControllers ?? MAX_CONTROLLERS,
      MAX_CONTROLLERS,
    );
    this.#maxCommands = boundedCapacity(
      options.maxCommands ?? MAX_COMMANDS,
      MAX_COMMANDS,
    );
    this.#maxInFlight = boundedCapacity(
      options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT,
      HARD_MAX_IN_FLIGHT,
    );
    this.#verifierTimeoutMs = boundedMilliseconds(
      options.verifierTimeoutMs ?? DEFAULT_VERIFIER_TIMEOUT_MS,
    );
    this.#verifyDurableArmProof =
      options.verifyDurableArmProof ?? (() => false);
    this.#verifyRecoveryClaim =
      options.verifyRecoveryClaim ?? (() => false);
    this.#signEmptyProof =
      options.signEmptyProof ?? (() => randomOpaqueNonce());
  }

  static createTestHarness(
    options: FakeWindowsRuntimeBrokerOptions,
    testRuntimeGate: WindowsBrokerTestRuntimeGate,
  ): FakeWindowsRuntimeBrokerHarness {
    if (
      !EXPLICIT_WINDOWS_BROKER_TEST_RUNTIME ||
      !WINDOWS_BROKER_TEST_RUNTIME_GATES.has(testRuntimeGate)
    ) {
      throw protocolError("broker_not_native");
    }
    const broker = new FakeWindowsRuntimeBroker(options);
    const authority = Object.freeze(Object.create(null) as object);
    SYNTHETIC_TEST_AUTHORITIES.set(authority, {
      brokerInstanceId: broker.descriptor.brokerInstanceId,
      buildId: broker.descriptor.buildId,
    });
    const dispatch = (frame: Uint8Array) => broker.dispatch(frame);
    return Object.freeze({
      broker,
      authority,
      transport: dispatch,
      dispatch,
    });
  }

  get syntheticSpawnCount(): number {
    return this.#syntheticSpawnCount;
  }

  get syntheticResumeCount(): number {
    return this.#syntheticResumeCount;
  }

  get syntheticTerminationCount(): number {
    return this.#syntheticTerminationCount;
  }

  get retainedArmNonceReferenceCountForTest(): number {
    let count = 0;
    for (const command of this.#commands.values()) {
      if (command.nonceBearing && command.result) count += 1;
    }
    for (const launch of this.#launches.values()) {
      if (launch.result) count += 1;
    }
    return count;
  }

  get retainedControllerCountForTest(): number {
    return this.#controllers.size;
  }

  get retainedCommandCountForTest(): number {
    return this.#commands.size;
  }

  get retainedLaunchTombstoneCountForTest(): number {
    return this.#launches.size;
  }

  /**
   * Fake-only safe retirement. The exact authenticated empty proof is the
   * capability; the bounded launch tombstone remains so a retired generation
   * can never spawn again without a future durable journal.
   */
  retireEmptyController(proof: WindowsBrokerEmptyProof): boolean {
    const parsed = windowsBrokerEmptyProofSchema.safeParse(proof);
    if (!parsed.success) return false;
    const record = this.#controllers.get(parsed.data.controllerId);
    if (
      !record ||
      record.state !== "empty" ||
      !record.emptyProof ||
      payloadHash(record.emptyProof) !== payloadHash(parsed.data)
    ) {
      return false;
    }
    this.#controllers.delete(record.controllerId);
    for (const [operationId, command] of this.#commands) {
      if (command.controllerId === record.controllerId) {
        this.#commands.delete(operationId);
      }
    }
    return true;
  }

  async dispatch(frame: Uint8Array): Promise<Uint8Array> {
    assertWindowsBrokerFrameByteBoundary(frame);
    if (this.#inFlight >= this.#maxInFlight) {
      throw protocolError("broker_capacity", true);
    }
    this.#inFlight += 1;
    const ownedFrame = Uint8Array.from(frame);
    try {
      const request = decodeWindowsBrokerRequest(ownedFrame);
      try {
        const response = await this.#handle(request);
        return encodeWindowsBrokerResponse(response);
      } catch (error) {
        const safe = brokerError(error);
        return encodeWindowsBrokerResponse({
          protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
          abi: WINDOWS_RUNTIME_BROKER_ABI,
          requestId: request.requestId,
          method: request.method,
          broker: this.descriptor,
          ok: false,
          error: {
            code: safe.code,
            retryable: safe.retryable,
          },
        });
      }
    } finally {
      ownedFrame.fill(0);
      this.#inFlight -= 1;
    }
  }

  async #handle(request: WindowsBrokerRequest): Promise<WindowsBrokerResponse> {
    if (request.method === "broker.describe") {
      return this.#success(request, this.descriptor);
    }
    if (this.descriptor.status !== "ready") {
      throw protocolError("broker_disabled", true);
    }
    switch (request.method) {
      case "controller.prepare-and-bind":
        return this.#success(
          request,
          await this.#executeCommand(
            request.method,
            request.params.operationId,
            request.params,
            () => this.#prepare(request.params),
          ),
        );
      case "controller.resume":
        return this.#success(
          request,
          await this.#executeCommand(
            request.method,
            request.params.operationId,
            request.params,
            () => this.#resume(request.params),
          ),
        );
      case "controller.terminate":
        return this.#success(
          request,
          await this.#executeCommand(
            request.method,
            request.params.operationId,
            request.params,
            () => this.#terminate(request.params),
          ),
        );
      case "controller.query-empty":
        return this.#success(
          request,
          await this.#executeCommand(
            request.method,
            request.params.operationId,
            request.params,
            () => this.#queryEmpty(request.params),
          ),
        );
      case "controller.recover-revoke":
        return this.#success(
          request,
          await this.#executeCommand(
            request.method,
            request.params.operationId,
            request.params,
            () => this.#recoverRevoke(request.params),
          ),
        );
    }
  }

  #prepare(
    params: WindowsBrokerPrepareParams,
  ): WindowsBrokerPrepareResult {
    this.#assertExpectedBroker(
      params.expectedBrokerInstanceId,
      params.expectedBuildId,
    );
    const launchKey = `${params.sessionId}:${params.generation}`;
    const launchHash = payloadHash(withoutOperationId(params));
    const priorLaunch = this.#launches.get(launchKey);
    if (priorLaunch) {
      if (priorLaunch.requestHash !== launchHash) {
        throw protocolError("controller_conflict");
      }
      if (priorLaunch.retired || !priorLaunch.result) {
        throw protocolError("controller_state_invalid");
      }
      const result = { ...priorLaunch.result, replayed: true };
      return result;
    }
    if (this.#controllers.size >= this.#maxControllers) {
      throw protocolError("broker_capacity", true);
    }
    if (this.#launches.size >= this.#maxControllers) {
      throw protocolError("broker_capacity", true);
    }
    const controllerId = parseGenerated(
      opaqueCapabilitySchema,
      this.#controllerId(),
    );
    if (this.#controllers.has(controllerId)) {
      throw protocolError("controller_conflict");
    }
    const armNonce = parseGenerated(opaqueNonceSchema, this.#nonce());
    const rootPid = parseGenerated(
      windowsProcessIdSchema,
      this.#nextProcessId(),
    );
    const rootCreationTime = this.#now();
    const record: FakeControllerRecord = {
      schemaVersion: 1,
      controllerId,
      brokerInstanceId: this.descriptor.brokerInstanceId,
      buildId: this.descriptor.buildId,
      sessionId: params.sessionId,
      generation: params.generation,
      bundleId: params.bundleId,
      bundleHash: params.bundleHash,
      launchIdentityHash: params.launchIdentityHash,
      ownerHostId: params.ownerHostId,
      ownerHostCreationTime: params.ownerHostCreationTime,
      schedulerLeaseName: params.schedulerLeaseName,
      schedulerEpoch: params.schedulerEpoch,
      rootPid,
      rootCreationTime,
      state: "armed-suspended",
      controllerVersion: 1,
      armNonce,
      armNonceHash: sha256(armNonce),
      authorityRevoked: false,
    };
    const result: WindowsBrokerPrepareResult = {
      controller: controllerProjection(record, "armed-suspended"),
      armNonce,
      replayed: false,
    };
    windowsBrokerPrepareResultSchema.parse(result);
    this.#controllers.set(controllerId, record);
    this.#launches.set(launchKey, {
      requestHash: launchHash,
      controllerId,
      result,
      retired: false,
    });
    this.#syntheticSpawnCount += 1;
    return result;
  }

  async #resume(
    params: WindowsBrokerResumeParams,
  ): Promise<WindowsBrokerControllerResult> {
    return this.#withControllerLock(params.controllerId, () =>
      this.#resumeLocked(params),
    );
  }

  async #resumeLocked(
    params: WindowsBrokerResumeParams,
  ): Promise<WindowsBrokerControllerResult> {
    const record = this.#controller(params.controllerId);
    const bindingHash = payloadHash({
      armNonceHash: sha256(params.armNonce),
      durableArmProof: params.durableArmProof,
    });
    if (
      record.state === "running" &&
      record.acceptedArmBindingHash === bindingHash
    ) {
      const result = this.#controllerResult(record, true);
      return result;
    }
    if (record.state !== "armed-suspended" || record.authorityRevoked) {
      throw protocolError("controller_state_invalid");
    }
    if (!params.durableArmProof) {
      throw protocolError("arm_proof_required");
    }
    if (
      sha256(params.armNonce) !== record.armNonceHash ||
      params.armNonce !== record.armNonce ||
      !sameArmProof(record, params.durableArmProof)
    ) {
      throw protocolError("arm_proof_invalid");
    }
    const expectedVersion = record.controllerVersion;
    const expectedState = record.state;
    let durable = false;
    try {
      durable = await runVerifierWithTimeout(
        (signal) =>
          this.#verifyDurableArmProof(params.durableArmProof, { signal }),
        this.#verifierTimeoutMs,
        "arm_proof_invalid",
      );
    } catch {
      durable = false;
    }
    if (!durable) throw protocolError("arm_proof_invalid");
    if (
      this.#controllers.get(record.controllerId) !== record ||
      record.controllerVersion !== expectedVersion ||
      record.state !== expectedState ||
      record.authorityRevoked ||
      !sameArmProof(record, params.durableArmProof) ||
      record.armNonce !== params.armNonce
    ) {
      throw protocolError("controller_state_invalid");
    }
    record.armNonce = undefined;
    record.acceptedArmBindingHash = bindingHash;
    record.state = "running";
    record.controllerVersion += 1;
    this.#syntheticResumeCount += 1;
    this.#retireArmNonceReferences(record.controllerId);
    const result = this.#controllerResult(record, false);
    return result;
  }

  async #terminate(
    params: WindowsBrokerTerminateParams,
  ): Promise<WindowsBrokerControllerResult> {
    return this.#withControllerLock(params.controllerId, () =>
      this.#terminateLocked(params),
    );
  }

  #terminateLocked(
    params: WindowsBrokerTerminateParams,
  ): WindowsBrokerControllerResult {
    const record = this.#controller(params.controllerId);
    assertCurrentOwner(record, params);
    if (record.authorityRevoked && record.recoveryClaimHash) {
      throw protocolError("controller_conflict");
    }
    if (record.authorityRevoked && !record.emptyProof) {
      throw protocolError("controller_conflict");
    }
    if (record.state === "empty" && record.emptyProof) {
      const result = this.#controllerResult(record, true);
      return result;
    }
    if (
      record.state !== "armed-suspended" &&
      record.state !== "running" &&
      record.state !== "terminating"
    ) {
      throw protocolError("controller_state_invalid");
    }
    this.#empty(record);
    const result = this.#controllerResult(record, false);
    return result;
  }

  async #queryEmpty(
    params: WindowsBrokerQueryEmptyParams,
  ): Promise<WindowsBrokerControllerResult> {
    return this.#withControllerLock(params.controllerId, () =>
      this.#queryEmptyLocked(params),
    );
  }

  #queryEmptyLocked(
    params: WindowsBrokerQueryEmptyParams,
  ): WindowsBrokerControllerResult {
    const record = this.#controller(params.controllerId);
    assertExactQueryBinding(record, params);
    const result = this.#controllerResult(record, false);
    return result;
  }

  async #recoverRevoke(
    params: WindowsBrokerRecoverRevokeParams,
  ): Promise<WindowsBrokerControllerResult> {
    return this.#withControllerLock(params.controllerId, () =>
      this.#recoverRevokeLocked(params),
    );
  }

  async #recoverRevokeLocked(
    params: WindowsBrokerRecoverRevokeParams,
  ): Promise<WindowsBrokerControllerResult> {
    const record = this.#controller(params.controllerId);
    const claimHash = payloadHash(params.recoveryClaim);
    if (
      record.recoveryClaimHash &&
      record.recoveryClaimHash === claimHash &&
      record.state === "empty" &&
      record.emptyProof
    ) {
      const result = this.#controllerResult(record, true);
      return result;
    }
    if (
      record.recoveryClaimHash ||
      record.state === "empty" ||
      !sameRecoveryClaim(record, params.recoveryClaim)
    ) {
      throw protocolError("recovery_claim_invalid");
    }
    const expectedVersion = record.controllerVersion;
    const expectedState = record.state;
    let durable = false;
    try {
      durable = await runVerifierWithTimeout(
        (signal) =>
          this.#verifyRecoveryClaim(params.recoveryClaim, { signal }),
        this.#verifierTimeoutMs,
        "recovery_claim_invalid",
      );
    } catch {
      durable = false;
    }
    if (!durable) throw protocolError("recovery_claim_invalid");
    if (
      this.#controllers.get(record.controllerId) !== record ||
      record.controllerVersion !== expectedVersion ||
      record.state !== expectedState ||
      record.recoveryClaimHash ||
      !sameRecoveryClaim(record, params.recoveryClaim)
    ) {
      throw protocolError("controller_state_invalid");
    }
    record.recoveryClaimHash = claimHash;
    record.recoveryOwnerId = params.recoveryClaim.recoveryOwnerId;
    record.recoveryEpoch = params.recoveryClaim.recoveryEpoch;
    this.#empty(record);
    const result = this.#controllerResult(record, false);
    return result;
  }

  #empty(record: FakeControllerRecord): void {
    if (record.state === "empty" && record.emptyProof) return;
    record.state = "terminating";
    record.controllerVersion += 1;
    record.armNonce = undefined;
    record.authorityRevoked = true;
    record.state = "empty";
    record.controllerVersion += 1;
    this.#retireArmNonceReferences(record.controllerId);
    record.emptyProof = fakeEmptyProof(
      record,
      this.#now(),
      this.#signEmptyProof,
    );
    this.#syntheticTerminationCount += 1;
  }

  #controllerResult(
    record: FakeControllerRecord,
    replayed: boolean,
  ): WindowsBrokerControllerResult {
    const empty = record.state === "empty";
    return windowsBrokerControllerResultSchema.parse({
      controller: controllerProjection(record),
      activeProcessCount: empty ? 0 : 1,
      processIds: empty ? [] : [record.rootPid],
      ...(record.emptyProof ? { emptyProof: record.emptyProof } : {}),
      replayed,
    });
  }

  #controller(controllerId: string): FakeControllerRecord {
    const record = this.#controllers.get(controllerId);
    if (!record) throw protocolError("controller_not_found");
    return record;
  }

  #assertExpectedBroker(instanceId: string, buildId: string): void {
    if (instanceId !== this.descriptor.brokerInstanceId) {
      throw protocolError("controller_conflict");
    }
    if (buildId !== this.descriptor.buildId) {
      throw protocolError("broker_build_mismatch");
    }
  }

  async #executeCommand<
    TResult extends WindowsBrokerPrepareResult | WindowsBrokerControllerResult,
  >(
    method: FakeCommandRecord["method"],
    operationId: string,
    params: unknown,
    action: () => TResult | Promise<TResult>,
  ): Promise<TResult> {
    const requestHash = payloadHash(params);
    const prior = this.#commands.get(operationId);
    if (prior) {
      if (prior.method !== method || prior.requestHash !== requestHash) {
        throw protocolError("controller_conflict");
      }
      if (prior.state === "retired") {
        throw protocolError("controller_state_invalid");
      }
      const priorResult =
        prior.state === "pending" ? await prior.completion : prior.result;
      if (!priorResult) throw protocolError("controller_state_invalid");
      return { ...priorResult, replayed: true } as TResult;
    }
    this.#assertCommandCapacity();
    let complete!: FakeCommandRecord["complete"];
    const completion = new Promise<
      WindowsBrokerPrepareResult | WindowsBrokerControllerResult | undefined
    >((resolve) => {
      complete = resolve;
    });
    const reservation: FakeCommandRecord = {
      method,
      requestHash,
      state: "pending",
      nonceBearing: method === "controller.prepare-and-bind",
      completion,
      complete,
    };
    this.#commands.set(operationId, reservation);
    try {
      const result = await action();
      reservation.state = "completed";
      reservation.result = result;
      reservation.controllerId = result.controller.controllerId;
      reservation.completion = undefined;
      reservation.complete = undefined;
      complete?.(result);
      return result;
    } catch (error) {
      if (this.#commands.get(operationId) === reservation) {
        this.#commands.delete(operationId);
      }
      complete?.(undefined);
      throw error;
    }
  }

  #assertCommandCapacity(): void {
    if (this.#commands.size >= this.#maxCommands) {
      throw protocolError("broker_capacity", true);
    }
  }

  #retireArmNonceReferences(controllerId: string): void {
    for (const command of this.#commands.values()) {
      if (command.controllerId !== controllerId || !command.nonceBearing) {
        continue;
      }
      command.state = "retired";
      command.result = undefined;
      command.completion = undefined;
      command.complete = undefined;
    }
    for (const launch of this.#launches.values()) {
      if (launch.controllerId !== controllerId) continue;
      launch.retired = true;
      launch.result = undefined;
    }
  }

  #success(
    request: WindowsBrokerRequest,
    result:
      | WindowsBrokerDescriptor
      | WindowsBrokerPrepareResult
      | WindowsBrokerControllerResult,
  ): WindowsBrokerResponse {
    return windowsBrokerResponseSchema.parse({
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      requestId: request.requestId,
      method: request.method,
      broker: this.descriptor,
      ok: true,
      result,
    });
  }

  #now(): string {
    return parseGenerated(timestampSchema, this.#clock());
  }

  async #withControllerLock<TResult>(
    controllerId: string,
    action: () => TResult | Promise<TResult>,
  ): Promise<TResult> {
    const previous = this.#controllerLocks.get(controllerId) ??
      Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.#controllerLocks.set(controllerId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.#controllerLocks.get(controllerId) === tail) {
        this.#controllerLocks.delete(controllerId);
      }
    }
  }
}

function parseWindowsBrokerFrame<T>(
  frame: Uint8Array,
  schema: z.ZodType<T>,
): T {
  assertWindowsBrokerFrameByteBoundary(frame);
  let value: unknown;
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(frame);
    value = JSON.parse(text) as unknown;
  } catch {
    throw protocolError("protocol_invalid");
  }
  assertWireHeader(value);
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw protocolError("protocol_invalid");
  return parsed.data;
}

function assertWindowsBrokerFrameByteBoundary(frame: Uint8Array): void {
  if (!(frame instanceof Uint8Array) || frame.byteLength < 1) {
    throw protocolError("protocol_invalid");
  }
  if (frame.byteLength > WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES) {
    throw protocolError("protocol_frame_too_large");
  }
}

function encodeWindowsBrokerFrame<T>(
  value: unknown,
  schema: z.ZodType<T>,
): Uint8Array {
  assertWireHeader(value);
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw protocolError("protocol_invalid");
  let bytes: Buffer;
  try {
    bytes = Buffer.from(JSON.stringify(parsed.data), "utf8");
  } catch {
    throw protocolError("protocol_invalid");
  }
  if (bytes.byteLength > WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES) {
    bytes.fill(0);
    throw protocolError("protocol_frame_too_large");
  }
  return bytes;
}

function assertWireHeader(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw protocolError("protocol_invalid");
  }
  const candidate = value as Record<string, unknown>;
  if (
    candidate.protocolVersion !== undefined &&
    candidate.protocolVersion !== WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION
  ) {
    throw protocolError("protocol_version_mismatch");
  }
  if (
    candidate.abi !== undefined &&
    candidate.abi !== WINDOWS_RUNTIME_BROKER_ABI
  ) {
    throw protocolError("broker_abi_mismatch");
  }
}

function responseError(
  response: Extract<WindowsBrokerResponse, { ok: false }>,
): WindowsBrokerProtocolError {
  return protocolError(response.error.code, response.error.retryable);
}

function brokerError(error: unknown): WindowsBrokerProtocolError {
  return error instanceof WindowsBrokerProtocolError
    ? error
    : protocolError("broker_internal_error", true);
}

function protocolError(
  code: WindowsBrokerErrorCode,
  retryable = false,
): WindowsBrokerProtocolError {
  return new WindowsBrokerProtocolError(code, retryable);
}

function parseGenerated<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw protocolError("broker_internal_error", true);
  return parsed.data;
}

function parseProtocolValue<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw protocolError("protocol_invalid");
  return parsed.data;
}

function boundedCapacity(value: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw protocolError("protocol_invalid");
  }
  return value;
}

function boundedMilliseconds(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > HARD_TIMEOUT_MS) {
    throw protocolError("protocol_invalid");
  }
  return value;
}

async function runTransportWithTimeout(
  operation: (signal: AbortSignal) => Promise<Uint8Array>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<Uint8Array> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const pending = Promise.resolve().then(() => operation(controller.signal));
  void pending.then(
    (lateFrame) => {
      if (timedOut && lateFrame instanceof Uint8Array) lateFrame.fill(0);
    },
    () => undefined,
  );
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      onTimeout();
      reject(protocolError("broker_timeout", true));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runVerifierWithTimeout<T>(
  operation: (signal: AbortSignal) => T | Promise<T>,
  timeoutMs: number,
  timeoutCode: WindowsBrokerErrorCode,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(protocolError(timeoutCode, true));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(controller.signal)),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isMutationMethod(method: WindowsBrokerRequest["method"]): boolean {
  return (
    method === "controller.prepare-and-bind" ||
    method === "controller.resume" ||
    method === "controller.terminate" ||
    method === "controller.recover-revoke"
  );
}

function isTransportProtocolFailure(code: WindowsBrokerErrorCode): boolean {
  return (
    code === "protocol_invalid" ||
    code === "protocol_version_mismatch" ||
    code === "protocol_frame_too_large" ||
    code === "broker_abi_mismatch"
  );
}

function isUnknownTransportOutcome(code: WindowsBrokerErrorCode): boolean {
  return code === "broker_timeout" || isTransportProtocolFailure(code);
}

function sameDescriptor(
  left: WindowsBrokerDescriptor,
  right: WindowsBrokerDescriptor,
): boolean {
  return payloadHash(left) === payloadHash(right);
}

function hasProductionBrokerPrerequisites(
  broker: WindowsBrokerDescriptor,
): boolean {
  return (
    broker.productionCapabilities.authenticatedHostChannel ===
      "authenticated-local-v1" &&
    broker.productionCapabilities.pinnedBundle === "pinned-bundle-v1" &&
    broker.productionCapabilities.durableControllerJournal ===
      "durable-controller-journal-v1" &&
    broker.productionCapabilities.currentFenceAttestation ===
      "current-fence-attestation-v1" &&
    broker.productionCapabilities.crashTakeover === "crash-takeover-v1"
  );
}

interface ExactControllerBinding {
  controllerId: string;
  brokerInstanceId: string;
  buildId: string;
  sessionId: string;
  generation: number;
  bundleId: string;
  bundleHash: string;
  launchIdentityHash: string;
  ownerHostId: string;
  ownerHostCreationTime: string;
  schedulerLeaseName: string;
  schedulerEpoch: number;
  rootPid?: number;
  rootCreationTime?: string;
}

function assertControllerBinding(
  controller: WindowsBrokerController,
  expected: ExactControllerBinding,
): void {
  if (
    controller.controllerId !== expected.controllerId ||
    controller.brokerInstanceId !== expected.brokerInstanceId ||
    controller.buildId !== expected.buildId ||
    controller.sessionId !== expected.sessionId ||
    controller.generation !== expected.generation ||
    controller.bundleId !== expected.bundleId ||
    controller.bundleHash !== expected.bundleHash ||
    controller.launchIdentityHash !== expected.launchIdentityHash ||
    controller.ownerHostId !== expected.ownerHostId ||
    controller.ownerHostCreationTime !== expected.ownerHostCreationTime ||
    controller.schedulerLeaseName !== expected.schedulerLeaseName ||
    controller.schedulerEpoch !== expected.schedulerEpoch ||
    (expected.rootPid !== undefined &&
      controller.rootPid !== expected.rootPid) ||
    (expected.rootCreationTime !== undefined &&
      controller.rootCreationTime !== expected.rootCreationTime)
  ) {
    throw protocolError("protocol_invalid");
  }
}

function assertExactControllerResponse(
  method: Exclude<WindowsBrokerRequest["method"], "broker.describe">,
  result: WindowsBrokerPrepareResult | WindowsBrokerControllerResult,
  params:
    | WindowsBrokerPrepareParams
    | WindowsBrokerResumeParams
    | WindowsBrokerTerminateParams
    | WindowsBrokerQueryEmptyParams
    | WindowsBrokerRecoverRevokeParams,
): void {
  const controller = result.controller;
  switch (method) {
    case "controller.prepare-and-bind": {
      const prepare = params as WindowsBrokerPrepareParams;
      assertControllerBinding(controller, {
        controllerId: controller.controllerId,
        brokerInstanceId: prepare.expectedBrokerInstanceId,
        buildId: prepare.expectedBuildId,
        sessionId: prepare.sessionId,
        generation: prepare.generation,
        bundleId: prepare.bundleId,
        bundleHash: prepare.bundleHash,
        launchIdentityHash: prepare.launchIdentityHash,
        ownerHostId: prepare.ownerHostId,
        ownerHostCreationTime: prepare.ownerHostCreationTime,
        schedulerLeaseName: prepare.schedulerLeaseName,
        schedulerEpoch: prepare.schedulerEpoch,
      });
      if (
        !("armNonce" in result) ||
        controller.state !== "armed-suspended" ||
        controller.controllerVersion !== 1
      ) {
        throw protocolError("protocol_invalid");
      }
      return;
    }
    case "controller.resume": {
      const resume = params as WindowsBrokerResumeParams;
      const proof = resume.durableArmProof;
      assertControllerBinding(controller, {
        controllerId: resume.controllerId,
        brokerInstanceId: proof.brokerInstanceId,
        buildId: proof.buildId,
        sessionId: proof.sessionId,
        generation: proof.generation,
        bundleId: proof.bundleId,
        bundleHash: proof.bundleHash,
        launchIdentityHash: proof.launchIdentityHash,
        ownerHostId: proof.ownerHostId,
        ownerHostCreationTime: proof.ownerHostCreationTime,
        schedulerLeaseName: proof.schedulerLeaseName,
        schedulerEpoch: proof.schedulerEpoch,
        rootPid: proof.rootPid,
        rootCreationTime: proof.rootCreationTime,
      });
      if (
        "armNonce" in result ||
        proof.controllerId !== resume.controllerId ||
        proof.armNonceHash !== sha256(resume.armNonce) ||
        controller.state !== "running" ||
        controller.controllerVersion !==
          proof.preparedControllerVersion + 1
      ) {
        throw protocolError("protocol_invalid");
      }
      return;
    }
    case "controller.terminate": {
      const terminate = params as WindowsBrokerTerminateParams;
      assertControllerBinding(controller, terminate);
      if (
        "armNonce" in result ||
        controller.state !== "empty" ||
        (controller.controllerVersion !== terminate.expectedControllerVersion &&
          controller.controllerVersion !==
            terminate.expectedControllerVersion + 2) ||
        result.emptyProof?.recoveryClaimHash !== null
      ) {
        throw protocolError("protocol_invalid");
      }
      return;
    }
    case "controller.query-empty": {
      const query = params as WindowsBrokerQueryEmptyParams;
      assertControllerBinding(controller, query);
      if (
        "armNonce" in result ||
        controller.controllerVersion !== query.expectedControllerVersion
      ) {
        throw protocolError("protocol_invalid");
      }
      return;
    }
    case "controller.recover-revoke": {
      const claim = (params as WindowsBrokerRecoverRevokeParams).recoveryClaim;
      assertControllerBinding(controller, {
        controllerId: claim.controllerId,
        brokerInstanceId: claim.brokerInstanceId,
        buildId: claim.buildId,
        sessionId: claim.sessionId,
        generation: claim.generation,
        bundleId: claim.bundleId,
        bundleHash: claim.bundleHash,
        launchIdentityHash: claim.launchIdentityHash,
        ownerHostId: claim.priorOwnerHostId,
        ownerHostCreationTime: claim.priorOwnerHostCreationTime,
        schedulerLeaseName: claim.priorSchedulerLeaseName,
        schedulerEpoch: claim.priorSchedulerEpoch,
        rootPid: claim.rootPid,
        rootCreationTime: claim.rootCreationTime,
      });
      if (
        "armNonce" in result ||
        claim.controllerId !==
          (params as WindowsBrokerRecoverRevokeParams).controllerId ||
        controller.state !== "empty" ||
        controller.controllerVersion !== claim.priorControllerVersion + 2 ||
        result.emptyProof?.recoveryClaimHash !== payloadHash(claim)
      ) {
        throw protocolError("protocol_invalid");
      }
    }
  }
}

function randomOpaqueCapability(prefix: string): string {
  return `${prefix}_${randomBytes(24).toString("base64url")}`;
}

function randomOpaqueNonce(): string {
  return randomBytes(32).toString("base64url");
}

function withoutOperationId(
  params: WindowsBrokerPrepareParams,
): Omit<WindowsBrokerPrepareParams, "operationId"> {
  const { operationId: _operationId, ...binding } = params;
  return binding;
}

function controllerProjection<TState extends WindowsBrokerController["state"]>(
  record: FakeControllerRecord,
  forcedState?: TState,
): WindowsBrokerController & { state: TState } {
  return windowsBrokerControllerSchema.parse({
    schemaVersion: record.schemaVersion,
    controllerId: record.controllerId,
    brokerInstanceId: record.brokerInstanceId,
    buildId: record.buildId,
    sessionId: record.sessionId,
    generation: record.generation,
    bundleId: record.bundleId,
    bundleHash: record.bundleHash,
    launchIdentityHash: record.launchIdentityHash,
    ownerHostId: record.ownerHostId,
    ownerHostCreationTime: record.ownerHostCreationTime,
    schedulerLeaseName: record.schedulerLeaseName,
    schedulerEpoch: record.schedulerEpoch,
    rootPid: record.rootPid,
    rootCreationTime: record.rootCreationTime,
    state: forcedState ?? record.state,
    controllerVersion: record.controllerVersion,
  }) as WindowsBrokerController & { state: TState };
}

function sameArmProof(
  record: FakeControllerRecord,
  proof: WindowsBrokerDurableArmProof,
): boolean {
  return (
    proof.controllerId === record.controllerId &&
    proof.brokerInstanceId === record.brokerInstanceId &&
    proof.buildId === record.buildId &&
    proof.sessionId === record.sessionId &&
    proof.generation === record.generation &&
    proof.bundleId === record.bundleId &&
    proof.bundleHash === record.bundleHash &&
    proof.launchIdentityHash === record.launchIdentityHash &&
    proof.rootPid === record.rootPid &&
    proof.rootCreationTime === record.rootCreationTime &&
    proof.ownerHostId === record.ownerHostId &&
    proof.ownerHostCreationTime === record.ownerHostCreationTime &&
    proof.schedulerLeaseName === record.schedulerLeaseName &&
    proof.schedulerEpoch === record.schedulerEpoch &&
    proof.preparedControllerVersion === record.controllerVersion &&
    proof.armNonceHash === record.armNonceHash
  );
}

function assertCurrentOwner(
  record: FakeControllerRecord,
  params: WindowsBrokerTerminateParams,
): void {
  if (
    params.brokerInstanceId !== record.brokerInstanceId ||
    params.buildId !== record.buildId ||
    params.sessionId !== record.sessionId ||
    params.generation !== record.generation ||
    params.bundleId !== record.bundleId ||
    params.bundleHash !== record.bundleHash ||
    params.launchIdentityHash !== record.launchIdentityHash ||
    params.rootPid !== record.rootPid ||
    params.rootCreationTime !== record.rootCreationTime ||
    params.ownerHostId !== record.ownerHostId ||
    params.ownerHostCreationTime !== record.ownerHostCreationTime ||
    params.schedulerLeaseName !== record.schedulerLeaseName ||
    params.schedulerEpoch !== record.schedulerEpoch ||
    !matchesExpectedMutationVersion(record, params.expectedControllerVersion)
  ) {
    throw protocolError("controller_conflict");
  }
}

function assertExactQueryBinding(
  record: FakeControllerRecord,
  params: WindowsBrokerQueryEmptyParams,
): void {
  if (
    params.controllerId !== record.controllerId ||
    params.brokerInstanceId !== record.brokerInstanceId ||
    params.buildId !== record.buildId ||
    params.sessionId !== record.sessionId ||
    params.generation !== record.generation ||
    params.bundleId !== record.bundleId ||
    params.bundleHash !== record.bundleHash ||
    params.launchIdentityHash !== record.launchIdentityHash ||
    params.rootPid !== record.rootPid ||
    params.rootCreationTime !== record.rootCreationTime ||
    params.ownerHostId !== record.ownerHostId ||
    params.ownerHostCreationTime !== record.ownerHostCreationTime ||
    params.schedulerLeaseName !== record.schedulerLeaseName ||
    params.schedulerEpoch !== record.schedulerEpoch ||
    params.expectedControllerVersion !== record.controllerVersion
  ) {
    throw protocolError("controller_conflict");
  }
}

function matchesExpectedMutationVersion(
  record: FakeControllerRecord,
  expectedVersion: number,
): boolean {
  return (
    record.controllerVersion === expectedVersion ||
    (record.state === "empty" &&
      record.controllerVersion === expectedVersion + 2)
  );
}

function sameRecoveryClaim(
  record: FakeControllerRecord,
  claim: WindowsBrokerRecoveryClaim,
): boolean {
  return (
    claim.controllerId === record.controllerId &&
    claim.brokerInstanceId === record.brokerInstanceId &&
    claim.buildId === record.buildId &&
    claim.sessionId === record.sessionId &&
    claim.generation === record.generation &&
    claim.bundleId === record.bundleId &&
    claim.bundleHash === record.bundleHash &&
    claim.launchIdentityHash === record.launchIdentityHash &&
    claim.rootPid === record.rootPid &&
    claim.rootCreationTime === record.rootCreationTime &&
    claim.priorOwnerHostId === record.ownerHostId &&
    claim.priorOwnerHostCreationTime === record.ownerHostCreationTime &&
    claim.priorSchedulerLeaseName === record.schedulerLeaseName &&
    claim.priorSchedulerEpoch === record.schedulerEpoch &&
    claim.priorControllerVersion === record.controllerVersion &&
    claim.recoveryEpoch > record.schedulerEpoch &&
    (claim.recoveryOwnerId !== record.ownerHostId ||
      claim.recoveryOwnerCreationTime !== record.ownerHostCreationTime)
  );
}

function fakeEmptyProof(
  record: FakeControllerRecord,
  issuedAt: string,
  sign: (proofPayloadHash: string) => string,
): WindowsBrokerEmptyProof {
  const payload = windowsBrokerEmptyProofPayloadSchema.parse({
    schemaVersion: 1,
    proofKind: "fake-controller-empty-v1",
    controllerId: record.controllerId,
    brokerInstanceId: record.brokerInstanceId,
    buildId: record.buildId,
    bundleHash: record.bundleHash,
    launchIdentityHash: record.launchIdentityHash,
    sessionId: record.sessionId,
    generation: record.generation,
    originalOwnerHostId: record.ownerHostId,
    originalOwnerHostCreationTime: record.ownerHostCreationTime,
    originalSchedulerLeaseName: record.schedulerLeaseName,
    originalSchedulerEpoch: record.schedulerEpoch,
    rootPid: record.rootPid,
    rootCreationTime: record.rootCreationTime,
    controllerVersion: record.controllerVersion,
    ownerAuthorityRevoked: true,
    activeProcessCount: 0,
    processIds: [],
    ...(record.recoveryOwnerId
      ? {
          recoveryOwnerId: record.recoveryOwnerId,
          recoveryEpoch: record.recoveryEpoch,
        }
      : {}),
    recoveryClaimHash: record.recoveryClaimHash ?? null,
    issuedAt,
  });
  const proofPayloadHash = payloadHash(payload);
  return windowsBrokerEmptyProofSchema.parse({
    ...payload,
    proofPayloadHash,
    brokerProof: parseGenerated(opaqueNonceSchema, sign(proofPayloadHash)),
  });
}

function emptyProofPayload(
  proof: Omit<
    WindowsBrokerEmptyProof,
    "proofPayloadHash" | "brokerProof"
  > & {
    proofPayloadHash?: string;
    brokerProof?: string;
  },
): z.infer<typeof windowsBrokerEmptyProofPayloadSchema> {
  return {
    schemaVersion: proof.schemaVersion,
    proofKind: proof.proofKind,
    controllerId: proof.controllerId,
    brokerInstanceId: proof.brokerInstanceId,
    buildId: proof.buildId,
    bundleHash: proof.bundleHash,
    launchIdentityHash: proof.launchIdentityHash,
    sessionId: proof.sessionId,
    generation: proof.generation,
    originalOwnerHostId: proof.originalOwnerHostId,
    originalOwnerHostCreationTime: proof.originalOwnerHostCreationTime,
    originalSchedulerLeaseName: proof.originalSchedulerLeaseName,
    originalSchedulerEpoch: proof.originalSchedulerEpoch,
    rootPid: proof.rootPid,
    rootCreationTime: proof.rootCreationTime,
    controllerVersion: proof.controllerVersion,
    ownerAuthorityRevoked: proof.ownerAuthorityRevoked,
    activeProcessCount: proof.activeProcessCount,
    processIds: proof.processIds,
    ...(proof.recoveryOwnerId
      ? {
          recoveryOwnerId: proof.recoveryOwnerId,
          recoveryEpoch: proof.recoveryEpoch,
        }
      : {}),
    recoveryClaimHash: proof.recoveryClaimHash,
    issuedAt: proof.issuedAt,
  };
}
