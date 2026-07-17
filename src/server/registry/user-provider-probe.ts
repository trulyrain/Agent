import type { ModelProfile, ProviderConnection } from "@/core/registry";
import type { SecretStore } from "../secrets/store";
import { reasoningEffortsForModel } from "../providers/reasoning";
import type { AriJsonStore } from "../store";
import { isLikelyChatModel } from "./model-qualification";

export interface UserProviderProbeResult {
  id: string;
  status: "ready" | "degraded" | "unavailable" | "disabled";
  models: string[];
  detail: string;
  checkedAt: string;
}

export async function diagnoseUserProviderConnections(options: {
  store: AriJsonStore;
  secrets: SecretStore;
  fetchImpl?: typeof fetch;
}): Promise<UserProviderProbeResult[]> {
  const registry = await options.store.registrySnapshot();
  const providers = registry.providerConnections.filter((item) => item.managedBy === "user" && !item.userDisabled);
  const results = await Promise.all(providers.map(async (provider) => {
    try {
      return await probe(provider, options.secrets, options.fetchImpl ?? fetch);
    } catch {
      return result(
        provider.id,
        "unavailable",
        [],
        "저장된 인증정보를 읽거나 연결을 확인하지 못했습니다.",
        new Date().toISOString(),
      );
    }
  }));
  await options.store.mutateRegistry((current) => {
    const now = new Date().toISOString();
    for (const result of results) {
      const provider = current.providerConnections.find((item) => item.id === result.id);
      if (!provider) continue;
      provider.health = result.status === "disabled" ? "unavailable" : result.status;
      provider.updatedAt = result.checkedAt;
      if (result.status === "ready") {
        const catalog = new Set(result.models);
        for (const existing of current.modelProfiles.filter((item) => item.providerConnectionId === provider.id && !catalog.has(item.modelId))) {
          existing.availability = "unavailable";
          existing.enabled = false;
          existing.userDisabled = true;
          existing.revision += 1;
          existing.updatedAt = now;
        }
      }
      for (const modelId of result.models) {
        const existing = current.modelProfiles.find((item) => item.providerConnectionId === provider.id && item.modelId === modelId);
        if (existing) {
          existing.availability = result.status === "ready" ? "verified" : existing.availability;
          existing.enabled = existing.userDisabled ? false : existing.enabled && provider.enabled;
          existing.reasoningEfforts = [...reasoningEffortsForModel(provider.kind === "openai-api" ? "openai" : provider.kind, modelId)];
          existing.updatedAt = now;
        } else {
          const model: ModelProfile = {
            schemaVersion: 1,
            id: `model:user-discovered:${stableId(provider.id, modelId)}`,
            revision: 1,
            displayName: modelId,
            enabled: false,
            managedBy: "user",
            providerConnectionId: provider.id,
            modelId,
            capabilities: ["chat"],
            reasoningEfforts: [...reasoningEffortsForModel(provider.kind === "openai-api" ? "openai" : provider.kind, modelId)],
            contextWindowSource: "unknown",
            availability: "verified",
            usageSource: "unavailable",
            createdAt: now,
            updatedAt: now,
          };
          current.modelProfiles.push(model);
        }
      }
    }
  });
  return results;
}

async function probe(provider: ProviderConnection, secrets: SecretStore, fetchImpl: typeof fetch): Promise<UserProviderProbeResult> {
  const checkedAt = new Date().toISOString();
  if (!provider.enabled) return result(provider.id, "disabled", [], "Settings에서 비활성화됨", checkedAt);
  if (!provider.baseUrl) return result(provider.id, "unavailable", [], "Base URL이 없습니다.", checkedAt);
  let credential: string | undefined;
  if (provider.secretRef?.kind === "windows-dpapi") credential = await secrets.get(provider.secretRef.reference);
  if (provider.kind !== "openai-compatible" && !credential) {
    return result(provider.id, "unavailable", [], "저장된 자격 증명이 없습니다.", checkedAt);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const url = new URL(modelPath(provider.kind, provider.baseUrl), ensureTrailingSlash(provider.baseUrl));
    const response = await fetchImpl(url, {
      method: "GET",
      headers: headers(provider.kind, credential),
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return result(provider.id, "unavailable", [], `모델 조회가 HTTP ${response.status}로 실패했습니다.`, checkedAt);
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > 2_000_000) {
      return result(provider.id, "unavailable", [], "모델 catalog 응답이 허용 크기를 초과했습니다.", checkedAt);
    }
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > 2_000_000) {
      return result(provider.id, "unavailable", [], "모델 catalog 응답이 허용 크기를 초과했습니다.", checkedAt);
    }
    const body = JSON.parse(text) as {
      data?: Array<{ id?: string }>;
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    };
    const models = provider.kind === "gemini-api"
      ? (body.models ?? [])
        .filter((item) => !item.supportedGenerationMethods || item.supportedGenerationMethods.includes("generateContent"))
        .map((item) => item.name?.replace(/^models\//, ""))
      : (body.data ?? []).map((item) => item.id);
    const chatModels = models
      .filter((item): item is string => Boolean(item?.trim()))
      .filter((modelId) => isLikelyChatModel(provider.kind, modelId));
    return result(provider.id, "ready", [...new Set(chatModels)].slice(0, 500), "연결 및 모델 조회 성공", checkedAt);
  } catch (error) {
    const message = error instanceof Error && error.name === "AbortError" ? "연결 점검 시간 초과" : "연결 또는 모델 조회 실패";
    return result(provider.id, "unavailable", [], message, checkedAt);
  } finally {
    clearTimeout(timer);
  }
}

function modelPath(kind: ProviderConnection["kind"], baseUrl: string) {
  if (kind === "openai-compatible" && !/\/v\d+(?:beta)?\/?$/i.test(new URL(baseUrl).pathname)) return "v1/models";
  return "models";
}
function ensureTrailingSlash(value: string) { return value.endsWith("/") ? value : `${value}/`; }
function headers(kind: ProviderConnection["kind"], credential?: string): Record<string, string> {
  if (kind === "gemini-api") return { "x-goog-api-key": credential ?? "" };
  if (kind === "anthropic-api") return { "x-api-key": credential ?? "", "anthropic-version": "2023-06-01" };
  return credential ? { authorization: `Bearer ${credential}` } : {};
}
function result(id: string, status: UserProviderProbeResult["status"], models: string[], detail: string, checkedAt: string): UserProviderProbeResult { return { id, status, models, detail, checkedAt }; }
function stableId(providerId: string, modelId: string) {
  return Buffer.from(`${providerId}\0${modelId}`, "utf8").toString("base64url").slice(0, 120);
}
