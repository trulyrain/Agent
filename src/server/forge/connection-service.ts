import { randomUUID } from "node:crypto";

import { z } from "zod";

import { GitHubReadAdapter } from "@/agent-host/forge/github-read-adapter";
import { GitLabReadAdapter } from "@/agent-host/forge/gitlab-read-adapter";
import type {
  ForgeConnection,
  RegistryAuditEvent,
  RegistryCollections,
} from "@/core/registry";
import type { AriJsonStore } from "@/server/store";
import { StoreConflictError, StoreNotFoundError } from "@/server/store";

const displayNameSchema = z.string().trim().min(1).max(160);

export const forgeConnectionPrepareSchema = z
  .object({
    connectionId: z.string().trim().min(1).max(200).optional(),
    displayName: displayNameSchema,
    kind: z.enum(["github", "gitlab"]),
    baseUrl: z.string().trim().min(1).max(2_048),
    credential: z.string().min(1).max(16_384).optional(),
  })
  .strict();

export const forgeConnectionCommitSchema = z
  .object({
    setupToken: z.string().uuid(),
    enabled: z.boolean().default(true),
  })
  .strict();

export type ForgeConnectionPrepareInput = z.infer<
  typeof forgeConnectionPrepareSchema
>;

export interface ForgeProbeResult {
  status: "ready" | "unauthorized" | "unavailable";
  detail: string;
  authenticatedAccountId?: string;
}

export function validateForgeBaseUrl(
  kind: ForgeConnection["kind"],
  value: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new StoreConflictError("Forge URL이 올바르지 않습니다.");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    throw new StoreConflictError(
      "Forge URL은 인증정보·경로·쿼리 없는 HTTPS origin이어야 합니다.",
    );
  }
  if (
    kind === "github" &&
    (parsed.hostname === "api.github.com" ||
      parsed.hostname === "raw.githubusercontent.com")
  ) {
    throw new StoreConflictError(
      "GitHub 연결에는 API 주소가 아니라 https://github.com 또는 GHES origin을 입력하세요.",
    );
  }
  return parsed.origin;
}

export async function probeForgeConnection(input: {
  connectionId: string;
  connectionRevision: number;
  kind: ForgeConnection["kind"];
  baseUrl: string;
  credential: string;
  fetchImpl?: typeof fetch;
}): Promise<ForgeProbeResult> {
  const baseUrl = validateForgeBaseUrl(input.kind, input.baseUrl);
  const adapter =
    input.kind === "github"
      ? new GitHubReadAdapter({
          connectionId: input.connectionId,
          connectionRevision: input.connectionRevision,
          apiBaseUrl:
            baseUrl === "https://github.com"
              ? "https://api.github.com"
              : baseUrl,
          apiPath:
            baseUrl === "https://github.com" ? "/" : "/api/v3/",
          webBaseUrl: baseUrl,
          resolveToken: async () => input.credential,
          ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        })
      : new GitLabReadAdapter({
          connectionId: input.connectionId,
          connectionRevision: input.connectionRevision,
          baseUrl,
          resolveAccessToken: async () => input.credential,
          ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        });
  const health = await adapter.probe();
  if (health.status === "ready") {
    return {
      status: "ready",
      detail: "연결과 인증을 확인했습니다.",
      ...(health.authenticatedUserExternalId
        ? {
            authenticatedAccountId:
              health.authenticatedUserExternalId,
          }
        : {}),
    };
  }
  if (health.status === "unauthorized") {
    return {
      status: "unauthorized",
      detail: "인증정보가 거부되었습니다. Token 권한과 만료 상태를 확인하세요.",
    };
  }
  return {
    status: "unavailable",
    detail: "Forge 서버에 연결하지 못했습니다.",
  };
}

export class ForgeConnectionService {
  constructor(private readonly store: AriJsonStore) {}

