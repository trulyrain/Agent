import { randomUUID } from "node:crypto";

import type { AriExportBundle } from "./data-transfer";
import { StoreValidationError } from "./store";

const TTL_MS = 15 * 60 * 1_000;

interface PendingImport {
  bundle: AriExportBundle;
  expiresAt: number;
}

const sessions = globalThis.__ariPendingImports ?? new Map<string, PendingImport>();
if (process.env.NODE_ENV !== "production") globalThis.__ariPendingImports = sessions;

declare global {
  var __ariPendingImports: Map<string, PendingImport> | undefined;
}

export function createImportSession(bundle: AriExportBundle) {
  purgeImportSessions();
  const token = randomUUID();
  sessions.set(token, { bundle, expiresAt: Date.now() + TTL_MS });
  return token;
}

export function consumeImportSession(token: string): AriExportBundle {
  purgeImportSessions();
  const session = sessions.get(token);
  sessions.delete(token);
  if (!session) throw new StoreValidationError("Import preview token is missing or has expired.");
  return session.bundle;
}

function purgeImportSessions() {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(token);
  }
}
