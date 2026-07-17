import { randomUUID } from "node:crypto";
import { z } from "zod";

import type { ProviderConnection } from "@/core/registry";
import type { SecretStore } from "@/server/secrets/store";
import { StoreConflictError } from "@/server/store";

export const PROVIDER_SETUP_TTL_MS = 15 * 60_000;

export const providerSetupSchema = z.object({
  schemaVersion: z.literal(1),
  createdAt: z.string().datetime(),
  providerId: z.string().trim().min(1).max(200).optional(),
  providerRevision: z.number().int().positive().optional(),
  displayName: z.string().trim().min(1).max(160),
  kind: z.enum(["openai-compatible", "openai-api", "gemini-api", "anthropic-api"]),
  baseUrl: z.string().trim().min(1).max(2_048),
  credential: z.string().min(1).max(16_384).optional(),
}).strict();

export type ProviderSetup = z.infer<typeof providerSetupSchema>;

declare global {
  var __ariNonSecretProviderSetups: Map<string, ProviderSetup> | undefined;
}

const nonSecretSetups = globalThis.__ariNonSecretProviderSetups ?? new Map<string, ProviderSetup>();
if (process.env.NODE_ENV !== "production") globalThis.__ariNonSecretProviderSetups = nonSecretSetups;

function reference(token: string) {
  return `ari:provider:setup:${token}`;
}

export async function stageProviderSetup(
  secrets: SecretStore,
  input: Omit<ProviderSetup, "schemaVersion" | "createdAt">,
) {
  await cleanupProviderSetups(secrets);
  const token = randomUUID();
  const setup = providerSetupSchema.parse({
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ...input,
  });
  if (setup.credential) {
    if (!secrets.available()) throw new StoreConflictError("이 서버에서는 인증정보를 안전하게 임시 보관할 수 없습니다.");
    await secrets.set(reference(token), JSON.stringify(setup));
  } else {
    nonSecretSetups.set(token, setup);
  }
  return token;
}

export async function readProviderSetup(secrets: SecretStore, token: string) {
  const inMemory = nonSecretSetups.get(token);
  const raw = inMemory ? JSON.stringify(inMemory) : await secrets.get(reference(token));
  if (!raw) throw new StoreConflictError("연결 확인 세션이 없거나 만료되었습니다. 다시 연결을 확인하세요.");
  const setup = providerSetupSchema.parse(JSON.parse(raw) as unknown);
  if (Date.now() - Date.parse(setup.createdAt) > PROVIDER_SETUP_TTL_MS) {
    await discardProviderSetup(secrets, token);
    throw new StoreConflictError("연결 확인 세션이 만료되었습니다. 다시 연결을 확인하세요.");
  }
  return setup;
}

export async function discardProviderSetup(secrets: SecretStore, token: string) {
  nonSecretSetups.delete(token);
  await secrets.delete(reference(token));
}

export async function cleanupProviderSetups(secrets: SecretStore) {
  const now = Date.now();
  for (const [token, setup] of nonSecretSetups) {
    if (now - Date.parse(setup.createdAt) > PROVIDER_SETUP_TTL_MS) nonSecretSetups.delete(token);
  }
  await secrets.cleanupPending?.(PROVIDER_SETUP_TTL_MS);
}

export function providerSetupNetworkPolicy(baseUrl: string): ProviderConnection["networkPolicy"] {
  const host = new URL(baseUrl).hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]"
    ? "local-only"
    : "fixed-origin";
}
