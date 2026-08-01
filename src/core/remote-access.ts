import { z } from "zod";

const SHA256_HEX = /^[a-f0-9]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export const REMOTE_SESSION_IDLE_TIMEOUT_MS = 15 * 60 * 1_000;
export const REMOTE_SESSION_ABSOLUTE_TIMEOUT_MS = 8 * 60 * 60 * 1_000;
export const REMOTE_PAIRING_TIMEOUT_MS = 5 * 60 * 1_000;

export const remoteCapabilitySchema = z.enum([
  "inbox:read",
  "runs:read",
  "agents:read",
  "artifacts:read",
  "diff:read",
  "question:respond",
  "approval:r1",
  "approval:r2",
  "approval:r3",
  "terminal:input",
  "settings:write",
  "credentials:write",
  "forge:write",
  "files:private",
]);
export type RemoteCapability = z.infer<typeof remoteCapabilitySchema>;
export const remoteCapabilitiesSchema = z
  .array(remoteCapabilitySchema)
  .max(16)
  .refine(
    (capabilities) => new Set(capabilities).size === capabilities.length,
    "Remote capabilities must be unique.",
  );

export const remoteOperationSchema = z.enum([
  "inbox.read",
  "runs.read",
  "agents.read",
  "artifacts.read",
  "diff.read",
  "question.respond",
  "approval.r1.resolve",
  "approval.r2.resolve",
  "approval.r3.resolve",
  "terminal.input",
  "settings.write",
  "credentials.write",
  "forge.write",
  "files.private.read",
]);
export type RemoteOperation = z.infer<typeof remoteOperationSchema>;

export const remoteRiskSchema = z.enum(["R0", "R1", "R2", "R3"]);
export type RemoteRisk = z.infer<typeof remoteRiskSchema>;

export const remoteDeviceSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().uuid(),
    displayName: z.string().trim().min(1).max(80),
    platform: z.enum(["ios", "android", "desktop", "unknown"]),
    status: z.enum(["active", "revoked"]),
    authEpoch: z.number().int().positive(),
    capabilities: remoteCapabilitiesSchema,
    credential: z
      .object({
        credentialIdHash: z.string().regex(SHA256_HEX),
        publicKeyCose: z.string().regex(BASE64URL).max(8_192),
        algorithm: z.number().int(),
        signCount: z.number().int().nonnegative(),
      })
      .strict(),
    createdAt: z.string().datetime(),
    lastSeenAt: z.string().datetime().optional(),
    revokedAt: z.string().datetime().optional(),
  })
  .strict()
  .superRefine((device, context) => {
    if (device.status === "revoked" && !device.revokedAt) {
      context.addIssue({
        code: "custom",
        path: ["revokedAt"],
        message: "A revoked device requires revokedAt.",
      });
    }
    if (device.status === "active" && device.revokedAt) {
      context.addIssue({
        code: "custom",
        path: ["revokedAt"],
        message: "An active device cannot have revokedAt.",
      });
    }
  });
export type RemoteDevice = z.infer<typeof remoteDeviceSchema>;

export const remoteSessionSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().uuid(),
    deviceId: z.string().uuid(),
    authEpoch: z.number().int().positive(),
    tokenHash: z.string().regex(SHA256_HEX),
    csrfSecretHash: z.string().regex(SHA256_HEX),
    status: z.enum(["active", "rotated", "revoked", "expired"]),
    capabilities: remoteCapabilitiesSchema,
    issuedAt: z.string().datetime(),
    lastSeenAt: z.string().datetime(),
    idleExpiresAt: z.string().datetime(),
    absoluteExpiresAt: z.string().datetime(),
    rotatedFromSessionId: z.string().uuid().optional(),
    revokedAt: z.string().datetime().optional(),
  })
  .strict()
  .superRefine((session, context) => {
    const issuedAt = Date.parse(session.issuedAt);
    const lastSeenAt = Date.parse(session.lastSeenAt);
    const idleExpiresAt = Date.parse(session.idleExpiresAt);
    const absoluteExpiresAt = Date.parse(session.absoluteExpiresAt);
    if (
      lastSeenAt < issuedAt ||
      idleExpiresAt <= lastSeenAt ||
      absoluteExpiresAt <= issuedAt ||
      idleExpiresAt > absoluteExpiresAt
    ) {
      context.addIssue({
        code: "custom",
        path: ["idleExpiresAt"],
        message: "Remote session timestamps are inconsistent.",
      });
    }
    if (
      session.status !== "active" &&
      !session.revokedAt
    ) {
      context.addIssue({
        code: "custom",
        path: ["revokedAt"],
        message: "A terminal remote session requires revokedAt.",
      });
    }
  });
export type RemoteSession = z.infer<typeof remoteSessionSchema>;

