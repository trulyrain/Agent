import { z } from "zod";

import { payloadHash } from "../canonical";
import {
  terminalDimensionsSchema,
  terminalRelativeCwdSchema,
} from "./terminal-protocol";

export const WINDOWS_BROKER_TERMINAL_PROTOCOL_VERSION = 1 as const;
export const WINDOWS_BROKER_TERMINAL_MAX_WORKSPACE_BYTES = 32 * 1024;

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const identifierSchema = z.string().min(1).max(200).regex(IDENTIFIER);
const sha256HexSchema = z.string().length(64).regex(SHA256_HEX);
const positiveSafeIntegerSchema = z.number().int().positive().safe();
const opaqueCapabilitySchema = z
  .string()
  .min(32)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/);

const terminalLaunchBindingPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    protocolVersion: z.literal(
      WINDOWS_BROKER_TERMINAL_PROTOCOL_VERSION,
    ),
    terminalSessionId: identifierSchema,
    generation: positiveSafeIntegerSchema,
    projectId: identifierSchema,
    workspaceBindingId: identifierSchema,
    workspaceBindingRevision: positiveSafeIntegerSchema,
    canonicalWorkspaceHash: sha256HexSchema,
    canonicalWorkspaceByteCount: z
      .number()
      .int()
      .positive()
      .max(WINDOWS_BROKER_TERMINAL_MAX_WORKSPACE_BYTES),
    shellProfileId: identifierSchema,
    relativeCwd: terminalRelativeCwdSchema,
    dimensions: terminalDimensionsSchema,
    launchNonceHash: sha256HexSchema,
  })
  .strict();

export const windowsBrokerTerminalLaunchBindingSchema =
  terminalLaunchBindingPayloadSchema
    .and(
      z
        .object({
          launchBindingHash: sha256HexSchema,
        })
        .strict(),
    )
    .superRefine((value, context) => {
      if (
        payloadHash(terminalLaunchBindingPayload(value)) !==
        value.launchBindingHash
      ) {
        context.addIssue({
          code: "custom",
          message: "The terminal launch binding hash does not match.",
        });
      }
    });

export type WindowsBrokerTerminalLaunchBindingPayload = z.infer<
  typeof terminalLaunchBindingPayloadSchema
>;
export type WindowsBrokerTerminalLaunchBinding = z.infer<
  typeof windowsBrokerTerminalLaunchBindingSchema
>;

export function sealWindowsBrokerTerminalLaunchBinding(
  input: WindowsBrokerTerminalLaunchBindingPayload,
): WindowsBrokerTerminalLaunchBinding {
  const payload = terminalLaunchBindingPayloadSchema.parse(input);
  return Object.freeze(
    windowsBrokerTerminalLaunchBindingSchema.parse({
      ...payload,
      launchBindingHash: payloadHash(payload),
    }),
  );
}

export const windowsBrokerTerminalControllerStateSchema = z.enum([
  "prepared",
  "armed-suspended",
  "running",
  "terminating",
  "empty",
]);

export const windowsBrokerTerminalPrepareParamsSchema = z
  .object({
    operationId: identifierSchema,
    expectedBrokerInstanceId: opaqueCapabilitySchema,
    expectedBuildId: sha256HexSchema,
    ownerHostId: identifierSchema,
    ownerHostCreationTime: z.string().datetime({ offset: true }),
    schedulerLeaseName: identifierSchema,
    schedulerEpoch: positiveSafeIntegerSchema,
    launch: windowsBrokerTerminalLaunchBindingSchema,
  })
  .strict();

export type WindowsBrokerTerminalPrepareParams = z.infer<
  typeof windowsBrokerTerminalPrepareParamsSchema
>;

