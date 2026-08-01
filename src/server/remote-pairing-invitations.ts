import { createHash, randomBytes } from "node:crypto";

import { StoreConflictError } from "./store";

const invitations = new Map<string, number>();
const MAX_INVITATIONS = 8;
const INVITATION_TTL_MS = 5 * 60_000;

export function createRemotePairingInvitation(now = Date.now()) {
  purge(now);
  while (invitations.size >= MAX_INVITATIONS) {
    invitations.delete(invitations.keys().next().value!);
  }
  const token = randomBytes(32).toString("base64url");
  const expiresAt = now + INVITATION_TTL_MS;
  invitations.set(hash(token), expiresAt);
  return { token, expiresAt: new Date(expiresAt).toISOString() };
}

export function consumeRemotePairingInvitation(token: string | undefined, now = Date.now()) {
  purge(now);
  if (!token || !/^[A-Za-z0-9_-]{43}$/u.test(token)) {
    throw new StoreConflictError("The remote pairing invitation is invalid or expired.");
  }
  const tokenHash = hash(token);
  const expiresAt = invitations.get(tokenHash);
  invitations.delete(tokenHash);
  if (!expiresAt || expiresAt <= now) {
    throw new StoreConflictError("The remote pairing invitation is invalid or expired.");
  }
}

export function resetRemotePairingInvitationsForTest() {
  invitations.clear();
}

function purge(now: number) {
  for (const [tokenHash, expiresAt] of invitations) {
    if (expiresAt <= now) invitations.delete(tokenHash);
  }
}

function hash(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