export const remotePairingChallengeSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().uuid(),
    pairingSecretHash: z.string().regex(SHA256_HEX),
    webauthnChallengeHash: z.string().regex(SHA256_HEX),
    requestedDisplayName: z.string().trim().min(1).max(80),
    requestedPlatform: z.enum(["ios", "android", "desktop", "unknown"]),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    consumedAt: z.string().datetime().optional(),
  })
  .strict()
  .superRefine((challenge, context) => {
    if (Date.parse(challenge.expiresAt) <= Date.parse(challenge.createdAt)) {
      context.addIssue({
        code: "custom",
        path: ["expiresAt"],
        message: "Pairing challenge must expire after creation.",
      });
    }
  });
export type RemotePairingChallenge = z.infer<
  typeof remotePairingChallengeSchema
>;

export const publicRemoteDeviceSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().uuid(),
    displayName: z.string().trim().min(1).max(80),
    platform: z.enum(["ios", "android", "desktop", "unknown"]),
    status: z.enum(["active", "revoked"]),
    capabilities: remoteCapabilitiesSchema,
    createdAt: z.string().datetime(),
    lastSeenAt: z.string().datetime().optional(),
    revokedAt: z.string().datetime().optional(),
  })
  .strict();
export type PublicRemoteDevice = z.infer<typeof publicRemoteDeviceSchema>;

export const publicRemoteSessionSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().uuid(),
    deviceId: z.string().uuid(),
    status: z.enum(["active", "rotated", "revoked", "expired"]),
    capabilities: remoteCapabilitiesSchema,
    issuedAt: z.string().datetime(),
    lastSeenAt: z.string().datetime(),
    idleExpiresAt: z.string().datetime(),
    absoluteExpiresAt: z.string().datetime(),
    revokedAt: z.string().datetime().optional(),
  })
  .strict();
export type PublicRemoteSession = z.infer<typeof publicRemoteSessionSchema>;

export function projectRemoteDevice(
  device: RemoteDevice,
): PublicRemoteDevice {
  return {
    schemaVersion: 1,
    id: device.id,
    displayName: device.displayName,
    platform: device.platform,
    status: device.status,
    capabilities: [...device.capabilities],
    createdAt: device.createdAt,
    ...(device.lastSeenAt ? { lastSeenAt: device.lastSeenAt } : {}),
    ...(device.revokedAt ? { revokedAt: device.revokedAt } : {}),
  };
}

export function projectRemoteSession(
  session: RemoteSession,
): PublicRemoteSession {
  return {
    schemaVersion: 1,
    id: session.id,
    deviceId: session.deviceId,
    status: session.status,
    capabilities: [...session.capabilities],
    issuedAt: session.issuedAt,
    lastSeenAt: session.lastSeenAt,
    idleExpiresAt: session.idleExpiresAt,
    absoluteExpiresAt: session.absoluteExpiresAt,
    ...(session.revokedAt ? { revokedAt: session.revokedAt } : {}),
  };
}

interface RemoteOperationPolicy {
  capability: RemoteCapability;
  risk: RemoteRisk;
  mutation: boolean;
  hardDenied: boolean;
}

export const REMOTE_OPERATION_POLICIES = Object.freeze<
  Record<RemoteOperation, RemoteOperationPolicy>
>({
  "inbox.read": policy("inbox:read", "R0"),
  "runs.read": policy("runs:read", "R0"),
  "agents.read": policy("agents:read", "R0"),
  "artifacts.read": policy("artifacts:read", "R0"),
  "diff.read": policy("diff:read", "R0"),
  "question.respond": policy("question:respond", "R1", true),
  "approval.r1.resolve": policy("approval:r1", "R1", true),
  "approval.r2.resolve": policy("approval:r2", "R2", true),
  "approval.r3.resolve": policy("approval:r3", "R3", true, true),
  "terminal.input": policy("terminal:input", "R2", true, true),
  "settings.write": policy("settings:write", "R2", true, true),
  "credentials.write": policy("credentials:write", "R3", true, true),
  "forge.write": policy("forge:write", "R2", true, true),
  "files.private.read": policy("files:private", "R2", false, true),
});

export type RemoteAuthorizationDenial =
  | "unauthenticated"
  | "transport_not_secure"
  | "untrusted_network"
  | "origin_not_verified"
  | "csrf_not_verified"
  | "device_revoked"
  | "session_inactive"
  | "session_expired"
  | "session_epoch_stale"
  | "session_device_mismatch"
  | "capability_missing"
  | "operation_local_only";

export const remoteAuthorizationDenialSchema = z.enum([
  "unauthenticated",
  "transport_not_secure",
  "untrusted_network",
  "origin_not_verified",
  "csrf_not_verified",
  "device_revoked",
  "session_inactive",
  "session_expired",
  "session_epoch_stale",
  "session_device_mismatch",
  "capability_missing",
  "operation_local_only",
]);

