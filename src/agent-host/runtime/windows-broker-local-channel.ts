import { z } from "zod";

import { payloadHash } from "../canonical";
import type {
  WindowsBrokerAttestationVerifier,
  WindowsBrokerAuthenticatedChannel,
} from "./windows-broker-protocol";

const SHA256_HEX = /^[a-f0-9]{64}$/;
const TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const OPAQUE_CAPABILITY = /^[A-Za-z0-9_-]{32,160}$/;
const WINDOWS_DWORD_MAX = 0xffff_ffff;

const sha256HexSchema = z.string().length(64).regex(SHA256_HEX);
const processIdSchema = z
  .number()
  .int()
  .positive()
  .max(WINDOWS_DWORD_MAX);
const timestampSchema = z
  .string()
  .min(20)
  .max(40)
  .regex(TIMESTAMP)
  .refine((value) => Number.isFinite(Date.parse(value)));

const windowsBrokerLocalChannelAttestationPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    transport: z.literal("windows-named-pipe-v1"),
    pipeScope: z.literal("local-machine-only"),
    remoteClientsRejected: z.literal(true),
    explicitDacl: z.literal(true),
    defaultDaclUsed: z.literal(false),
    brokerServiceSidType: z.literal("restricted"),
    brokerServiceSidHash: sha256HexSchema,
    hostLogonSidHash: sha256HexSchema,
    brokerProcessId: processIdSchema,
    brokerProcessCreationTime: timestampSchema,
    hostProcessId: processIdSchema,
    hostProcessCreationTime: timestampSchema,
    brokerInstanceId: z
      .string()
      .min(32)
      .max(160)
      .regex(OPAQUE_CAPABILITY),
    brokerBuildHash: sha256HexSchema,
    connectionNonceHash: sha256HexSchema,
    issuedAt: timestampSchema,
  })
  .strict();

export const windowsBrokerLocalChannelAttestationSchema =
  windowsBrokerLocalChannelAttestationPayloadSchema
    .and(
      z
        .object({
          bindingHash: sha256HexSchema,
        })
        .strict(),
    )
    .superRefine((value, context) => {
      if (payloadHash(localChannelPayload(value)) !== value.bindingHash) {
        context.addIssue({
          code: "custom",
          message: "The local channel binding hash does not match.",
        });
      }
    });

export type WindowsBrokerLocalChannelAttestation = z.infer<
  typeof windowsBrokerLocalChannelAttestationSchema
>;
export type WindowsBrokerLocalChannelAttestationPayload = z.infer<
  typeof windowsBrokerLocalChannelAttestationPayloadSchema
>;

export function sealWindowsBrokerLocalChannelAttestation(
  input: WindowsBrokerLocalChannelAttestationPayload,
): WindowsBrokerLocalChannelAttestation {
  const payload = windowsBrokerLocalChannelAttestationPayloadSchema.parse(input);
  return Object.freeze(
    windowsBrokerLocalChannelAttestationSchema.parse({
      ...payload,
      bindingHash: payloadHash(payload),
    }),
  );
}

/**
 * Converts an OS-verified local-channel attestation into the existing Broker
 * client gate. This function validates and binds evidence; it does not inspect
 * a named pipe, process token, DACL, or service configuration itself. Only the
 * future native adapter may create the input from OS queries.
 */
export function authenticatedChannelFromLocalAttestation(
  input: WindowsBrokerLocalChannelAttestation,
  verifyBrokerAttestation: WindowsBrokerAttestationVerifier,
): WindowsBrokerAuthenticatedChannel {
  const attestation = windowsBrokerLocalChannelAttestationSchema.parse(input);
  if (typeof verifyBrokerAttestation !== "function") {
    throw new TypeError("Broker attestation verifier is required.");
  }
  return Object.freeze({
    schemaVersion: 1,
    bindingHash: attestation.bindingHash,
    verifyBrokerAttestation,
  });
}

function localChannelPayload(
  value: WindowsBrokerLocalChannelAttestation,
): WindowsBrokerLocalChannelAttestationPayload {
  return {
    schemaVersion: value.schemaVersion,
    transport: value.transport,
    pipeScope: value.pipeScope,
    remoteClientsRejected: value.remoteClientsRejected,
    explicitDacl: value.explicitDacl,
    defaultDaclUsed: value.defaultDaclUsed,
    brokerServiceSidType: value.brokerServiceSidType,
    brokerServiceSidHash: value.brokerServiceSidHash,
    hostLogonSidHash: value.hostLogonSidHash,
    brokerProcessId: value.brokerProcessId,
    brokerProcessCreationTime: value.brokerProcessCreationTime,
    hostProcessId: value.hostProcessId,
    hostProcessCreationTime: value.hostProcessCreationTime,
    brokerInstanceId: value.brokerInstanceId,
    brokerBuildHash: value.brokerBuildHash,
    connectionNonceHash: value.connectionNonceHash,
    issuedAt: value.issuedAt,
  };
}