  async commit(input: {
    connectionId?: string;
    newConnectionId?: string;
    expectedRevision?: number;
    displayName: string;
    kind: ForgeConnection["kind"];
    baseUrl: string;
    enabled: boolean;
    secretReference: string;
    authenticatedAccountId?: string;
  }): Promise<ForgeConnection> {
    const baseUrl = validateForgeBaseUrl(input.kind, input.baseUrl);
    const now = new Date().toISOString();
    return this.store.mutateRegistry((registry) => {
      if (input.connectionId) {
        const connection = required(
          registry.forgeConnections,
          input.connectionId,
        );
        if (
          connection.managedBy !== "user" ||
          connection.userDisabled
        ) {
          throw new StoreConflictError(
            "편집할 사용자 Forge 연결을 찾지 못했습니다.",
          );
        }
        if (connection.kind !== input.kind) {
          throw new StoreConflictError(
            "기존 Forge 연결의 타입은 변경할 수 없습니다.",
          );
        }
        if (
          input.expectedRevision !== undefined &&
          connection.revision !== input.expectedRevision
        ) {
          throw new StoreConflictError(
            "연결 확인 이후 Forge 설정이 변경되었습니다. 다시 확인하세요.",
          );
        }
        const previousRevision = connection.revision;
        connection.displayName = input.displayName;
        connection.baseUrl = baseUrl;
        connection.enabled = input.enabled;
        connection.secretConfigured = true;
        connection.secretRef = {
          kind: "windows-dpapi",
          reference: input.secretReference,
        };
        connection.health = "ready";
        if (input.authenticatedAccountId) {
          connection.authenticatedAccountId =
            input.authenticatedAccountId;
        } else {
          delete connection.authenticatedAccountId;
        }
        connection.revision += 1;
        connection.updatedAt = now;
        appendAudit(
          registry,
          connection.id,
          "updated",
          previousRevision,
          connection.revision,
          [
            "displayName",
            "baseUrl",
            "enabled",
            "secretConfigured",
            "health",
            "authenticatedAccountId",
          ],
          now,
        );
        return connection;
      }

      const connection: ForgeConnection = {
        schemaVersion: 1,
        id: input.newConnectionId ?? `forge:user:${randomUUID()}`,
        revision: 1,
        displayName: input.displayName,
        enabled: input.enabled,
        managedBy: "user",
        kind: input.kind,
        baseUrl,
        secretRef: {
          kind: "windows-dpapi",
          reference: input.secretReference,
        },
        secretConfigured: true,
        health: "ready",
        ...(input.authenticatedAccountId
          ? {
              authenticatedAccountId:
                input.authenticatedAccountId,
            }
          : {}),
        createdAt: now,
        updatedAt: now,
      };
      registry.forgeConnections.push(connection);
      appendAudit(
        registry,
        connection.id,
        "created",
        undefined,
        1,
        [
          "displayName",
          "kind",
          "baseUrl",
          "enabled",
          "secretConfigured",
          "health",
          "authenticatedAccountId",
        ],
        now,
      );
      return connection;
    });
  }

  async removeCredential(id: string): Promise<ForgeConnection> {
    return this.store.mutateRegistry((registry) => {
      const connection = required(registry.forgeConnections, id);
      if (connection.managedBy !== "user") {
        throw new StoreConflictError(
          "시스템 관리 Forge 인증정보는 Settings에서 변경할 수 없습니다.",
        );
      }
      const previousRevision = connection.revision;
      const now = new Date().toISOString();
      delete connection.secretRef;
      delete connection.authenticatedAccountId;
      connection.secretConfigured = false;
      connection.enabled = false;
      connection.health = "unavailable";
      connection.revision += 1;
      connection.updatedAt = now;
      appendAudit(
        registry,
        id,
        "updated",
        previousRevision,
        connection.revision,
        ["secretConfigured", "enabled", "health"],
        now,
      );
      return connection;
    });
  }

  async remove(id: string): Promise<void> {
    await this.store.mutateRegistry((registry) => {
      const connection = required(registry.forgeConnections, id);
      if (connection.managedBy !== "user") {
        throw new StoreConflictError(
          "시스템 관리 Forge 연결은 제거할 수 없습니다.",
        );
      }
      const previousRevision = connection.revision;
      const now = new Date().toISOString();
      connection.enabled = false;
      connection.userDisabled = true;
      connection.secretConfigured = false;
      delete connection.secretRef;
      delete connection.authenticatedAccountId;
      connection.health = "unavailable";
      connection.revision += 1;
      connection.updatedAt = now;
      appendAudit(
        registry,
        id,
        "deleted",
        previousRevision,
        connection.revision,
        [
          "enabled",
          "userDisabled",
          "secretConfigured",
          "health",
        ],
        now,
      );
    });
  }
}

function required(
  items: ForgeConnection[],
  id: string,
): ForgeConnection {
  const connection = items.find((item) => item.id === id);
  if (!connection) {
    throw new StoreNotFoundError("Forge connection", id);
  }
  return connection;
}

function appendAudit(
  registry: RegistryCollections,
  entityId: string,
  action: RegistryAuditEvent["action"],
  fromRevision: number | undefined,
  toRevision: number,
  changedFields: string[],
  createdAt: string,
): void {
  registry.registryEvents.push({
    schemaVersion: 1,
    id: `registry-event:${randomUUID()}`,
    entityType: "forge",
    entityId,
    action,
    ...(fromRevision ? { fromRevision } : {}),
    toRevision,
    changedFields,
    createdAt,
  });
}