export type RemoteAuthorizationDecision =
  | {
      allowed: true;
      operation: RemoteOperation;
      capability: RemoteCapability;
      risk: RemoteRisk;
      deviceId: string;
      sessionId: string;
    }
  | {
      allowed: false;
      operation: RemoteOperation;
      reason: RemoteAuthorizationDenial;
    };

export const remoteAuthorizationDecisionSchema = z.discriminatedUnion(
  "allowed",
  [
    z
      .object({
        allowed: z.literal(true),
        operation: remoteOperationSchema,
        capability: remoteCapabilitySchema,
        risk: remoteRiskSchema,
        deviceId: z.string().uuid(),
        sessionId: z.string().uuid(),
      })
      .strict(),
    z
      .object({
        allowed: z.literal(false),
        operation: remoteOperationSchema,
        reason: remoteAuthorizationDenialSchema,
      })
      .strict(),
  ],
);

export interface RemoteAuthorizationInput {
  operation: RemoteOperation;
  now: string;
  device?: RemoteDevice;
  session?: RemoteSession;
  tokenVerified: boolean;
  loopbackVerified?: boolean;
  tlsVerified: boolean;
  trustedPrivateNetwork: boolean;
  originVerified: boolean;
  csrfVerified: boolean;
}

export function authorizeRemoteOperation(
  input: RemoteAuthorizationInput,
): RemoteAuthorizationDecision {
  const policy = REMOTE_OPERATION_POLICIES[input.operation];
  if (!input.device || !input.session || !input.tokenVerified) {
    return denied(input.operation, "unauthenticated");
  }
  if (!input.loopbackVerified && !input.tlsVerified) {
    return denied(input.operation, "transport_not_secure");
  }
  if (!input.loopbackVerified && !input.trustedPrivateNetwork) {
    return denied(input.operation, "untrusted_network");
  }
  if (!input.originVerified) {
    return denied(input.operation, "origin_not_verified");
  }
  if (policy.mutation && !input.csrfVerified) {
    return denied(input.operation, "csrf_not_verified");
  }
  if (input.device.status !== "active") {
    return denied(input.operation, "device_revoked");
  }
  if (input.session.status !== "active") {
    return denied(input.operation, "session_inactive");
  }
  if (input.session.deviceId !== input.device.id) {
    return denied(input.operation, "session_device_mismatch");
  }
  if (input.session.authEpoch !== input.device.authEpoch) {
    return denied(input.operation, "session_epoch_stale");
  }
  const now = Date.parse(input.now);
  if (
    !Number.isFinite(now) ||
    now >= Date.parse(input.session.idleExpiresAt) ||
    now >= Date.parse(input.session.absoluteExpiresAt)
  ) {
    return denied(input.operation, "session_expired");
  }
  if (
    !input.device.capabilities.includes(policy.capability) ||
    !input.session.capabilities.includes(policy.capability)
  ) {
    return denied(input.operation, "capability_missing");
  }
  if (policy.hardDenied || policy.risk === "R3") {
    return denied(input.operation, "operation_local_only");
  }
  return {
    allowed: true,
    operation: input.operation,
    capability: policy.capability,
    risk: policy.risk,
    deviceId: input.device.id,
    sessionId: input.session.id,
  };
}

export function revokeRemoteDevice(
  device: RemoteDevice,
  sessions: readonly RemoteSession[],
  revokedAt: string,
): { device: RemoteDevice; sessions: RemoteSession[] } {
  if (device.status === "revoked") {
    return { device, sessions: [...sessions] };
  }
  const nextDevice = remoteDeviceSchema.parse({
    ...device,
    status: "revoked",
    authEpoch: device.authEpoch + 1,
    revokedAt,
  });
  const nextSessions = sessions.map((session) =>
    session.deviceId === device.id && session.status === "active"
      ? remoteSessionSchema.parse({
          ...session,
          status: "revoked",
          revokedAt,
        })
      : session,
  );
  return { device: nextDevice, sessions: nextSessions };
}

export function expireRemoteSession(
  session: RemoteSession,
  expiredAt: string,
): RemoteSession {
  if (session.status !== "active") return session;
  return remoteSessionSchema.parse({
    ...session,
    status: "expired",
    revokedAt: expiredAt,
  });
}

function policy(
  capability: RemoteCapability,
  risk: RemoteRisk,
  mutation = false,
  hardDenied = false,
): RemoteOperationPolicy {
  return { capability, risk, mutation, hardDenied };
}

function denied(
  operation: RemoteOperation,
  reason: RemoteAuthorizationDenial,
): RemoteAuthorizationDecision {
  return { allowed: false, operation, reason };
}
