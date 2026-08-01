import { z } from "zod";

import {
  publicRemoteDeviceSchema,
  publicRemoteSessionSchema,
  remoteAuthorizationDecisionSchema,
  remoteOperationSchema,
} from "../../core/remote-access";

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const binaryValueSchema = z.string().regex(BASE64URL).min(16).max(16_384);
const originSchema = z.string().url().max(512);
const rpIdSchema = z.string().trim().min(1).max(253);

export const remotePairingBeginParamsSchema = z
  .object({
    displayName: z.string().trim().min(1).max(80),
    platform: z.enum(["ios", "android", "desktop", "unknown"]),
    origin: originSchema,
    rpId: rpIdSchema,
  })
  .strict();
export const remotePairingBeginResultSchema = z
  .object({
    challengeId: z.string().uuid(),
    pairingSecret: binaryValueSchema,
    challenge: binaryValueSchema,
    userId: binaryValueSchema,
    rpId: rpIdSchema,
    expiresAt: z.string().datetime(),
  })
  .strict();

export const remotePairingCompleteParamsSchema = z
  .object({
    challengeId: z.string().uuid(),
    pairingSecret: binaryValueSchema,
    origin: originSchema,
    rpId: rpIdSchema,
    credentialId: binaryValueSchema,
    clientDataJson: binaryValueSchema,
    authenticatorData: binaryValueSchema,
  })
  .strict();
export const remotePairingCompleteResultSchema = z
  .object({
    device: publicRemoteDeviceSchema,
  })
  .strict();

export const remoteAuthenticationBeginParamsSchema = z
  .object({
    deviceId: z.string().uuid(),
    origin: originSchema,
    rpId: rpIdSchema,
  })
  .strict();
export const remoteAuthenticationBeginResultSchema = z
  .object({
    challengeId: z.string().uuid(),
    challenge: binaryValueSchema,
    rpId: rpIdSchema,
    expiresAt: z.string().datetime(),
  })
  .strict();

export const remoteAuthenticationCompleteParamsSchema = z
  .object({
    challengeId: z.string().uuid(),
    origin: originSchema,
    rpId: rpIdSchema,
    credentialId: binaryValueSchema,
    clientDataJson: binaryValueSchema,
    authenticatorData: binaryValueSchema,
    signature: binaryValueSchema,
  })
  .strict();
export const remoteAuthenticationCompleteResultSchema = z
  .object({
    device: publicRemoteDeviceSchema,
    deviceVersion: z.number().int().positive(),
    session: publicRemoteSessionSchema,
    accessToken: binaryValueSchema,
    csrfToken: binaryValueSchema,
  })
  .strict();

export const remoteSessionInspectParamsSchema = z
  .object({
    tokenHash: z.string().regex(SHA256_HEX),
    timestamp: z.string().datetime(),
  })
  .strict();
export const remoteSessionInspectResultSchema = z
  .object({
    device: publicRemoteDeviceSchema,
    deviceVersion: z.number().int().positive(),
    session: publicRemoteSessionSchema,
    sessionVersion: z.number().int().positive(),
  })
  .strict();

export const remoteSessionRotateParamsSchema = z
  .object({
    tokenHash: z.string().regex(SHA256_HEX),
    csrfSecretHash: z.string().regex(SHA256_HEX),
    timestamp: z.string().datetime(),
  })
  .strict();
export const remoteSessionRotateResultSchema = z
  .object({
    session: publicRemoteSessionSchema,
    accessToken: binaryValueSchema,
    csrfToken: binaryValueSchema,
  })
  .strict();

export const remoteOperationAuthorizeParamsSchema = z
  .object({
    tokenHash: z.string().regex(SHA256_HEX),
    csrfSecretHash: z.string().regex(SHA256_HEX).optional(),
    operation: remoteOperationSchema,
    timestamp: z.string().datetime(),
    transportClass: z.enum(["loopback", "private-tls"]),
    originVerified: z.boolean(),
  })
  .strict();
export const remoteOperationAuthorizeResultSchema = z
  .object({
    decision: remoteAuthorizationDecisionSchema,
  })
  .strict();

export type RemotePairingBeginParams = z.infer<
  typeof remotePairingBeginParamsSchema
>;
export type RemotePairingCompleteParams = z.infer<
  typeof remotePairingCompleteParamsSchema
>;
export type RemoteAuthenticationBeginParams = z.infer<
  typeof remoteAuthenticationBeginParamsSchema
>;
export type RemoteAuthenticationCompleteParams = z.infer<
  typeof remoteAuthenticationCompleteParamsSchema
>;
export type RemoteOperationAuthorizeParams = z.infer<
  typeof remoteOperationAuthorizeParamsSchema
>;