export const windowsBrokerTerminalControllerSchema = z
  .object({
    schemaVersion: z.literal(1),
    controllerId: opaqueCapabilitySchema,
    brokerInstanceId: opaqueCapabilitySchema,
    buildId: sha256HexSchema,
    terminalSessionId: identifierSchema,
    generation: positiveSafeIntegerSchema,
    launchBindingHash: sha256HexSchema,
    ownerHostId: identifierSchema,
    ownerHostCreationTime: z.string().datetime({ offset: true }),
    schedulerLeaseName: identifierSchema,
    schedulerEpoch: positiveSafeIntegerSchema,
    state: windowsBrokerTerminalControllerStateSchema,
    controllerVersion: positiveSafeIntegerSchema,
    rootPid: z.number().int().positive().max(0xffff_ffff).optional(),
    rootCreationTime: z.string().min(1).max(64).optional(),
    processTreeBoundary: z.literal(
      "windows-job-kill-on-close-v1",
    ),
    terminalBoundary: z.literal("conpty-v1"),
    rootSuspendedAssignedBeforeResume: z.boolean(),
    remoteHandlesExported: z.literal(false),
  })
  .strict()
  .superRefine((value, context) => {
    const processExists = value.state !== "prepared";
    if (
      processExists !==
      (value.rootPid !== undefined &&
        value.rootCreationTime !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "A prepared controller cannot claim a process identity, and every armed or later controller requires one.",
      });
    }
    if (
      processExists &&
      !value.rootSuspendedAssignedBeforeResume
    ) {
      context.addIssue({
        code: "custom",
        message:
          "A terminal process must be assigned to its Job before resume.",
      });
    }
  });

export type WindowsBrokerTerminalController = z.infer<
  typeof windowsBrokerTerminalControllerSchema
>;

const terminalControllerCommandBaseSchema = z
  .object({
    operationId: identifierSchema,
    controllerId: opaqueCapabilitySchema,
    brokerInstanceId: opaqueCapabilitySchema,
    buildId: sha256HexSchema,
    terminalSessionId: identifierSchema,
    generation: positiveSafeIntegerSchema,
    launchBindingHash: sha256HexSchema,
    expectedControllerVersion: positiveSafeIntegerSchema,
  })
  .strict();

export const windowsBrokerTerminalCommitParamsSchema =
  terminalControllerCommandBaseSchema
    .extend({
      pathTransferHash: sha256HexSchema,
    })
    .strict();

export const windowsBrokerTerminalResizeParamsSchema =
  terminalControllerCommandBaseSchema
    .extend({
      dimensions: terminalDimensionsSchema,
    })
    .strict();

export const windowsBrokerTerminalSignalParamsSchema =
  terminalControllerCommandBaseSchema
    .extend({
      signal: z.enum(["interrupt", "terminate"]),
    })
    .strict();

export const windowsBrokerTerminalTerminateParamsSchema =
  terminalControllerCommandBaseSchema
    .extend({
      reason: z.enum([
        "user-request",
        "timeout",
        "host-shutdown",
        "startup-failure",
      ]),
    })
    .strict();

export const windowsBrokerTerminalEmptyProofSchema = z
  .object({
    schemaVersion: z.literal(1),
    proofKind: z.literal("windows-job-empty-v1"),
    controllerId: opaqueCapabilitySchema,
    brokerInstanceId: opaqueCapabilitySchema,
    buildId: sha256HexSchema,
    terminalSessionId: identifierSchema,
    generation: positiveSafeIntegerSchema,
    launchBindingHash: sha256HexSchema,
    rootPid: z.number().int().positive().max(0xffff_ffff),
    rootCreationTime: z.string().min(1).max(64),
    controllerVersion: positiveSafeIntegerSchema,
    ownerAuthorityRevoked: z.literal(true),
    activeProcessCount: z.literal(0),
    processIds: z.array(z.never()).length(0),
    conptyClosed: z.literal(true),
    outputProducersClosed: z.literal(true),
    issuedAt: z.string().datetime({ offset: true }),
    proofPayloadHash: sha256HexSchema,
    brokerProof: opaqueCapabilitySchema,
  })
  .strict();

function terminalLaunchBindingPayload(
  value: WindowsBrokerTerminalLaunchBinding,
): WindowsBrokerTerminalLaunchBindingPayload {
  return {
    schemaVersion: value.schemaVersion,
    protocolVersion: value.protocolVersion,
    terminalSessionId: value.terminalSessionId,
    generation: value.generation,
    projectId: value.projectId,
    workspaceBindingId: value.workspaceBindingId,
    workspaceBindingRevision: value.workspaceBindingRevision,
    canonicalWorkspaceHash: value.canonicalWorkspaceHash,
    canonicalWorkspaceByteCount: value.canonicalWorkspaceByteCount,
    shellProfileId: value.shellProfileId,
    relativeCwd: value.relativeCwd,
    dimensions: value.dimensions,
    launchNonceHash: value.launchNonceHash,
  };
}
