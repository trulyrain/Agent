import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { ForgeConnection } from "@/core/registry";
import type { SecretStore } from "@/server/secrets/store";
import { StoreConflictError } from "@/server/store";

export const FORGE_SETUP_TTL_MS = 15 * 60_000;

export const forgeConnectionSetupSchema = z
  .object({
    schemaVersion: z.literal(1),
    createdAt: z.string().datetime(),
    connectionId: z.string().trim().min(1).max(200).optional(),
    connectionRevision: z.number().int().positive().optional(),
    displayName: z.string().trim().min(1).max(160),
    kind: z.enum(["github", "gitlab"]),
    baseUrl: z.string().url().max(2_048),
    credential: z.string().min(1).max(16_384),
    authenticatedAccountId: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .optional(),
  })
  .strict();

export type ForgeConnectionSetup = z.infer<
  typeof forgeConnectionSetupSchema
>;

function reference(token: string) {
  return `ari:forge:setup:${token}`;
}

export async function stageForgeConnectionSetup(
  secrets: SecretStore,
  input: Omit<
    ForgeConnectionSetup,
    "schemaVersion" | "createdAt"
  >,
): Promise<string> {
  if (!secrets.available()) {
    throw new StoreConflictError(
      "이 서버에서는 Forge 인증정보를 안전하게 임시 보관할 수 없습니다.",
    );
  }
  const token = randomUUID();
  const setup = forgeConnectionSetupSchema.parse({
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ...input,
  });
  await secrets.set(reference(token), JSON.stringify(setup));
  return token;
}

export async function readForgeConnectionSetup(
  secrets: SecretStore,
  token: string,
): Promise<ForgeConnectionSetup> {
  const raw = await secrets.get(reference(token));
  if (!raw) {
    throw new StoreConflictError(
      "Forge 연결 확인 세션이 없거나 만료되었습니다. 다시 확인하세요.",
    );
  }
  const setup = forgeConnectionSetupSchema.parse(
    JSON.parse(raw) as unknown,
  );
  if (
    Date.now() - Date.parse(setup.createdAt) >
    FORGE_SETUP_TTL_MS
  ) {
    await discardForgeConnectionSetup(secrets, token);
    throw new StoreConflictError(
      "Forge 연결 확인 세션이 만료되었습니다. 다시 확인하세요.",
    );
  }
  return setup;
}

export async function discardForgeConnectionSetup(
  secrets: SecretStore,
  token: string,
): Promise<void> {
  await secrets.delete(reference(token));
}

export function forgeCredentialReference(
  connectionId: string,
): string {
  return `ari:forge:${connectionId}:${randomUUID()}`;
}

export function configuredForgeSecretReference(
  connection: ForgeConnection | undefined,
): string | undefined {
  return connection?.secretRef?.kind === "windows-dpapi"
    ? connection.secretRef.reference
    : undefined;
}
