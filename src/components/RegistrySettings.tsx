"use client";

import {
  AlertCircle,
  ArrowLeft,
  Bot,
  Check,
  CheckCircle2,
  ChevronRight,
  Cloud,
  Copy,
  ExternalLink,
  Globe2,
  GitBranch,
  KeyRound,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  TerminalSquare,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";

import {
  evaluateAc05Readiness,
  type Ac05WorkspaceSummary,
} from "@/core/ac05-readiness";
import {
  PROVIDER_ADAPTER_MANIFESTS,
  providerAdapterManifest,
  type ConnectionKind,
  type ProviderAdapterManifest,
} from "@/core/provider-manifests";
import { connectionModelIdsEqual } from "@/core/model-identity";
import {
  agentRoleExecutionSupport,
  agentRoleRequiredCapabilities,
} from "./agent-role-labels";
import type { AgentDefinition, ModelProfile, RuntimeProfile } from "@/core/registry";
import type { Sensitivity } from "@/core/types";
import type {
  PublicForgeConnection,
  PublicProviderConnection,
  PublicRegistrySnapshot,
} from "@/server/registry/public";
import { evaluateResearchRuntimeReadiness } from "./research-runtime-readiness";

type Collection = "providers" | "models" | "runtimes" | "agents";
type Tab = "providers" | "agents" | "forge";
type SetupStatus = "ready" | "action-required" | "not-applicable" | "not-verified";
type SetupSummary = {
  runtime: SetupCheck;
  authentication: SetupCheck;
  catalog: SetupCheck;
};
type SetupCheck = { status: SetupStatus; detail: string };
type DiscoveryResult = {
  status: "ready" | "unavailable";
  detail: string;
  models: DiscoveredModel[];
  excludedModels?: ExcludedModel[];
  version?: string;
  modelDiscovery: "provider" | "verified-catalog" | "unavailable";
  setup?: SetupSummary;
  setupToken?: string;
};
type DiscoveredModel = {
  modelId: string;
  displayName: string;
  reasoningEfforts: string[];
  capabilities: string[];
  reasoningSource: "provider" | "verified-catalog" | "provider-default";
};
type ExcludedModel = {
  modelId: string;
  category: "embedding" | "reranking" | "media-generation" | "realtime" | "moderation";
  detail: string;
};
type Owner = {
  key: string;
  type: "provider" | "runtime";
  id: string;
  label: string;
  kind: ConnectionKind;
  enabled: boolean;
  managedBy: string;
  health: string;
  dispatchSupport: "ready" | "registration-only";
};

const officialUrls: Partial<Record<ConnectionKind, string>> = {
  "openai-api": "https://api.openai.com/v1",
  "gemini-api": "https://generativelanguage.googleapis.com/v1beta",
  "anthropic-api": "https://api.anthropic.com/v1",
};
const roleLabels: Record<string, string> = {
  main: "Main (지휘자)",
  planner: "기획",
  researcher: "리서치",
  coder: "코드 구현",
  tester: "테스트",
  architect: "아키텍처",
  deployer: "배포 서비스",
  "usage-monitor": "사용량 모니터링",
  analyst: "분석",
  verifier: "품질 점검",
  synthesizer: "결과 종합",
  custom: "사용자 정의",
};
const roleDescriptions: Record<string, string> = {
  main: "요청을 해석하고 직접 응답하거나 전문 Agent 위임을 결정합니다.",
  planner: "목표를 단계와 검증 가능한 완료 조건으로 구조화합니다.",
  researcher: "근거와 출처를 수집해 조사 결과를 정리합니다.",
  coder: "승인된 workspace 안에서 코드 변경을 구현합니다.",
  tester: "테스트 계획과 제공된 실행 증거를 검토하고 실패 원인과 재현 근거를 확인합니다.",
  architect: "구조, 경계, 확장성과 운영 위험을 검토합니다.",
  deployer: "배포 준비와 서비스 상태를 점검합니다.",
  "usage-monitor": "모델별 사용량과 측정 출처를 추적합니다.",
  analyst: "데이터와 결과를 비교·분석합니다.",
  verifier: "다른 Agent의 결과를 독립적으로 검증합니다.",
  synthesizer: "여러 결과와 실패를 숨기지 않고 최종 답변으로 합성합니다.",
  custom: "사용자 정의 역할입니다. 세부 instructions 편집은 Agent Studio 단계에서 확장됩니다.",
};
const reasoningLabels: Record<string, string> = {
  auto: "Runtime 기본값",
  minimal: "최소",
  low: "낮음",
  medium: "보통",
  high: "높음",
  xhigh: "매우 높음",
  max: "최대",
  ultra: "울트라",
};
const emptySetup = (): SetupSummary => ({
  runtime: { status: "not-verified", detail: "아직 확인되지 않았습니다." },
  authentication: { status: "not-verified", detail: "아직 확인되지 않았습니다." },
  catalog: { status: "not-verified", detail: "아직 확인되지 않았습니다." },
});

type ConnectionDraft = {
  id?: string;
  revision?: number;
  ownerType?: "provider" | "runtime";
  kind?: ConnectionKind;
  displayName: string;
  baseUrl: string;
  credential: string;
  selectedModelIds: string[];
  discoveredModels: DiscoveredModel[];
  excludedModels: ExcludedModel[];
  manualModels: string;
  discoveryStatus: "idle" | "ready" | "unavailable";
  discoveryDetail: string;
  modelDiscovery: "provider" | "verified-catalog" | "unavailable";
  setup: SetupSummary;
  version?: string;
  needsReconnect: boolean;
  enabled: boolean;
  maxSensitivity: Sensitivity;
  setupToken?: string;
};
type AgentDraft = {
  id?: string;
  familyId?: string;
  revision?: number;
  displayName: string;
  role: string;
  selectionMode: "auto" | "manual";
  ownerKey: string;
  modelId: string;
  reasoning: string;
  fallback: "none" | "same-provider" | "policy-routed";
  permission: string;
  workspace: "none" | "read" | "git-worktree";
  webSearch: boolean;
  concurrency: number;
  timeoutMinutes: number;
  retries: number;
  enabled: boolean;
};
type ForgeDraft = {
  id?: string;
  revision?: number;
  kind?: "github" | "gitlab";
  displayName: string;
  baseUrl: string;
  credential: string;
  status: "idle" | "ready" | "unavailable" | "unauthorized";
  detail: string;
  setupToken?: string;
  needsReconnect: boolean;
  enabled: boolean;
};

const emptyConnection = (): ConnectionDraft => ({
  displayName: "",
  baseUrl: "",
  credential: "",
  selectedModelIds: [],
  discoveredModels: [],
  excludedModels: [],
  manualModels: "",
  discoveryStatus: "idle",
  discoveryDetail: "",
  modelDiscovery: "unavailable",
  setup: emptySetup(),
  needsReconnect: true,
  enabled: true,
  maxSensitivity: "internal",
});
const emptyAgent = (): AgentDraft => ({
  displayName: "",
  role: "main",
  selectionMode: "auto",
  ownerKey: "",
  modelId: "",
  reasoning: "auto",
  fallback: "policy-routed",
  permission: "policy:default:ask",
  workspace: "read",
  webSearch: false,
  concurrency: 1,
  timeoutMinutes: 10,
  retries: 1,
  enabled: true,
});
const emptyForge = (): ForgeDraft => ({
  displayName: "",
  baseUrl: "",
  credential: "",
  status: "idle",
  detail: "",
  needsReconnect: true,
  enabled: true,
});

class RegistryRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "RegistryRequestError";
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new RegistryRequestError(
      body.error ?? body.detail ?? `HTTP ${response.status}`,
      response.status,
    );
  }
  return body as T;
}

export function RegistrySettings({
  registry,
  onRegistry,
  onMessage,
  onDiagnose,
  onDirtyChange,
  credentialStore,
  workspaces,
  activeProjectId,
  onOpenProjectSettings,
}: {
  registry: PublicRegistrySnapshot;
  onRegistry: (registry: PublicRegistrySnapshot) => void;
  onMessage: (message: string) => void;
  onDiagnose: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  credentialStore?: { available: boolean; kind: "windows-dpapi" | "memory" };
  workspaces: Ac05WorkspaceSummary[];
  activeProjectId?: string;
  onOpenProjectSettings?: (projectId?: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("providers");
  const [query, setQuery] = useState("");
  const [connectionDraft, setConnectionDraft] = useState<ConnectionDraft>();
  const [agentDraft, setAgentDraft] = useState<AgentDraft>();
  const [forgeDraft, setForgeDraft] = useState<ForgeDraft>();
  const [connectionBaseline, setConnectionBaseline] = useState<string>();
  const [agentBaseline, setAgentBaseline] = useState<string>();
  const [forgeBaseline, setForgeBaseline] = useState<string>();
  const [busy, setBusy] = useState(false);

  const connectionDirty = Boolean(connectionDraft && JSON.stringify(connectionDraft) !== connectionBaseline);
  const agentDirty = Boolean(agentDraft && JSON.stringify(agentDraft) !== agentBaseline);
  const forgeDirty = Boolean(forgeDraft && JSON.stringify(forgeDraft) !== forgeBaseline);
  useEffect(() => {
    onDirtyChange?.(connectionDirty || agentDirty || forgeDirty);
  }, [agentDirty, connectionDirty, forgeDirty, onDirtyChange]);

  const owners = useMemo<Owner[]>(() => [
    ...registry.providerConnections.filter(activeRecord).map((item) => ({
      key: `provider:${item.id}`,
      type: "provider" as const,
      id: item.id,
      label: item.displayName,
      kind: item.kind,
      enabled: item.enabled,
      managedBy: item.managedBy,
      health: item.health,
      dispatchSupport: "ready" as const,
    })),
    ...registry.runtimeProfiles.filter(activeRecord).flatMap((item) => {
      const manifest = providerAdapterManifest(item.kind);
      if (!manifest) return [];
      return [{
        key: `runtime:${item.id}`,
        type: "runtime" as const,
        id: item.id,
        revision: item.revision,
        label: item.displayName,
        kind: manifest.kind,
        enabled: item.enabled,
        managedBy: item.managedBy,
        health: item.availability,
        dispatchSupport: manifest.dispatchSupport,
      }];
    }),
  ], [registry]);
  const userOwners = owners.filter((item) => item.managedBy === "user");
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleOwners = userOwners.filter((item) => !normalizedQuery || `${item.label} ${kindLabel(item.kind)}`.toLocaleLowerCase().includes(normalizedQuery));
  const currentAgents = registry.agentDefinitions.filter((item) => item.isCurrent && item.managedBy === "user" && !item.userDisabled);
  const visibleAgents = currentAgents.filter((item) => !normalizedQuery || `${item.displayName} ${roleLabels[item.roles[0]] ?? item.roles[0]}`.toLocaleLowerCase().includes(normalizedQuery));
  const currentForgeConnections = (registry.forgeConnections ?? []).filter(activeRecord);
  const visibleForgeConnections = currentForgeConnections.filter(
    (item) =>
      !normalizedQuery ||
      `${item.displayName} ${item.kind} ${item.baseUrl}`
        .toLocaleLowerCase()
        .includes(normalizedQuery),
  );
  const ac05Readiness = useMemo(
    () => evaluateAc05Readiness(registry, workspaces, activeProjectId),
    [activeProjectId, registry, workspaces],
  );

  function beginConnection(draft: ConnectionDraft, baseline: ConnectionDraft = draft) {
    setConnectionDraft(draft);
    setConnectionBaseline(JSON.stringify(baseline));
  }
  function beginAgent(draft: AgentDraft, baseline: AgentDraft = draft) {
    setAgentDraft(draft);
    setAgentBaseline(JSON.stringify(baseline));
  }
  function beginForge(draft: ForgeDraft, baseline: ForgeDraft = draft) {
    setForgeDraft(draft);
    setForgeBaseline(JSON.stringify(baseline));
  }
  function confirmDiscard() {
    return (!connectionDirty && !agentDirty && !forgeDirty) || window.confirm("저장하지 않은 변경사항을 버릴까요?");
  }
  function resetConnection() {
    setConnectionDraft(undefined);
    setConnectionBaseline(undefined);
  }
  function resetAgent() {
    setAgentDraft(undefined);
    setAgentBaseline(undefined);
  }
  function resetForge() {
    setForgeDraft(undefined);
    setForgeBaseline(undefined);
  }

  async function mutate(
    collection: Collection,
    method: "POST" | "PATCH" | "DELETE",
    id?: string,
    body?: unknown,
  ) {
    const result = await request<{ registry: PublicRegistrySnapshot }>(
      `/api/registry/${collection}${id ? `/${encodeURIComponent(id)}` : ""}`,
      { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
    );
    onRegistry(result.registry);
    return result.registry;
  }
  async function refresh() {
    const result = await request<{ registry: PublicRegistrySnapshot }>("/api/registry");
    onRegistry(result.registry);
    return result.registry;
  }

  function editOwner(owner: Owner) {
    if (busy) return;
    if (!confirmDiscard()) return;
    if (owner.type === "provider") {
      const item = registry.providerConnections.find((value) => value.id === owner.id)!;
      const models = modelsFor(registry, owner).filter(activeRecord);
      const baseUrl = item.editableBaseUrl ?? item.origin ?? "";
      beginConnection({
        id: item.id,
        revision: item.revision,
        ownerType: "provider",
        kind: item.kind,
        displayName: item.displayName,
        baseUrl,
        credential: "",
        selectedModelIds: models.filter((model) => model.enabled).map((model) => model.modelId),
        discoveredModels: models.map(toDiscoveredModel),
        excludedModels: [],
        manualModels: "",
        discoveryStatus: "idle",
        discoveryDetail: item.health === "ready"
          ? "마지막 점검은 성공했지만 편집을 저장하려면 현재 endpoint와 catalog를 다시 확인해야 합니다."
          : "endpoint, 인증정보와 모델 상태를 다시 확인하세요.",
        modelDiscovery: "provider",
        setup: emptySetup(),
        needsReconnect: true,
        enabled: item.enabled,
        maxSensitivity: storedMaxSensitivity(item),
      });
    } else {
      const item = registry.runtimeProfiles.find((value) => value.id === owner.id)!;
      const models = modelsFor(registry, owner).filter(activeRecord);
      const catalogModels = models.filter((model) => model.availability !== "configured");
      const manualModels = models.filter((model) => model.availability === "configured");
      beginConnection({
        id: item.id,
        ownerType: "runtime",
        kind: item.kind as ConnectionKind,
        displayName: item.displayName,
        baseUrl: "",
        credential: "",
        selectedModelIds: catalogModels.filter((model) => model.enabled).map((model) => model.modelId),
        discoveredModels: models.map(toDiscoveredModel),
        excludedModels: [],
        manualModels: manualModels.filter((model) => model.enabled).map((model) => model.modelId).join("\n"),
        discoveryStatus: "idle",
        discoveryDetail: item.availability === "ready"
          ? "마지막 점검은 성공했지만 설치·로그인·catalog 단계를 현재 상태로 다시 확인해야 합니다."
          : "설치·로그인·모델 상태를 다시 확인하세요.",
        modelDiscovery: catalogModels.length ? "verified-catalog" : "unavailable",
        setup: emptySetup(),
        version: item.version,
        needsReconnect: true,
        enabled: item.enabled,
        maxSensitivity: storedMaxSensitivity(item),
      });
    }
    resetAgent();
    resetForge();
  }

  async function discoverConnection() {
    if (!connectionDraft?.kind || !connectionDraft.displayName.trim()) return;
    setBusy(true);
    try {
      const manifest = providerAdapterManifest(connectionDraft.kind)!;
      const working = connectionDraft;
      if (working.setupToken) {
        await request(`/api/registry/connections/providers/setup/${encodeURIComponent(working.setupToken)}`, { method: "DELETE" }).catch(() => undefined);
      }
      const result = await request<DiscoveryResult>(manifest.surface === "api"
        ? "/api/registry/connections/providers/prepare"
        : "/api/registry/connections/discover", {
        method: "POST",
        body: JSON.stringify(manifest.surface === "api"
          ? {
              ...(working.id ? { providerId: working.id } : {}),
              displayName: working.displayName.trim(),
              kind: working.kind,
              baseUrl: working.baseUrl.trim(),
              ...(working.credential ? { credential: working.credential } : {}),
            }
          : { surface: "cli", kind: working.kind }),
      });
      const previous = new Set(working.selectedModelIds);
      const retained = result.models
        .filter((model) => [...previous].some((previousId) =>
          connectionModelIdsEqual(working.kind, previousId, model.modelId)))
        .map((model) => model.modelId);
      const defaultSelection = retained.length
        ? retained
        : result.models[0]
          ? [result.models[0].modelId]
          : [];
      const next: ConnectionDraft = {
        ...working,
        credential: "",
        discoveredModels: result.models,
        excludedModels: result.excludedModels ?? [],
        selectedModelIds: defaultSelection,
        discoveryStatus: result.status,
        discoveryDetail: result.detail,
        modelDiscovery: result.modelDiscovery,
        setup: result.setup ?? fallbackSetup(manifest, result.status, result.models.length),
        version: result.version,
        setupToken: result.setupToken,
        needsReconnect: result.status !== "ready",
      };
      setConnectionDraft(next);
      onMessage(result.detail);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "공급자 연결 상태를 확인하지 못했습니다.";
      setConnectionDraft((current) => current ? {
        ...current,
        credential: "",
        discoveryStatus: "unavailable",
        discoveryDetail: detail,
        setupToken: undefined,
        needsReconnect: true,
      } : current);
      onMessage(detail);
    } finally {
      setBusy(false);
    }
  }

  async function saveConnection() {
    if (!connectionDraft?.kind || !connectionDraft.displayName.trim()) return;
    const manualIds = parseList(connectionDraft.manualModels);
    if (connectionDraft.needsReconnect || connectionDraft.discoveryStatus !== "ready") {
      onMessage("먼저 서버 준비 상태와 모델 목록을 확인하세요.");
      return;
    }
    if (!connectionDraft.selectedModelIds.length && !manualIds.length) {
      onMessage("이 연결에서 사용할 모델을 하나 이상 선택하세요.");
      return;
    }
    setBusy(true);
    try {
      const manifest = providerAdapterManifest(connectionDraft.kind)!;
      let warning: string | undefined;
      if (manifest.surface === "api") {
        if (!connectionDraft.setupToken) throw new Error("연결 확인 세션이 없습니다. 모델 목록을 다시 확인하세요.");
        const result = await request<{ registry: PublicRegistrySnapshot; warning?: string }>(
          "/api/registry/connections/providers/commit",
          {
            method: "POST",
            body: JSON.stringify({
              setupToken: connectionDraft.setupToken,
              selectedModelIds: connectionDraft.selectedModelIds,
              enabled: connectionDraft.enabled,
              maxSensitivity: connectionDraft.maxSensitivity,
            }),
          },
        );
        onRegistry(result.registry);
        warning = result.warning;
      } else {
        const result = await request<{ registry: PublicRegistrySnapshot; warning?: string }>(
          "/api/registry/connections/runtimes/commit",
          {
            method: "POST",
            body: JSON.stringify({
              ...(connectionDraft.id ? { runtimeId: connectionDraft.id } : {}),
              ...(connectionDraft.revision ? { runtimeRevision: connectionDraft.revision } : {}),
              kind: connectionDraft.kind,
              displayName: connectionDraft.displayName.trim(),
              selectedModelIds: connectionDraft.selectedModelIds,
              manualModelIds: manualIds,
              enabled: connectionDraft.enabled,
              maxSensitivity: connectionDraft.maxSensitivity,
            }),
          },
        );
        onRegistry(result.registry);
        warning = result.warning;
      }
      resetConnection();
      await onDiagnose();
      onMessage(warning ?? "공급자와 서버에서 다시 검증된 모델을 저장했습니다.");
    } catch (error) {
      onMessage(error instanceof Error ? error.message : "모델 공급자를 저장하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  async function closeConnection() {
    if (busy) return false;
    if (!confirmDiscard()) return false;
    const draft = connectionDraft;
    if (!draft) return true;
    if (draft.setupToken) {
      setBusy(true);
      try {
        await request(`/api/registry/connections/providers/setup/${encodeURIComponent(draft.setupToken)}`, { method: "DELETE" });
      } catch (error) {
        onMessage(error instanceof Error ? error.message : "임시 연결 확인 정보를 정리하지 못했습니다.");
        setBusy(false);
        return false;
      }
      setBusy(false);
    }
    resetConnection();
    return true;
  }

  async function deleteConnection() {
    if (!connectionDraft?.id || !connectionDraft.ownerType || !window.confirm("이 연결을 비활성화하고 목록에서 제거할까요? 대화 이력은 유지됩니다.")) return;
    setBusy(true);
    try {
      await mutate(connectionDraft.ownerType === "provider" ? "providers" : "runtimes", "DELETE", connectionDraft.id);
      resetConnection();
      onMessage("연결을 제거했습니다.");
    } catch (error) {
      onMessage(error instanceof Error ? error.message : "연결을 제거하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  async function removeCredential() {
    if (connectionDraft?.ownerType !== "provider" || !connectionDraft.id || !window.confirm("저장된 인증정보를 제거할까요? 이 공급자는 즉시 비활성화되며 다시 연결해야 합니다.")) return;
    setBusy(true);
    try {
      await request(`/api/registry/providers/${encodeURIComponent(connectionDraft.id)}/credential`, { method: "DELETE" });
      await refresh();
      setConnectionDraft({
        ...connectionDraft,
        credential: "",
        enabled: false,
        discoveryStatus: "idle",
        discoveryDetail: "저장된 인증정보를 제거했습니다. 새 인증정보로 다시 연결하세요.",
        setup: emptySetup(),
        needsReconnect: true,
      });
      onMessage("저장된 인증정보를 제거하고 공급자를 비활성화했습니다.");
    } catch (error) {
      onMessage(error instanceof Error ? error.message : "저장된 인증정보를 제거하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  function editForge(item: PublicForgeConnection) {
    if (busy || !confirmDiscard()) return;
    beginForge({
      id: item.id,
      revision: item.revision,
      kind: item.kind,
      displayName: item.displayName,
      baseUrl: item.baseUrl,
      credential: "",
      status: "idle",
      detail:
        item.health === "ready"
          ? "마지막 인증은 성공했습니다. 설정을 변경하거나 저장하려면 다시 확인하세요."
          : "Forge origin과 Access Token 권한을 다시 확인하세요.",
      needsReconnect: true,
      enabled: item.enabled,
    });
    resetConnection();
    resetAgent();
  }

  async function probeForge() {
    if (
      !forgeDraft?.kind ||
      !forgeDraft.displayName.trim() ||
      !forgeDraft.baseUrl.trim()
    ) {
      return;
    }
    setBusy(true);
    try {
      if (forgeDraft.setupToken) {
        await request(
          `/api/registry/forge/setup/${encodeURIComponent(forgeDraft.setupToken)}`,
          { method: "DELETE" },
        ).catch(() => undefined);
      }
      const result = await request<{
        status: "ready";
        detail: string;
        setupToken: string;
        authenticatedAccountId?: string;
      }>("/api/registry/forge/prepare", {
        method: "POST",
        body: JSON.stringify({
          ...(forgeDraft.id
            ? { connectionId: forgeDraft.id }
            : {}),
          displayName: forgeDraft.displayName.trim(),
          kind: forgeDraft.kind,
          baseUrl: forgeDraft.baseUrl.trim(),
          ...(forgeDraft.credential
            ? { credential: forgeDraft.credential }
            : {}),
        }),
      });
      setForgeDraft({
        ...forgeDraft,
        credential: "",
        status: result.status,
        detail: result.authenticatedAccountId
          ? `${result.detail} 계정 ID ${result.authenticatedAccountId}`
          : result.detail,
        setupToken: result.setupToken,
        needsReconnect: false,
      });
      onMessage(result.detail);
    } catch (error) {
      const detail =
        error instanceof Error
          ? error.message
          : "Forge 연결을 확인하지 못했습니다.";
      const status =
        error instanceof RegistryRequestError &&
        error.status === 401
          ? "unauthorized"
          : "unavailable";
      setForgeDraft((current) =>
        current
          ? {
              ...current,
              credential: "",
              status,
              detail,
              setupToken: undefined,
              needsReconnect: true,
            }
          : current,
      );
      onMessage(detail);
    } finally {
      setBusy(false);
    }
  }

  async function saveForge() {
    if (
      !forgeDraft?.kind ||
      forgeDraft.status !== "ready" ||
      forgeDraft.needsReconnect ||
      !forgeDraft.setupToken
    ) {
      onMessage("먼저 Forge 연결과 인증정보를 확인하세요.");
      return;
    }
    setBusy(true);
    try {
      const result = await request<{
        registry: PublicRegistrySnapshot;
        probe: { detail: string };
      }>("/api/registry/forge/commit", {
        method: "POST",
        body: JSON.stringify({
          setupToken: forgeDraft.setupToken,
          enabled: forgeDraft.enabled,
        }),
      });
      onRegistry(result.registry);
      resetForge();
      onMessage("Forge 연결을 저장했습니다.");
    } catch (error) {
      onMessage(
        error instanceof Error
          ? error.message
          : "Forge 연결을 저장하지 못했습니다.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function closeForge() {
    if (busy) return false;
    if (!confirmDiscard()) return false;
    const draft = forgeDraft;
    if (draft?.setupToken) {
      setBusy(true);
      try {
        await request(
          `/api/registry/forge/setup/${encodeURIComponent(draft.setupToken)}`,
          { method: "DELETE" },
        );
      } catch (error) {
        onMessage(
          error instanceof Error
            ? error.message
            : "임시 Forge 인증정보를 정리하지 못했습니다.",
        );
        setBusy(false);
        return false;
      }
      setBusy(false);
    }
    resetForge();
    return true;
  }

  async function deleteForge() {
    if (
      !forgeDraft?.id ||
      !window.confirm(
        "이 Forge 연결과 저장된 인증정보를 제거할까요? 기존 Run 감사 이력은 유지됩니다.",
      )
    ) {
      return;
    }
    setBusy(true);
    try {
      const result = await request<{
        registry: PublicRegistrySnapshot;
      }>(
        `/api/registry/forge/${encodeURIComponent(forgeDraft.id)}`,
        { method: "DELETE" },
      );
      onRegistry(result.registry);
      resetForge();
      onMessage("Forge 연결을 제거했습니다.");
    } catch (error) {
      onMessage(
        error instanceof Error
          ? error.message
          : "Forge 연결을 제거하지 못했습니다.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function removeForgeCredential() {
    if (
      !forgeDraft?.id ||
      !window.confirm(
        "저장된 Forge Access Token을 제거할까요? 연결은 즉시 비활성화됩니다.",
      )
    ) {
      return;
    }
    setBusy(true);
    try {
      const result = await request<{
        registry: PublicRegistrySnapshot;
      }>(
        `/api/registry/forge/${encodeURIComponent(forgeDraft.id)}/credential`,
        { method: "DELETE" },
      );
      onRegistry(result.registry);
      setForgeDraft({
        ...forgeDraft,
        credential: "",
        enabled: false,
        status: "idle",
        detail:
          "저장된 인증정보를 제거했습니다. 새 Token으로 다시 연결하세요.",
        setupToken: undefined,
        needsReconnect: true,
      });
      onMessage(
        "Forge 인증정보를 제거하고 연결을 비활성화했습니다.",
      );
    } catch (error) {
      onMessage(
        error instanceof Error
          ? error.message
          : "Forge 인증정보를 제거하지 못했습니다.",
      );
    } finally {
      setBusy(false);
    }
  }

  function agentDraftFrom(item: AgentDefinition, copy = false): AgentDraft {
    if (copy) {
      return {
        ...emptyAgent(),
        displayName: `${item.displayName} 역할 Agent`,
        role: item.roles[0] ?? "custom",
      };
    }
    const modelId = item.modelSelector.allowedModelIds[0] ?? "";
    const model = registry.modelProfiles.find((value) => value.id === modelId);
    const ownerKey = model?.providerConnectionId
      ? `provider:${model.providerConnectionId}`
      : model?.runtimeProfileId
        ? `runtime:${model.runtimeProfileId}`
        : "";
    return {
      id: item.id,
      familyId: item.familyId,
      revision: item.revision,
      displayName: item.displayName,
      role: item.roles[0] ?? "custom",
      selectionMode: item.modelSelector.mode ?? (modelId ? "manual" : "auto"),
      ownerKey,
      modelId,
      reasoning: item.modelSelector.mode === "manual" ? item.defaultReasoning : "auto",
      fallback: item.modelSelector.fallbackPolicy,
      permission: item.permissionPolicyId,
      workspace:
        item.workspaceAccess === "none" ||
        item.workspaceAccess === "git-worktree"
          ? item.workspaceAccess
          : "read",
      webSearch: item.toolAllowlist.includes("web-search"),
      concurrency: item.concurrency,
      timeoutMinutes: Math.max(1, Math.round(item.timeoutMs / 60_000)),
      retries: item.retryLimit,
      enabled: item.enabled,
    };
  }
  function editAgent(item: AgentDefinition, copy = false) {
    if (busy) return;
    if (!confirmDiscard()) return;
    if (!copy && !agentPolicyEditable(item)) {
      onMessage("이 Agent에는 현재 편집기가 안전하게 보존할 수 없는 고급 정책이 있습니다. Agent Studio가 준비될 때까지 수정은 차단됩니다.");
      return;
    }
    const draft = agentDraftFrom(item, copy);
    beginAgent(draft);
    resetConnection();
    resetForge();
    if (copy) onMessage("기본 템플릿에서 역할과 이름만 복제했습니다. 모델·권한·실행 한도를 새 Agent에 맞게 검토하세요.");
  }

  function restoreAgentVersion(item: AgentDefinition) {
    if (!agentDraft?.id || !agentDraft.familyId) return;
    if (!agentPolicyEditable(item)) {
      onMessage(
        "이 revision에는 현재 편집기가 보존할 수 없는 고급 정책이 있어 복원이 차단되었습니다.",
      );
      return;
    }
    const restored = agentDraftFrom(item);
    setAgentDraft({
      ...restored,
      id: agentDraft.id,
      familyId: agentDraft.familyId,
      revision: agentDraft.revision,
      // Historical revisions are deliberately marked inactive when a new
      // current revision is created. Restoring configuration must preserve
      // the current Agent's explicit enabled/disabled state instead of
      // copying that archival marker.
      enabled: agentDraft.enabled,
    });
    onMessage(
      `rev ${item.revision} 구성을 새 revision 후보로 불러왔습니다. 변경 내용을 확인하고 저장하세요.`,
    );
  }

  async function saveAgent() {
    if (!agentDraft?.displayName.trim()) return;
    const owner = owners.find((item) => item.key === agentDraft.ownerKey);
    const requiredCapabilities = agentRoleRequiredCapabilities(
      agentDraft.role,
      agentDraft.webSearch,
    );
    const selectedModel = registry.modelProfiles.find(
      (item) => item.id === agentDraft.modelId,
    );
    if (agentDraft.selectionMode === "manual" && (!owner || !agentDraft.modelId)) {
      onMessage("수동 선택은 실행 가능한 공급자와 모델이 필요합니다.");
      return;
    }
    if (agentDraft.selectionMode === "manual" && owner && !ownerSelectable(owner)) {
      onMessage("선택한 공급자는 아직 실제 Agent 실행에 사용할 수 없습니다.");
      return;
    }
    if (
      agentDraft.selectionMode === "manual" &&
      selectedModel &&
      !requiredCapabilities.every((capability) =>
        selectedModel.capabilities.includes(capability))
    ) {
      onMessage("선택한 모델은 이 Agent 역할의 필수 capability를 지원하지 않습니다.");
      return;
    }
    const body = {
      displayName: agentDraft.displayName.trim(),
      roles: [agentDraft.role],
      enabled: agentDraft.enabled,
      selectionMode: agentDraft.selectionMode,
      allowedRuntimeIds: agentDraft.selectionMode === "manual" && owner?.type === "runtime" ? [owner.id] : [],
      allowedModelIds: agentDraft.selectionMode === "manual" ? [agentDraft.modelId] : [],
      requiredCapabilities,
      toolAllowlist: agentDraft.webSearch ? ["web-search"] : [],
      fallbackPolicy: agentDraft.selectionMode === "manual" ? agentDraft.fallback : "policy-routed",
      defaultReasoning: agentDraft.reasoning,
      permissionPolicyId: agentDraft.permission,
      workspaceAccess: agentDraft.workspace,
      concurrency: agentDraft.concurrency,
      timeoutMs: agentDraft.timeoutMinutes * 60_000,
      retryLimit: agentDraft.retries,
    };
    setBusy(true);
    try {
      await mutate("agents", agentDraft.id ? "PATCH" : "POST", agentDraft.id, body);
      resetAgent();
      onMessage("Agent 구성을 새 revision으로 저장했습니다.");
    } catch (error) {
      onMessage(error instanceof Error ? error.message : "Agent 구성을 저장하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteAgent() {
    if (!agentDraft?.id || !window.confirm("이 Agent를 비활성화하고 목록에서 제거할까요? 이전 실행 이력은 유지됩니다.")) return;
    setBusy(true);
    try {
      await mutate("agents", "DELETE", agentDraft.id);
      resetAgent();
      onMessage("Agent를 제거했습니다.");
    } catch (error) {
      onMessage(error instanceof Error ? error.message : "Agent를 제거하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  async function changeTab(next: Tab) {
    if (busy) return false;
    if (next === tab) return true;
    if (connectionDraft && !(await closeConnection())) return false;
    if (forgeDraft && !(await closeForge())) return false;
    if (agentDraft && !confirmDiscard()) return false;
    resetAgent();
    resetForge();
    setQuery("");
    setTab(next);
    return true;
  }

  async function openAc05ReadinessTarget(
    code: "coder" | "workspace" | "forge",
  ) {
    if (busy) return;
    if (code === "workspace") {
      if (!onOpenProjectSettings) {
        onMessage(
          "메인 화면에서 Project를 선택한 뒤 프로젝트 설정에서 관리 workspace와 읽기 전용 소스를 연결하세요.",
        );
        return;
      }
      onOpenProjectSettings(
        activeProjectId ?? ac05Readiness.workspaceProjectId,
      );
      return;
    }
    if (code === "coder") {
      if (!(await changeTab("agents"))) return;
      const coder = currentAgents.find((item) =>
        item.roles.includes("coder"),
      );
      if (coder) {
        editAgent(coder);
      } else {
        beginAgent({
          ...emptyAgent(),
          displayName: "Coder Agent",
          role: "coder",
          workspace: "git-worktree",
        });
      }
      return;
    }
    if (!(await changeTab("forge"))) return;
    const forgeTargetId = ac05Readiness.checks.find(
      (item) => item.code === "forge",
    )?.targetId;
    const forge = currentForgeConnections.find(
      (item) => item.id === forgeTargetId,
    ) ?? currentForgeConnections.find(
      (item) => item.kind === "github",
    );
    if (forge) {
      editForge(forge);
    } else {
      beginForge({
        ...emptyForge(),
        kind: "github",
        displayName: "GitHub",
        baseUrl: "https://github.com",
      });
    }
  }

  async function handleTabKey(event: React.KeyboardEvent<HTMLButtonElement>) {
    const order: Tab[] = ["providers", "agents", "forge"];
    let next: Tab | undefined;
    if (event.key === "Home") next = order[0];
    else if (event.key === "End") next = order[order.length - 1];
    else if (event.key === "ArrowRight") next = order[(order.indexOf(tab) + 1) % order.length];
    else if (event.key === "ArrowLeft") next = order[(order.indexOf(tab) - 1 + order.length) % order.length];
    if (!next) return;
    event.preventDefault();
    if (await changeTab(next)) document.getElementById(`registry-tab-${next}`)?.focus();
  }

  async function copyCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      onMessage("서버 터미널에서 검토해 실행할 명령을 복사했습니다.");
    } catch {
      onMessage("클립보드에 복사하지 못했습니다. 명령을 직접 선택해 복사하세요.");
    }
  }

  const selectedOwner = owners.find((item) => item.key === agentDraft?.ownerKey);
  const agentModels = selectedOwner
    ? modelsFor(registry, selectedOwner).filter((item) => activeRecord(item) && item.enabled && item.availability !== "unavailable")
    : [];

  return (
    <section className="registry-settings" aria-label="모델 공급자와 Agent 관리" aria-busy={busy}>
      <section className="ac05-readiness" aria-labelledby="ac05-readiness-title">
        <div className="ac05-readiness-heading">
          <div>
            <span className="eyebrow">CODE WORK</span>
            <h3 id="ac05-readiness-title">Git 기반 코드 변경 Work 준비</h3>
          </div>
          <span
            className={`ac05-readiness-count ${ac05Readiness.ready ? "ready" : ""}`}
            aria-label={`${ac05Readiness.totalCount}개 중 ${ac05Readiness.readyCount}개 준비`}
          >
            {ac05Readiness.readyCount}/{ac05Readiness.totalCount}
          </span>
        </div>
        <div className="ac05-readiness-checks">
          {ac05Readiness.checks.map((check) => (
            <button
              type="button"
              className={`ac05-readiness-check ${check.ready ? "ready" : ""}`}
              key={check.code}
              disabled={busy || connectionDirty || agentDirty || forgeDirty}
              onClick={() => void openAc05ReadinessTarget(check.code)}
              aria-label={`${check.title}: ${check.ready ? "준비됨" : "설정 필요"}`}
            >
              {check.ready ? (
                <CheckCircle2 size={18} aria-hidden="true" />
              ) : (
                <AlertCircle size={18} aria-hidden="true" />
              )}
              <span>
                <strong>{check.title}</strong>
                <small>{check.detail}</small>
              </span>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          ))}
        </div>
      </section>
      <div className="registry-toolbar">
        <div className="registry-tabs" role="tablist" aria-label="모델 공급자와 Agent 설정">
          <button
            id="registry-tab-providers"
            type="button"
            role="tab"
            aria-controls="registry-panel-providers"
            aria-selected={tab === "providers"}
            disabled={busy}
            tabIndex={tab === "providers" ? 0 : -1}
            onKeyDown={(event) => void handleTabKey(event)}
            className={tab === "providers" ? "selected" : ""}
            onClick={() => void changeTab("providers")}
          >
            <Cloud size={16} />모델 공급자 <span>{userOwners.length}</span>
          </button>
          <button
            id="registry-tab-agents"
            type="button"
            role="tab"
            aria-controls="registry-panel-agents"
            aria-selected={tab === "agents"}
            disabled={busy}
            tabIndex={tab === "agents" ? 0 : -1}
            onKeyDown={(event) => void handleTabKey(event)}
            className={tab === "agents" ? "selected" : ""}
            onClick={() => void changeTab("agents")}
          >
            <Bot size={16} />Agent 구성 <span>{currentAgents.length}</span>
          </button>
          <button
            id="registry-tab-forge"
            type="button"
            role="tab"
            aria-controls="registry-panel-forge"
            aria-selected={tab === "forge"}
            disabled={busy}
            tabIndex={tab === "forge" ? 0 : -1}
            onKeyDown={(event) => void handleTabKey(event)}
            className={tab === "forge" ? "selected" : ""}
            onClick={() => void changeTab("forge")}
          >
            <GitBranch size={16} />Git 저장소 <span>{currentForgeConnections.length}</span>
          </button>
        </div>
        <button className="secondary-action registry-refresh" type="button" onClick={() => void onDiagnose()} disabled={busy} aria-label="전체 상태 새로고침" title="전체 상태 새로고침">
          {busy ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
          <span>전체 상태 새로고침</span>
        </button>
      </div>

      {tab === "providers" && (
        <div id="registry-panel-providers" aria-labelledby="registry-tab-providers" className={`registry-master-detail ${connectionDraft ? "has-selection" : ""}`} role="tabpanel" inert={busy}>
          <RegistryMaster
            title="등록된 공급자"
            addLabel="모델 공급자 추가"
            query={query}
            onQuery={setQuery}
            onAdd={() => {
              if (busy) return;
              if (confirmDiscard()) {
                beginConnection(emptyConnection());
                resetAgent();
                resetForge();
              }
            }}
          >
            {visibleOwners.map((owner) => (
              <ConnectionButton
                owner={owner}
                registry={registry}
                selected={connectionDraft?.id === owner.id}
                onClick={() => editOwner(owner)}
                key={owner.key}
              />
            ))}
            {!visibleOwners.length && (
              <Empty
                text={normalizedQuery ? "검색 결과가 없습니다." : "아직 등록된 공급자가 없습니다."}
                action={normalizedQuery ? "다른 이름이나 타입으로 검색하세요." : "오른쪽 위 추가 버튼으로 첫 연결을 등록하세요."}
              />
            )}
          </RegistryMaster>
          <div className="registry-detail">
            {!connectionDraft ? (
              <WelcomePanel
                icon={<Cloud />}
                title="모델 공급자 연결"
                text="API와 CLI는 인증 방식이 다릅니다. Ari가 타입별로 서버 준비 상태, 로그인, 모델 catalog를 순서대로 확인합니다."
                action="공급자 추가"
                onAction={() => beginConnection(emptyConnection())}
              />
            ) : !connectionDraft.kind ? (
              <KindPicker
                onPick={(kind) => {
                  const manifest = providerAdapterManifest(kind)!;
                  const next = {
                    ...emptyConnection(),
                    kind,
                    displayName: manifest.shortLabel,
                    baseUrl: officialUrls[kind] ?? "",
                  };
                  beginConnection(next);
                }}
                onClose={() => void closeConnection()}
              />
            ) : (
              <ConnectionEditor
                draft={connectionDraft}
                setDraft={setConnectionDraft}
                registry={registry}
                busy={busy}
                onDiscover={() => void discoverConnection()}
                onSave={() => void saveConnection()}
                onDelete={() => void deleteConnection()}
                onClose={() => void closeConnection()}
                onCopy={(command) => void copyCommand(command)}
                credentialStore={credentialStore}
                onRemoveCredential={() => void removeCredential()}
              />
            )}
          </div>
        </div>
      )}

      {tab === "agents" && (
        <div id="registry-panel-agents" aria-labelledby="registry-tab-agents" className={`registry-master-detail ${agentDraft ? "has-selection" : ""}`} role="tabpanel" inert={busy}>
          <RegistryMaster
            title="Agent"
            addLabel="Agent 추가"
            query={query}
            onQuery={setQuery}
            onAdd={() => {
              if (busy) return;
              if (confirmDiscard()) beginAgent(emptyAgent());
            }}
          >
            {visibleAgents.map((item) => (
              <button
                className={`registry-item ${agentDraft?.id === item.id ? "selected" : ""}`}
                type="button"
                key={item.id}
                onClick={() => editAgent(item)}
              >
                <span className="registry-item-icon"><Bot size={17} /></span>
                <span>
                  <strong>{item.displayName}</strong>
                  <small>{roleLabels[item.roles[0]] ?? item.roles[0]} · {item.modelSelector.mode === "manual" ? "모델 고정" : "자동 선택"}</small>
                </span>
                <StatusBadge status={item.enabled ? "ready" : "muted"} label={item.enabled ? "활성" : "꺼짐"} />
                <ChevronRight size={16} />
              </button>
            ))}
            {!visibleAgents.length && (
              <Empty
                text={normalizedQuery ? "검색 결과가 없습니다." : "사용자 Agent가 없습니다."}
                action={normalizedQuery ? "다른 이름이나 역할로 검색하세요." : "역할별 Agent를 추가해 모델 정책을 설정하세요."}
              />
            )}
            <div className="registry-section-title detected"><span>기본 템플릿</span><small>복제 가능</small></div>
            {registry.agentDefinitions.filter((item) => item.isCurrent && item.managedBy !== "user").map((item) => (
              <button className="registry-item" type="button" key={item.id} onClick={() => editAgent(item, true)}>
                <span className="registry-item-icon"><Bot size={17} /></span>
                <span>
                  <strong>{item.displayName}</strong>
                  <small>{roleLabels[item.roles[0]] ?? item.roles[0]} · 역할만 복제</small>
                </span>
                <StatusBadge status="neutral" label="템플릿" />
                <ChevronRight size={16} />
              </button>
            ))}
          </RegistryMaster>
          <div className="registry-detail">
            {!agentDraft ? (
              <WelcomePanel
                icon={<Bot />}
                title="Agent 모델 정책"
                text="역할별로 서버가 모델을 자동 선택하게 하거나, 실행 가능한 공급자와 검증된 모델을 고정할 수 있습니다."
                action="Agent 추가"
                onAction={() => beginAgent(emptyAgent())}
              />
            ) : (
              <AgentEditor
                draft={agentDraft}
                setDraft={setAgentDraft}
                versions={registry.agentDefinitions
                  .filter(
                    (item) =>
                      item.familyId === agentDraft.familyId &&
                      item.id !== agentDraft.id,
                  )
                  .sort((left, right) => right.revision - left.revision)}
                owners={userOwners}
                models={agentModels}
                selectedOwner={selectedOwner}
                busy={busy}
                onSave={() => void saveAgent()}
                onDelete={() => void deleteAgent()}
                onRestore={restoreAgentVersion}
                onClose={() => {
                  if (confirmDiscard()) resetAgent();
                }}
              />
            )}
          </div>
        </div>
      )}

      {tab === "forge" && (
        <div
          id="registry-panel-forge"
          aria-labelledby="registry-tab-forge"
          className={`registry-master-detail ${forgeDraft ? "has-selection" : ""}`}
          role="tabpanel"
          inert={busy}
        >
          <RegistryMaster
            title="Forge 연결"
            addLabel="GitHub 또는 GitLab 추가"
            query={query}
            onQuery={setQuery}
            onAdd={() => {
              if (busy || !confirmDiscard()) return;
              beginForge(emptyForge());
              resetConnection();
              resetAgent();
            }}
          >
            {visibleForgeConnections.map((item) => (
              <button
                className={`registry-item ${forgeDraft?.id === item.id ? "selected" : ""}`}
                type="button"
                key={item.id}
                onClick={() => editForge(item)}
              >
                <span className="registry-item-icon"><GitBranch size={17} /></span>
                <span>
                  <strong>{item.displayName}</strong>
                  <small>{item.kind === "github" ? "GitHub" : "GitLab"} · {item.baseUrl}</small>
                </span>
                <StatusBadge
                  status={item.health === "ready" && item.enabled ? "ready" : item.enabled ? "warning" : "muted"}
                  label={item.health === "ready" && item.enabled ? "연결됨" : item.enabled ? "확인 필요" : "꺼짐"}
                />
                <ChevronRight size={16} />
              </button>
            ))}
            {!visibleForgeConnections.length && (
              <Empty
                text={normalizedQuery ? "검색 결과가 없습니다." : "등록된 Git 저장소 공급자가 없습니다."}
                action={normalizedQuery ? "다른 이름이나 URL로 검색하세요." : "GitHub 또는 GitLab을 연결하면 승인된 branch·PR/MR 작업에 사용할 수 있습니다."}
              />
            )}
          </RegistryMaster>
          <div className="registry-detail">
            {!forgeDraft ? (
              <WelcomePanel
                icon={<GitBranch />}
                title="GitHub·GitLab 연결"
                text="Access Token은 서버의 DPAPI 저장소에 보관하고, Ari는 승인된 exact payload에만 branch와 Draft PR/MR 작업을 허용합니다."
                action="Forge 추가"
                onAction={() => beginForge(emptyForge())}
              />
            ) : !forgeDraft.kind ? (
              <ForgeKindPicker
                onPick={(kind) => {
                  beginForge({
                    ...emptyForge(),
                    kind,
                    displayName: kind === "github" ? "GitHub" : "GitLab",
                    baseUrl: kind === "github" ? "https://github.com" : "",
                  });
                }}
                onClose={() => void closeForge()}
              />
            ) : (
              <ForgeEditor
                draft={forgeDraft}
                setDraft={setForgeDraft}
                current={forgeDraft.id
                  ? currentForgeConnections.find((item) => item.id === forgeDraft.id)
                  : undefined}
                busy={busy}
                credentialStore={credentialStore}
                onProbe={() => void probeForge()}
                onSave={() => void saveForge()}
                onDelete={() => void deleteForge()}
                onRemoveCredential={() => void removeForgeCredential()}
                onClose={() => void closeForge()}
              />
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function ForgeKindPicker({
  onPick,
  onClose,
}: {
  onPick: (kind: "github" | "gitlab") => void;
  onClose: () => void;
}) {
  return (
    <div className="registry-editor provider-picker">
      <EditorHeader
        title="Git 저장소 공급자 추가"
        subtitle="GitHub과 GitLab은 HTTPS API와 Access Token으로 연결합니다."
        onClose={onClose}
      />
      <div className="provider-picker-scroll">
        <section className="provider-kind-group">
          <header>
            <h3>Forge 선택</h3>
            <p>연결은 Ari 서버에서 실행되며 Token은 브라우저에 저장되지 않습니다.</p>
          </header>
          <div className="provider-kind-grid">
            <button type="button" onClick={() => onPick("github")}>
              <span><GitBranch /></span>
              <strong>GitHub</strong>
              <small>GitHub.com 또는 GitHub Enterprise Server</small>
              <em>Fine-grained PAT</em>
              <ChevronRight size={16} />
            </button>
            <button type="button" onClick={() => onPick("gitlab")}>
              <span><GitBranch /></span>
              <strong>GitLab</strong>
              <small>GitLab.com 또는 HTTPS self-managed GitLab</small>
              <em>Project/User Access Token</em>
              <ChevronRight size={16} />
            </button>
          </div>
        </section>
        <div className="provider-extension-note">
          <ShieldCheck size={18} />
          <div>
            <strong>승인 경계</strong>
            <p>연결 등록은 원격 변경을 만들지 않습니다. branch push와 Draft PR/MR은 별도의 exact payload 승인을 받아야 합니다.</p>
          </div>
          <StatusBadge status="ready" label="R2 승인" />
        </div>
      </div>
    </div>
  );
}

function ForgeEditor({
  draft,
  setDraft,
  current,
  busy,
  credentialStore,
  onProbe,
  onSave,
  onDelete,
  onRemoveCredential,
  onClose,
}: {
  draft: ForgeDraft;
  setDraft: (value: ForgeDraft) => void;
  current?: PublicForgeConnection;
  busy: boolean;
  credentialStore?: {
    available: boolean;
    kind: "windows-dpapi" | "memory";
  };
  onProbe: () => void;
  onSave: () => void;
  onDelete: () => void;
  onRemoveCredential: () => void;
  onClose: () => void;
}) {
  const reconnect = (patch: Partial<ForgeDraft>) =>
    setDraft({
      ...draft,
      ...patch,
      status: "idle",
      detail:
        "연결 정보가 변경되었습니다. 서버에서 다시 확인하세요.",
      setupToken: undefined,
      needsReconnect: true,
    });
  const canUseStoredCredential = Boolean(
    current?.secretConfigured,
  );
  const canProbe =
    Boolean(draft.displayName.trim() && draft.baseUrl.trim()) &&
    (canUseStoredCredential ||
      Boolean(
        credentialStore?.available && draft.credential,
      ));
  const canSave =
    draft.status === "ready" &&
    !draft.needsReconnect &&
    Boolean(draft.setupToken);
  const docsUrl =
    draft.kind === "github"
      ? "https://docs.github.com/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens"
      : "https://docs.gitlab.com/user/profile/personal_access_tokens/";
  return (
    <div className="registry-editor">
      <EditorHeader
        title={draft.id ? draft.displayName : draft.kind === "github" ? "GitHub 연결" : "GitLab 연결"}
        subtitle={`${draft.kind === "github" ? "GitHub" : "GitLab"} · 서버 소유 Forge Adapter`}
        status={
          <StatusBadge
            status={forgeStatusTone(draft.status)}
            label={forgeStatusLabel(draft.status)}
          />
        }
        onClose={onClose}
      />
      <div className="editor-form">
        <section className="editor-section">
          <SectionHeading
            number="01"
            title="연결 정보"
            description="Ari 프로젝트에서 저장소를 선택할 때 표시되는 이름과 고정 HTTPS origin입니다."
          />
          <div className="agent-model-grid">
            <label className="form-field">
              <span>표시 이름</span>
              <input
                value={draft.displayName}
                maxLength={160}
                onChange={(event) =>
                  reconnect({
                    displayName: event.target.value,
                  })
                }
              />
            </label>
            <label className="form-field">
              <span>공급자 타입</span>
              <input
                value={draft.kind === "github" ? "GitHub" : "GitLab"}
                readOnly
              />
              <small>기존 연결의 공급자 타입은 변경할 수 없습니다.</small>
            </label>
          </div>
          <label className="form-field">
            <span>Forge Base URL</span>
            <input
              type="url"
              value={draft.baseUrl}
              placeholder={draft.kind === "github" ? "https://github.com" : "https://gitlab.example.com"}
              onChange={(event) =>
                reconnect({ baseUrl: event.target.value })
              }
            />
            <small>인증정보·경로·쿼리 없는 HTTPS origin만 허용합니다. HTTP self-managed 서버는 등록할 수 없습니다.</small>
          </label>
        </section>

        <section className="editor-section">
          <SectionHeading
            number="02"
            title="서버 인증"
            description="Token은 연결 확인 시 DPAPI CurrentUser 저장소로 이동하고 입력란에서 제거됩니다."
          />
          <div className="provider-auth-block">
            <div className="provider-auth-intro">
              <KeyRound size={20} />
              <div>
                <strong>{draft.kind === "github" ? "Fine-grained Personal Access Token" : "Project 또는 Personal Access Token"}</strong>
                <p>{draft.kind === "github" ? "대상 repository의 Contents·Pull requests 권한을 최소 범위로 부여하세요." : "Draft MR API와 repository push에 필요한 프로젝트 범위 권한만 부여하세요."}</p>
              </div>
              <a href={docsUrl} target="_blank" rel="noreferrer">공식 문서 <ExternalLink size={13} /></a>
            </div>
            <label className="form-field secret-field">
              <span>Access Token {current?.secretConfigured && <span className="configured"><Check size={13} />저장됨</span>}</span>
              <input
                type="password"
                value={draft.credential}
                disabled={!credentialStore?.available}
                autoComplete="new-password"
                placeholder={current?.secretConfigured ? "교체할 때만 새 Token 입력" : "필수"}
                onChange={(event) =>
                  reconnect({
                    credential: event.target.value,
                  })
                }
              />
              <small>
                <ShieldCheck size={13} />
                {credentialStore?.available
                  ? `${credentialStore.kind === "windows-dpapi" ? "Windows DPAPI" : "격리 테스트"} 저장소를 사용합니다. 계정 비밀번호는 입력하지 마세요.`
                  : "이 서버에서는 OS 계정 기반 비밀 저장소를 사용할 수 없습니다."}
              </small>
            </label>
            {current?.secretConfigured && (
              <div className="credential-actions">
                <span>저장된 Token 원문은 다시 표시할 수 없습니다.</span>
                <button
                  className="danger"
                  type="button"
                  onClick={onRemoveCredential}
                >
                  인증정보 제거
                </button>
              </div>
            )}
          </div>
        </section>

        <section className="editor-section">
          <SectionHeading
            number="03"
            title="연결 확인"
            description="서버가 고정 origin의 현재 사용자 API를 호출해 Token을 검증합니다."
          />
          <div
            className={`connection-check ${draft.status === "unauthorized" ? "unavailable" : draft.status}`}
            aria-live="polite"
          >
            <div>
              <span>
                {draft.status === "ready" ? (
                  <CheckCircle2 size={18} />
                ) : draft.status === "unavailable" ||
                  draft.status === "unauthorized" ? (
                  <AlertCircle size={18} />
                ) : (
                  <RefreshCw size={18} />
                )}
              </span>
              <div>
                <strong>
                  {draft.status === "ready"
                    ? "인증 확인됨"
                    : draft.status === "unauthorized"
                      ? "인증이 거부됨"
                      : draft.status === "unavailable"
                        ? "연결할 수 없음"
                        : "아직 확인하지 않았습니다"}
                </strong>
                <p>{draft.detail || "저장 전에 Forge origin과 Token 권한을 확인합니다."}</p>
              </div>
            </div>
            <button
              type="button"
              disabled={busy || !canProbe}
              onClick={onProbe}
            >
              {busy ? (
                <LoaderCircle className="spin" size={15} />
              ) : (
                <RefreshCw size={15} />
              )}
              {busy
                ? "서버에서 확인 중…"
                : draft.status === "ready" &&
                    !draft.needsReconnect
                  ? "다시 확인"
                  : "인증정보 저장 후 연결 확인"}
            </button>
          </div>
          <div className="provider-extension-note">
            <ShieldCheck size={18} />
            <div>
              <strong>연결과 원격 쓰기는 별도 단계입니다.</strong>
              <p>여기서는 계정과 API 연결만 검증합니다. push, PR/MR, comment, pipeline은 Run별 승인 원장에 exact payload가 기록된 뒤 실행됩니다.</p>
            </div>
            <StatusBadge status="neutral" label="side effect 0" />
          </div>
        </section>

        <section className="editor-section connection-review">
          <SectionHeading
            number="04"
            title="사용 상태"
            description="꺼도 감사 이력은 유지되지만 새 Run의 Forge 후보에서는 제외됩니다."
          />
          <label className="switch-label connection-enabled-toggle">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  enabled: event.target.checked,
                })
              }
            />
            <span>
              <strong>이 Forge 연결 활성화</strong>
              <small>활성 연결만 프로젝트 저장소 binding과 승인된 remote action에 사용할 수 있습니다.</small>
            </span>
          </label>
        </section>
      </div>
      <EditorActions
        busy={busy}
        canSave={canSave}
        saveLabel={draft.id ? "변경사항 저장" : "Forge 등록"}
        onSave={onSave}
        onCancel={onClose}
        onDelete={draft.id ? onDelete : undefined}
      />
    </div>
  );
}

function RegistryMaster({
  title,
  addLabel,
  query,
  onQuery,
  onAdd,
  children,
}: {
  title: string;
  addLabel: string;
  query: string;
  onQuery: (value: string) => void;
  onAdd: () => void;
  children: React.ReactNode;
}) {
  const searchId = useId();
  return (
    <aside className="registry-master" aria-label={`${title} 목록`}>
      <div className="registry-section-title">
        <span>{title}</span>
        <button type="button" aria-label={addLabel} title={addLabel} onClick={onAdd}><Plus size={17} /></button>
      </div>
      <div className="registry-list-search" role="search">
        <Search size={15} aria-hidden="true" />
        <label className="sr-only" htmlFor={searchId}>{title} 검색</label>
        <input id={searchId} value={query} onChange={(event) => onQuery(event.target.value)} placeholder="이름 또는 타입 검색" />
        {query && <button type="button" aria-label="검색어 지우기" onClick={() => onQuery("")}><X size={14} /></button>}
      </div>
      <div className="registry-list-scroll">{children}</div>
    </aside>
  );
}

function KindPicker({ onPick, onClose }: { onPick: (kind: ConnectionKind) => void; onClose: () => void }) {
  const api = PROVIDER_ADAPTER_MANIFESTS.filter((item) => item.surface === "api");
  const cli = PROVIDER_ADAPTER_MANIFESTS.filter((item) => item.surface === "cli");
  return (
    <div className="registry-editor provider-picker">
      <EditorHeader title="공급자 추가" subtitle="연결 방식에 따라 설치와 인증 과정이 달라집니다." onClose={onClose} />
      <div className="provider-picker-scroll">
        <ProviderKindGroup title="API 연결" description="서버가 OS 암호화 저장소의 API key로 공급자에 직접 연결합니다." items={api} onPick={onPick} />
        <ProviderKindGroup title="CLI Runtime" description="Ari 서버 PC에 설치하고 서버를 실행한 Windows 계정으로 로그인한 CLI를 사용합니다." items={cli} onPick={onPick} />
        <div className="provider-extension-note">
          <ShieldCheck size={18} />
          <div>
            <strong>확장 Adapter</strong>
            <p>Orca의 다양한 CLI 패턴은 분석했지만, 임의 CLI나 Provider plugin은 아직 실행하지 않습니다. 서명된 manifest, 권한 검토와 Agent Host 설치 작업이 준비된 뒤 추가합니다.</p>
          </div>
          <StatusBadge status="neutral" label="AC-03" />
        </div>
      </div>
    </div>
  );
}

function ProviderKindGroup({
  title,
  description,
  items,
  onPick,
}: {
  title: string;
  description: string;
  items: readonly ProviderAdapterManifest[];
  onPick: (kind: ConnectionKind) => void;
}) {
  return (
    <section className="provider-kind-group">
      <header><h3>{title}</h3><p>{description}</p></header>
      <div className="provider-kind-grid">
        {items.map((item) => (
          <button type="button" key={item.kind} onClick={() => onPick(item.kind)}>
            <span>{item.surface === "cli" ? <TerminalSquare /> : item.kind === "openai-compatible" ? <Server /> : <Cloud />}</span>
            <strong>{item.label}</strong>
            <small>{item.description}</small>
            <em>{item.authenticationLabel}</em>
            <ChevronRight size={16} />
          </button>
        ))}
      </div>
    </section>
  );
}

function ConnectionEditor({
  draft,
  setDraft,
  registry,
  busy,
  onDiscover,
  onSave,
  onDelete,
  onClose,
  onCopy,
  credentialStore,
  onRemoveCredential,
}: {
  draft: ConnectionDraft;
  setDraft: (value: ConnectionDraft) => void;
  registry: PublicRegistrySnapshot;
  busy: boolean;
  onDiscover: () => void;
  onSave: () => void;
  onDelete: () => void;
  onClose: () => void;
  onCopy: (command: string) => void;
  credentialStore?: { available: boolean; kind: "windows-dpapi" | "memory" };
  onRemoveCredential: () => void;
}) {
  const modelSearchId = useId();
  const [modelQuery, setModelQuery] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const manifest = providerAdapterManifest(draft.kind)!;
  const external = manifest.surface === "api";
  const current = draft.id && draft.ownerType === "provider"
    ? registry.providerConnections.find((item) => item.id === draft.id)
    : undefined;
  const needsCredential = manifest.authentication === "api-key";
  const canStoreCredential = credentialStore?.available ?? false;
  const discovered = draft.discoveryStatus === "ready";
  const allowManual = !external && manifest.catalog === "verified-or-manual" && draft.modelDiscovery === "unavailable";
  const selected = new Set(draft.selectedModelIds);
  const normalizedModelQuery = modelQuery.trim().toLocaleLowerCase();
  const visibleModels = draft.discoveredModels.filter((model) => {
    if (selectedOnly && !selected.has(model.modelId)) return false;
    return !normalizedModelQuery || `${model.displayName} ${model.modelId}`.toLocaleLowerCase().includes(normalizedModelQuery);
  });
  const manualIds = parseList(draft.manualModels);
  const canSave = discovered && !draft.needsReconnect && (draft.selectedModelIds.length > 0 || manualIds.length > 0);
  const reconnect = (patch: Partial<ConnectionDraft>) => setDraft({
    ...draft,
    ...patch,
    needsReconnect: true,
    discoveryStatus: "idle",
    discoveryDetail: "연결 정보가 변경되었습니다. 서버 상태를 다시 확인하세요.",
    setup: emptySetup(),
  });
  return (
    <div className="registry-editor">
      <EditorHeader
        title={draft.id ? draft.displayName : manifest.label}
        subtitle={`${manifest.label} · ${manifest.authenticationLabel}`}
        status={<StatusBadge status={connectionTone(draft.discoveryStatus)} label={connectionLabel(draft.discoveryStatus)} />}
        onClose={onClose}
      />
      <div className="editor-form">
        <section className="editor-section">
          <SectionHeading number="01" title="연결 이름" description="Ari의 모델 선택 목록과 Agent 설정에서 보이는 이름입니다." />
          <label className="form-field">
            <span>표시 이름</span>
            <input
              value={draft.displayName}
              maxLength={160}
              onChange={(event) => external
                ? reconnect({ displayName: event.target.value })
                : setDraft({ ...draft, displayName: event.target.value })}
            />
          </label>
        </section>

        <section className="editor-section">
          <SectionHeading
            number="02"
            title={external ? "서버 인증" : "Ari 서버 PC의 CLI 준비"}
            description={external ? "인증정보는 연결 확인 전에 OS 암호화 저장소로 이동합니다." : "브라우저가 설치나 로그인을 대신 실행하지 않습니다."}
          />
          {external ? (
            <ApiAuthenticationFields draft={draft} current={current} needsCredential={needsCredential} credentialStore={credentialStore} onChange={reconnect} onRemoveCredential={onRemoveCredential} />
          ) : (
            <CliAuthenticationFields manifest={manifest} setup={draft.setup} version={draft.version} onCopy={onCopy} />
          )}
        </section>

        <section className="editor-section">
          <SectionHeading number="03" title="연결 확인과 모델" description="서버가 설치·인증·catalog를 순서대로 점검합니다." />
          <div className={`connection-check ${draft.discoveryStatus}`} aria-live="polite">
            <div>
              <span>{draft.discoveryStatus === "ready" ? <CheckCircle2 size={18} /> : draft.discoveryStatus === "unavailable" ? <AlertCircle size={18} /> : <RefreshCw size={18} />}</span>
              <div>
                <strong>{draft.discoveryStatus === "ready" ? "서버 준비 상태 확인됨" : draft.discoveryStatus === "unavailable" ? "조치가 필요합니다" : "아직 확인하지 않았습니다"}</strong>
                <p>{draft.discoveryDetail || "연결을 확인하면 사용 가능한 모델과 추론 강도를 불러옵니다."}</p>
              </div>
            </div>
            <button
              type="button"
              disabled={busy || !draft.displayName.trim() || (external && !draft.baseUrl.trim()) || (external && needsCredential && !current?.secretConfigured && (!canStoreCredential || !draft.credential))}
              onClick={onDiscover}
            >
              {busy ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
              {busy ? "서버에서 확인 중…" : discovered && !draft.needsReconnect ? "모델 목록 새로고침" : external ? "인증정보 저장 후 연결 확인" : "설치·로그인 상태 확인"}
            </button>
          </div>

          {discovered && (
            <div className="discovered-models" aria-labelledby="discovered-model-title">
              <header>
                <div>
                  <h4 id="discovered-model-title">사용할 모델</h4>
                  <p>최초 조회에서는 한 모델만 선택합니다. 필요할 때 더 활성화하세요.</p>
                </div>
                <span>{draft.discoveredModels.length}개 Chat 후보 · {draft.excludedModels.length}개 제외 · {draft.selectedModelIds.length}개 선택</span>
              </header>
              {draft.discoveredModels.length ? (
                <>
                  <div className="model-filter-toolbar">
                    <div className="model-search-control" role="search">
                      <Search size={14} aria-hidden="true" />
                      <label className="sr-only" htmlFor={modelSearchId}>모델 검색</label>
                      <input id={modelSearchId} value={modelQuery} onChange={(event) => setModelQuery(event.target.value)} placeholder="모델 이름 또는 ID 검색" />
                    </div>
                    <button type="button" className={selectedOnly ? "selected" : ""} aria-pressed={selectedOnly} onClick={() => setSelectedOnly((value) => !value)}>선택한 모델만</button>
                  </div>
                  <div className="discovered-model-list">
                  {visibleModels.map((model) => (
                    <label key={model.modelId}>
                      <input
                        type="checkbox"
                        checked={selected.has(model.modelId)}
                        onChange={(event) => setDraft({
                          ...draft,
                          selectedModelIds: event.target.checked
                            ? [...draft.selectedModelIds, model.modelId]
                            : draft.selectedModelIds.filter((id) => id !== model.modelId),
                        })}
                      />
                      <span>
                        <strong>{model.displayName}</strong>
                        <small>{model.modelId}</small>
                        <em>{model.reasoningEfforts.length
                          ? `추론 강도 · ${model.reasoningEfforts.map((effort) => reasoningLabels[effort] ?? effort).join(" / ")}`
                          : "추론 강도 · 공급자 기본값만 사용"}</em>
                      </span>
                      <StatusBadge status="neutral" label={model.reasoningSource === "provider" ? "공급자 발견" : model.reasoningSource === "verified-catalog" ? "검증 catalog" : "기본값"} />
                    </label>
                  ))}
                  {!visibleModels.length && <div className="model-filter-empty">조건에 맞는 모델이 없습니다.</div>}
                  </div>
                  {draft.excludedModels.length > 0 && (
                    <details className="excluded-model-entry">
                      <summary>Chat에 사용하지 않는 모델 {draft.excludedModels.length}개</summary>
                      <div>
                        {draft.excludedModels.map((model) => (
                          <p key={model.modelId}>
                            <strong>{model.modelId}</strong>
                            <span>{model.detail}</span>
                          </p>
                        ))}
                      </div>
                    </details>
                  )}
                </>
              ) : (
                <div className="model-discovery-empty">
                  <AlertCircle size={18} />
                  <div>
                    <strong>자동 모델 catalog가 없습니다.</strong>
                    <p>{allowManual ? "이 CLI는 연결 확인 후 검증된 모델 ID를 직접 추가할 수 있습니다." : "이 공급자는 수동 모델 등록 대상이 아닙니다. endpoint와 계정 권한을 확인하세요."}</p>
                  </div>
                </div>
              )}
              {allowManual && (
                <details className="manual-model-entry">
                  <summary>고급 · 모델 ID 직접 추가</summary>
                  <label>
                    <span>검증한 모델 ID</span>
                    <textarea rows={3} value={draft.manualModels} placeholder="한 줄에 하나씩 입력" onChange={(event) => setDraft({ ...draft, manualModels: event.target.value })} />
                    <small>서버에서 비대화형 catalog를 제공하지 않는 CLI에만 허용됩니다. 추론 강도는 Runtime 기본값만 저장됩니다.</small>
                  </label>
                </details>
              )}
            </div>
          )}
        </section>

        <section className="editor-section connection-review">
          <SectionHeading number="04" title="실행 범위" description="등록과 실제 Agent 실행 가능 여부를 구분합니다." />
          <div className="dispatch-readiness">
            <span>{manifest.dispatchSupport === "ready" ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}</span>
            <div><strong>{manifest.dispatchSupport === "ready" ? "Ari 실행 Adapter 지원" : "등록·진단 전용"}</strong><p>{manifest.dispatchDetail}</p></div>
            <StatusBadge status={manifest.dispatchSupport === "ready" ? "ready" : "warning"} label={manifest.dispatchSupport === "ready" ? "실행 가능" : "AC-03"} />
          </div>
          <fieldset className="connection-sensitivity">
            <legend>허용할 프로젝트 데이터 범위</legend>
            <p>선택한 범위보다 민감한 프로젝트에서는 이 연결의 모델을 사용할 수 없습니다.</p>
            <div className="connection-sensitivity-options">
              {([
                ["public", "공개", "공개 데이터 프로젝트만"],
                ["internal", "내부", "공개 및 내부 업무 데이터"],
                ["confidential", "기밀", "기밀 프로젝트까지"],
              ] as const).map(([value, label, description]) => (
                <label className={draft.maxSensitivity === value ? "selected" : ""} key={value}>
                  <input
                    type="radio"
                    name="connection-max-sensitivity"
                    value={value}
                    checked={draft.maxSensitivity === value}
                    onChange={() => setDraft({ ...draft, maxSensitivity: value })}
                  />
                  <span><strong>{label}</strong><small>{description}</small></span>
                  {draft.maxSensitivity === value && <Check size={15} aria-hidden="true" />}
                </label>
              ))}
            </div>
            {draft.maxSensitivity === "public" ? (
              <div className="connection-sensitivity-note">
                <ShieldCheck size={17} />
                <p>내부 및 기밀 프로젝트에서는 이 공급자가 모델 목록에 보여도 선택할 수 없습니다.</p>
              </div>
            ) : (
              <div className={`connection-sensitivity-warning ${draft.maxSensitivity === "confidential" ? "confidential" : ""}`} role="note">
                <AlertCircle size={17} />
                <p><strong>외부 전송 허용 범위가 확대됩니다.</strong> 프로젝트의 {draft.maxSensitivity === "confidential" ? "기밀" : "내부"} 데이터가 이 API endpoint 또는 CLI 계정의 모델 서비스로 전송될 수 있습니다. 조직 보안 정책과 공급자 데이터 처리 조건을 확인하세요.</p>
              </div>
            )}
          </fieldset>
          <label className="switch-label connection-enabled-toggle">
            <input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />
            <span><strong>이 연결 활성화</strong><small>꺼도 연결 정보와 모델은 보존되지만 Chat과 Agent 라우팅 후보에서는 제외됩니다.</small></span>
          </label>
        </section>
      </div>
      <EditorActions
        busy={busy}
        canSave={canSave}
        saveLabel={draft.id ? "변경사항 저장" : "공급자 등록"}
        onSave={onSave}
        onCancel={onClose}
        onDelete={draft.id ? onDelete : undefined}
      />
    </div>
  );
}

function ApiAuthenticationFields({
  draft,
  current,
  needsCredential,
  credentialStore,
  onChange,
  onRemoveCredential,
}: {
  draft: ConnectionDraft;
  current?: PublicProviderConnection;
  needsCredential: boolean;
  credentialStore?: { available: boolean; kind: "windows-dpapi" | "memory" };
  onChange: (patch: Partial<ConnectionDraft>) => void;
  onRemoveCredential: () => void;
}) {
  const manifest = providerAdapterManifest(draft.kind)!;
  const fixedOrigin = Boolean(draft.kind && officialUrls[draft.kind]);
  const descriptions: Partial<Record<ConnectionKind, { title: string; detail: string; keyLabel: string; keyHelp: string }>> = {
    "openai-compatible": { title: "OpenAI 호환 서버", detail: "고정 endpoint의 모델 catalog와 호환성을 점검합니다.", keyLabel: "Bearer token", keyHelp: "인증이 없는 사내 서버는 비워둘 수 있습니다." },
    "openai-api": { title: "OpenAI Platform", detail: "공식 API origin에서 프로젝트 key 권한으로 모델을 조회합니다.", keyLabel: "OpenAI API key", keyHelp: "ChatGPT 구독 로그인과 API key는 별도입니다." },
    "gemini-api": { title: "Google Gemini API", detail: "Google AI Studio 또는 Cloud 프로젝트 key로 모델을 조회합니다.", keyLabel: "Gemini API key", keyHelp: "Google AI Pro와 Gemini API 사용량은 별도입니다." },
    "anthropic-api": { title: "Anthropic Console", detail: "Anthropic 공식 origin에서 key에 허용된 모델을 조회합니다.", keyLabel: "Anthropic API key", keyHelp: "Claude 구독은 Claude Code CLI 타입으로 연결하세요." },
  };
  const copy = descriptions[draft.kind!]!;
  return (
    <div className={`provider-auth-block provider-${draft.kind}`}>
      <div className="provider-auth-intro">
        <Cloud size={20} />
        <div><strong>{copy.title}</strong><p>{copy.detail}</p></div>
        <a href={manifest.docsUrl} target="_blank" rel="noreferrer">공식 문서 <ExternalLink size={13} /></a>
      </div>
      <label className="form-field">
        <span>API Base URL</span>
        <input type="url" value={draft.baseUrl} readOnly={fixedOrigin} onChange={(event) => onChange({ baseUrl: event.target.value })} />
        <small>{fixedOrigin ? "보안을 위해 공식 API origin으로 고정됩니다." : "HTTPS가 기본이며 HTTP는 Ari 서버 PC의 loopback endpoint만 허용됩니다."}</small>
      </label>
      <label className="form-field secret-field">
        <span>{copy.keyLabel} {current?.secretConfigured && <span className="configured"><Check size={13} />저장됨</span>}</span>
        <input
          type="password"
          value={draft.credential}
          disabled={!credentialStore?.available}
          autoComplete="new-password"
          placeholder={current?.secretConfigured ? "교체할 때만 새 인증정보 입력" : needsCredential ? "필수" : "선택"}
          onChange={(event) => onChange({ credential: event.target.value })}
        />
        <small><KeyRound size={13} />{credentialStore?.available ? `${copy.keyHelp} 연결 확인을 누르면 원문은 ${credentialStore.kind === "windows-dpapi" ? "DPAPI CurrentUser" : "격리된 테스트"} 저장소로 즉시 이동하고 입력란에서 제거됩니다.` : "이 서버 OS에는 계정 기반 암호화 저장소가 없어 인증정보 입력을 사용할 수 없습니다."}</small>
      </label>
      {current?.secretConfigured && <div className="credential-actions"><span>저장된 값은 다시 표시할 수 없습니다.</span><button className="danger" type="button" onClick={onRemoveCredential}>인증정보 제거</button></div>}
    </div>
  );
}

function CliAuthenticationFields({
  manifest,
  setup,
  version,
  onCopy,
}: {
  manifest: ProviderAdapterManifest;
  setup: SetupSummary;
  version?: string;
  onCopy: (command: string) => void;
}) {
  return (
    <div className={`cli-auth-card provider-${manifest.kind}`}>
      <div className="runtime-location">
        <span><TerminalSquare size={19} /></span>
        <div><strong>Ari 서버 PC</strong><p>Ari Web Gateway를 실행한 Windows 사용자 계정에서 점검</p></div>
        {version && <code>{version}</code>}
      </div>
      <div className="setup-check-list">
        <SetupRow label="CLI 패키지" check={setup.runtime} />
        <SetupRow label="계정 인증" check={setup.authentication} />
        <SetupRow label="모델 catalog" check={setup.catalog} />
      </div>
      <div className="cli-command-list">
        {manifest.installCommand && <CommandRow label="설치" command={manifest.installCommand} onCopy={onCopy} />}
        {manifest.loginCommand && <CommandRow label="로그인" command={manifest.loginCommand} onCopy={onCopy} />}
        {manifest.alternateLoginCommand && <CommandRow label="서버 터미널에서 브라우저를 열 수 없을 때" command={manifest.alternateLoginCommand} onCopy={onCopy} />}
      </div>
      <div className="cli-boundary-note">
        <ShieldCheck size={17} />
        <p>명령은 자동 실행되지 않습니다. 서버 터미널에서 출처와 영향을 검토한 뒤 직접 실행하고, 완료 후 상태를 다시 확인하세요. Ari는 CLI token이나 cookie를 복사하지 않습니다.</p>
        <a href={manifest.docsUrl} target="_blank" rel="noreferrer">공식 설치·인증 문서 <ExternalLink size={13} /></a>
      </div>
    </div>
  );
}

function SetupRow({ label, check }: { label: string; check: SetupCheck }) {
  return (
    <div>
      <span>{check.status === "ready" ? <CheckCircle2 size={16} /> : check.status === "action-required" ? <AlertCircle size={16} /> : <RefreshCw size={16} />}</span>
      <div><strong>{label}</strong><small>{check.detail}</small></div>
      <StatusBadge status={setupTone(check.status)} label={setupLabel(check.status)} />
    </div>
  );
}

function CommandRow({ label, command, onCopy }: { label: string; command: string; onCopy: (command: string) => void }) {
  return (
    <div>
      <span>{label}</span>
      <code>{command}</code>
      <button type="button" onClick={() => onCopy(command)} aria-label={`${label} 명령 복사`}><Copy size={14} />복사</button>
    </div>
  );
}

function AgentEditor({
  draft,
  setDraft,
  versions,
  owners,
  models,
  selectedOwner,
  busy,
  onSave,
  onDelete,
  onRestore,
  onClose,
}: {
  draft: AgentDraft;
  setDraft: (value: AgentDraft) => void;
  versions: AgentDefinition[];
  owners: Owner[];
  models: ModelProfile[];
  selectedOwner?: Owner;
  busy: boolean;
  onSave: () => void;
  onDelete: () => void;
  onRestore: (version: AgentDefinition) => void;
  onClose: () => void;
}) {
  const selectedModel = models.find((item) => item.id === draft.modelId);
  const requiredCapabilities = agentRoleRequiredCapabilities(
    draft.role,
    draft.webSearch,
  );
  const selectedModelCompatible = Boolean(
    selectedModel &&
    requiredCapabilities.every((capability) =>
      selectedModel.capabilities.includes(capability)),
  );
  const efforts = selectedModel?.reasoningEfforts ?? [];
  const researchRuntimeReadiness = evaluateResearchRuntimeReadiness({
    role: draft.role,
    webSearch: draft.webSearch,
    selectionMode: draft.selectionMode,
    ownerReady: Boolean(selectedOwner && ownerSelectable(selectedOwner)),
    modelSelected: Boolean(selectedModel),
    modelSupportsTools: Boolean(selectedModel?.capabilities.includes("tools")),
  });
  const roleSupport = agentRoleExecutionSupport(draft.role);
  const canSave = Boolean(
    draft.displayName.trim() &&
    (!draft.enabled || (
      roleSupport.executable &&
      (!draft.webSearch || draft.role === "researcher") &&
      (draft.selectionMode === "auto" || (
        draft.ownerKey &&
        draft.modelId &&
        selectedOwner &&
        ownerSelectable(selectedOwner) &&
        selectedModelCompatible &&
        (!draft.webSearch || selectedModel?.capabilities.includes("tools"))
      ))
    )),
  );
  return (
    <div className="registry-editor">
      <EditorHeader
        title={draft.id ? draft.displayName : "Agent 추가"}
        subtitle="역할 · 모델 정책 · 권한 · 실행 한도"
        status={<StatusBadge status={draft.enabled ? "ready" : "muted"} label={draft.enabled ? "활성" : "꺼짐"} />}
        onClose={onClose}
      />
      <div className="editor-form agent-form">
        {draft.id && (
          <section className="agent-version-strip" aria-label="Agent revision 이력">
            <div>
              <strong>현재 rev {draft.revision ?? "—"}</strong>
              <span>
                저장할 때마다 이전 실행 snapshot은 유지되고 새 revision이
                생성됩니다.
              </span>
            </div>
            {versions.length > 0 ? (
              <details>
                <summary>이전 revision {versions.length}개</summary>
                <div>
                  {versions.map((version) => (
                    <button
                      type="button"
                      key={version.id}
                      disabled={busy}
                      onClick={() => onRestore(version)}
                    >
                      <span>
                        <strong>rev {version.revision}</strong>
                        <small>
                          {version.displayName} ·{" "}
                          {roleLabels[version.roles[0]] ??
                            version.roles[0] ??
                            "custom"}
                        </small>
                      </span>
                      새 revision으로 복원
                    </button>
                  ))}
                </div>
              </details>
            ) : (
              <small>아직 이전 revision이 없습니다.</small>
            )}
          </section>
        )}
        <section className="editor-section">
          <SectionHeading number="01" title="Agent 역할" description="실행 연결이 완료된 역할만 새 Agent로 저장할 수 있습니다." />
          <label className="form-field"><span>Agent 이름</span><input value={draft.displayName} maxLength={160} onChange={(event) => setDraft({ ...draft, displayName: event.target.value })} /></label>
          <label className="form-field"><span>역할</span><select value={draft.role} onChange={(event) => { const role = event.target.value; setDraft({ ...draft, role, webSearch: role === "researcher" ? draft.webSearch : false, workspace: role === "coder" || draft.workspace !== "git-worktree" ? draft.workspace : "read" }); }}>{Object.entries(roleLabels).map(([value, label]) => { const support = agentRoleExecutionSupport(value); return <option key={value} value={value} disabled={!support.executable}>{label}{support.executable ? "" : " (실행 연결 준비 중)"}</option>; })}</select><small>{roleDescriptions[draft.role]} {roleSupport.detail}</small></label>
        </section>

        <section className="editor-section">
          <SectionHeading number="02" title="모델 정책" description="자동 라우팅 또는 실행 가능한 한 모델을 선택합니다." />
          <fieldset className="selection-mode-cards">
            <legend className="sr-only">모델 선택 방식</legend>
            <label className={draft.selectionMode === "auto" ? "selected" : ""}>
              <input type="radio" checked={draft.selectionMode === "auto"} onChange={() => setDraft({ ...draft, selectionMode: "auto", ownerKey: "", modelId: "", reasoning: "auto" })} />
              <span><strong>자동 선택</strong><small>가용성, capability, 개인정보와 정책으로 결정</small></span>
              {draft.selectionMode === "auto" && <Check size={16} />}
            </label>
            <label className={draft.selectionMode === "manual" ? "selected" : ""}>
              <input type="radio" checked={draft.selectionMode === "manual"} onChange={() => setDraft({ ...draft, selectionMode: "manual", reasoning: "auto" })} />
              <span><strong>공급자와 모델 고정</strong><small>서버에서 실제 실행 가능한 모델만 선택</small></span>
              {draft.selectionMode === "manual" && <Check size={16} />}
            </label>
          </fieldset>

          {draft.selectionMode === "auto" ? (
            <div className="routing-policy-preview">
              <ShieldCheck size={18} />
              <div><strong>결정론적 자동 선택</strong><p>현재 필수 capability는 Chat입니다. 사용 불가·실행 미지원 연결과 개인정보 정책을 위반하는 모델은 후보에서 제외됩니다. 세부 비용·품질 제약 편집은 AC-05A에서 확장됩니다.</p></div>
            </div>
          ) : (
            <>
              <div className="agent-model-grid">
                <label>모델 공급자<select value={draft.ownerKey} onChange={(event) => setDraft({ ...draft, ownerKey: event.target.value, modelId: "", reasoning: "auto" })}><option value="">선택</option>{owners.map((owner) => <option key={owner.key} value={owner.key} disabled={!ownerSelectable(owner)}>{owner.label}{ownerSelectable(owner) ? "" : owner.dispatchSupport !== "ready" ? " (실행 미지원)" : " (준비 필요)"}</option>)}</select></label>
                <label>모델<select value={draft.modelId} disabled={!selectedOwner || !ownerSelectable(selectedOwner)} onChange={(event) => setDraft({ ...draft, modelId: event.target.value, reasoning: "auto" })}><option value="">선택</option>{models.map((model) => { const compatible = requiredCapabilities.every((capability) => model.capabilities.includes(capability)); return <option key={model.id} value={model.id} disabled={!compatible}>{model.displayName} · {model.modelId}{compatible ? "" : ` (${requiredCapabilities.join("+")} 필요)`}</option>; })}</select></label>
              </div>
              {selectedOwner && !ownerSelectable(selectedOwner) && <p className="inline-warning"><AlertCircle size={15} />이 연결은 상태 점검 또는 실제 Runtime adapter가 더 필요합니다.</p>}
              {selectedModel && !selectedModelCompatible && <p className="inline-warning"><AlertCircle size={15} />이 역할은 {requiredCapabilities.join(" + ")} capability를 모두 지원하는 모델이 필요합니다.</p>}
            </>
          )}

          <div className="agent-model-grid">
            <label>기본 추론 강도<select value={draft.reasoning} onChange={(event) => setDraft({ ...draft, reasoning: event.target.value })}><option value="auto">Runtime 기본값</option>{draft.selectionMode === "manual" && efforts.map((effort) => <option key={effort} value={effort}>{reasoningLabels[effort] ?? effort}</option>)}</select><small>{draft.selectionMode === "manual" && efforts.length ? "공급자 catalog가 확인한 값만 표시합니다." : "지원 정보가 없으면 Runtime 기본값만 사용합니다."}</small></label>
            {draft.selectionMode === "manual" && <label>실패 시 fallback<select value={draft.fallback} onChange={(event) => setDraft({ ...draft, fallback: event.target.value as AgentDraft["fallback"] })}><option value="none">사용 안 함</option><option value="same-provider">같은 공급자의 다른 모델</option><option value="policy-routed">자동 정책으로 재선택</option></select></label>}
          </div>
        </section>

        <section className="editor-section">
          <SectionHeading number="03" title="권한과 Workspace" description="CLI의 광범위 권한 플래그보다 Ari의 중앙 정책이 우선합니다." />
          <p className="section-supporting-copy">
            역할별 instructions, Tool·Skill allowlist와 승인 정책을 함께 적용하며, 저장된 범위를 벗어난 실행은 차단됩니다.
          </p>
          <div className="agent-model-grid">
            <label>Workspace 권한<select value={draft.workspace} onChange={(event) => setDraft({ ...draft, workspace: event.target.value as AgentDraft["workspace"] })}><option value="none">없음</option><option value="read">읽기 전용</option>{draft.role === "coder" && <option value="git-worktree">격리 worktree 산출물</option>}</select><small>{draft.workspace === "git-worktree" ? "LLM은 읽기 전용이며 검증된 텍스트 파일만 Host가 전용 branch에 commit합니다." : "쓰기·삭제·업로드는 이 Agent에 허용되지 않습니다."}</small></label>
            <label>승인 정책<select value={draft.permission} onChange={(event) => setDraft({ ...draft, permission: event.target.value })}><option value="policy:default:ask">승인 요청</option><option value="policy:default:auto-safe">나 대신 승인</option><option value="policy:default:full">전체 권한</option></select><small>전체 권한도 배포·삭제 같은 고위험 작업의 강제 승인을 제거하지 않습니다.</small></label>
          </div>
          <label className={`switch-label agent-tool-toggle ${draft.role !== "researcher" ? "disabled" : ""}`}>
            <input type="checkbox" checked={draft.webSearch} disabled={draft.role !== "researcher"} onChange={(event) => setDraft({ ...draft, webSearch: event.target.checked })} />
            <Globe2 size={17} aria-hidden="true" />
            <span><strong>Web Search 권한 저장</strong><small>{draft.role === "researcher" ? "검색 도구가 있는 모델만 배정하며 실행 때 exact Agent revision과 권한을 다시 검증합니다." : "Research Agent 역할에서만 사용할 수 있습니다."}</small></span>
          </label>
          {draft.webSearch && draft.selectionMode === "manual" && selectedModel && !selectedModel.capabilities.includes("tools") && <p className="inline-warning"><AlertCircle size={15} />선택한 모델은 검증된 tools capability가 없어 Web Search를 실행할 수 없습니다.</p>}
        </section>

        <section className="editor-section">
          <details className="advanced-settings">
            <summary><span><strong>실행 한도</strong><small>동시성, 제한 시간과 재시도</small></span><ChevronRight size={16} /></summary>
            <div className="agent-limit-grid">
              <label>동시 실행<input type="number" min="1" max="100" value={draft.concurrency} onChange={(event) => setDraft({ ...draft, concurrency: Number(event.target.value) })} /></label>
              <label>제한 시간(분)<input type="number" min="1" max="1440" value={draft.timeoutMinutes} onChange={(event) => setDraft({ ...draft, timeoutMinutes: Number(event.target.value) })} /></label>
              <label>재시도<input type="number" min="0" max="20" value={draft.retries} onChange={(event) => setDraft({ ...draft, retries: Number(event.target.value) })} /></label>
            </div>
          </details>
          <label className="switch-label"><input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} /><span><strong>이 Agent 활성화</strong><small>꺼도 이전 실행 snapshot과 이력은 유지됩니다.</small></span></label>
          {!roleSupport.executable && <p className="inline-warning"><AlertCircle size={15} />이 역할은 현재 Work 실행에 연결되지 않았습니다. 비활성화하면 과거 구성을 이력 보존용 새 revision으로 저장할 수 있습니다.</p>}
          {draft.role === "researcher" && <div className={`agent-studio-note ${researchRuntimeReadiness.tone === "ready" ? "ready" : ""}`}>
            {researchRuntimeReadiness.tone === "ready" ? <ShieldCheck size={16} /> : <AlertCircle size={16} />}
            <p><strong>{researchRuntimeReadiness.title}</strong><br />{researchRuntimeReadiness.detail}</p>
          </div>}
        </section>
      </div>
      <EditorActions
        busy={busy}
        canSave={canSave}
        saveLabel={draft.id ? "새 revision 저장" : "Agent 등록"}
        onSave={onSave}
        onCancel={onClose}
        onDelete={draft.id ? onDelete : undefined}
      />
    </div>
  );
}

function SectionHeading({ number, title, description }: { number: string; title: string; description: string }) {
  return <header className="editor-section-heading"><span>{number}</span><div><h4>{title}</h4><p>{description}</p></div></header>;
}

function EditorHeader({
  title,
  subtitle,
  status,
  onClose,
}: {
  title: string;
  subtitle: string;
  status?: React.ReactNode;
  onClose: () => void;
}) {
  return (
    <header className="editor-header">
      <button className="editor-back" type="button" aria-label="목록으로 돌아가기" onClick={onClose}><ArrowLeft size={18} /></button>
      <div><div><h3>{title}</h3>{status}</div><p>{subtitle}</p></div>
      <button className="editor-close" type="button" aria-label="편집기 닫기" onClick={onClose}><X size={18} /></button>
    </header>
  );
}

function EditorActions({
  busy,
  canSave,
  saveLabel,
  onSave,
  onCancel,
  onDelete,
}: {
  busy: boolean;
  canSave: boolean;
  saveLabel: string;
  onSave: () => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  return (
    <div className="editor-actions">
      <div className="editor-danger-slot">{onDelete && <button className="danger" type="button" disabled={busy} onClick={onDelete}><Trash2 size={16} />제거</button>}</div>
      <div className="editor-action-buttons">
        <button className="quiet" type="button" onClick={onCancel} disabled={busy}>취소</button>
        <button className="primary" type="button" disabled={busy || !canSave} onClick={onSave}>{busy ? <LoaderCircle className="spin" size={15} /> : null}{busy ? "처리 중…" : saveLabel}</button>
      </div>
    </div>
  );
}

function ConnectionButton({ owner, registry, selected, onClick }: { owner: Owner; registry: PublicRegistrySnapshot; selected: boolean; onClick: () => void }) {
  const activeModels = modelsFor(registry, owner).filter((model) => model.enabled && !model.userDisabled).length;
  const status = connectionStatus(owner);
  return (
    <button type="button" className={`registry-item ${selected ? "selected" : ""}`} onClick={onClick}>
      <span className="registry-item-icon">{owner.type === "runtime" ? <TerminalSquare size={17} /> : <Cloud size={17} />}</span>
      <span><strong>{owner.label}</strong><small>{kindLabel(owner.kind)} · 모델 {activeModels}개</small></span>
      <StatusBadge status={status.tone} label={status.label} />
      <ChevronRight size={16} />
    </button>
  );
}

function StatusBadge({ status, label }: { status: "ready" | "warning" | "danger" | "neutral" | "muted"; label: string }) {
  return <span className={`registry-status ${status}`}>{label}</span>;
}

function WelcomePanel({ icon, title, text, action, onAction }: { icon: React.ReactNode; title: string; text: string; action: string; onAction: () => void }) {
  return <div className="registry-welcome"><span>{icon}</span><h3>{title}</h3><p>{text}</p><button className="primary" type="button" onClick={onAction}><Plus size={16} />{action}</button></div>;
}
function Empty({ text, action }: { text: string; action: string }) {
  return <div className="registry-empty"><p>{text}</p><small>{action}</small></div>;
}

function activeRecord<T extends { userDisabled?: boolean }>(item: T) {
  return !item.userDisabled;
}
function agentPolicyEditable(item: AgentDefinition) {
  const simpleWorkspace =
    item.workspaceAccess === "none" ||
    item.workspaceAccess === "read" ||
    item.workspaceAccess === "git-worktree";
  const simpleCapabilities = item.modelSelector.requiredCapabilities.every((capability) => capability === "chat" || capability === "tools")
    && item.modelSelector.requiredCapabilities.includes("chat");
  const simpleSelection = item.modelSelector.allowedModelIds.length <= 1
    && item.runtimeSelector.allowedRuntimeIds.length <= 1;
  return item.roles.length === 1
    && simpleWorkspace
    && simpleCapabilities
    && simpleSelection
    && item.runtimeSelector.allowedKinds.length === 0
    && item.toolAllowlist.every((tool) => tool === "web-search")
    && item.budgetUsd === undefined
    && ["policy:default:ask", "policy:default:auto-safe", "policy:default:full"].includes(item.permissionPolicyId);
}
function modelsFor(registry: PublicRegistrySnapshot, owner: Owner) {
  return registry.modelProfiles.filter((item) => owner.type === "provider" ? item.providerConnectionId === owner.id : item.runtimeProfileId === owner.id);
}
function toDiscoveredModel(model: ModelProfile): DiscoveredModel {
  return {
    modelId: model.modelId,
    displayName: model.displayName,
    reasoningEfforts: model.reasoningEfforts,
    capabilities: model.capabilities,
    reasoningSource: model.reasoningEfforts.length ? "verified-catalog" : "provider-default",
  };
}
function parseList(value: string) {
  return [...new Set(value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean))];
}
function storedMaxSensitivity(item: unknown): Sensitivity {
  const value = (item as { maxSensitivity?: unknown }).maxSensitivity;
  return value === "public" || value === "internal" || value === "confidential"
    ? value
    : "internal";
}
function kindLabel(kind?: string) {
  return providerAdapterManifest(kind)?.label ?? kind ?? "연결";
}
function ownerSelectable(owner: Owner) {
  return owner.enabled && owner.health === "ready" && owner.dispatchSupport === "ready";
}
function connectionStatus(owner: Owner): { tone: "ready" | "warning" | "danger" | "neutral" | "muted"; label: string } {
  if (!owner.enabled) return { tone: "muted", label: "꺼짐" };
  if (owner.health === "unavailable") return { tone: "danger", label: "사용 불가" };
  if (owner.health === "degraded" || owner.health === "unknown") return { tone: "warning", label: "확인 필요" };
  if (owner.dispatchSupport === "registration-only") return { tone: "warning", label: "등록 전용" };
  if (owner.health === "ready") return { tone: "ready", label: "준비됨" };
  return { tone: "danger", label: "사용 불가" };
}
function setupTone(status: SetupStatus): "ready" | "warning" | "neutral" | "muted" {
  if (status === "ready") return "ready";
  if (status === "action-required") return "warning";
  if (status === "not-applicable") return "neutral";
  return "muted";
}
function setupLabel(status: SetupStatus) {
  return ({ ready: "확인됨", "action-required": "조치 필요", "not-applicable": "해당 없음", "not-verified": "미확인" })[status];
}
function connectionTone(status: ConnectionDraft["discoveryStatus"]): "ready" | "warning" | "neutral" {
  return status === "ready" ? "ready" : status === "unavailable" ? "warning" : "neutral";
}
function connectionLabel(status: ConnectionDraft["discoveryStatus"]) {
  return status === "ready" ? "연결 확인됨" : status === "unavailable" ? "조치 필요" : "미확인";
}
function forgeStatusTone(
  status: ForgeDraft["status"],
): "ready" | "warning" | "neutral" {
  return status === "ready"
    ? "ready"
    : status === "unavailable" || status === "unauthorized"
      ? "warning"
      : "neutral";
}
function forgeStatusLabel(status: ForgeDraft["status"]) {
  if (status === "ready") return "연결 확인됨";
  if (status === "unauthorized") return "인증 거부";
  if (status === "unavailable") return "연결 실패";
  return "미확인";
}
function fallbackSetup(manifest: ProviderAdapterManifest, status: DiscoveryResult["status"], models: number): SetupSummary {
  if (manifest.surface === "api") return status === "ready" ? readyApiSetup(models) : emptySetup();
  return status === "ready" ? readyCliSetup(models) : emptySetup();
}
function readyApiSetup(models: number): SetupSummary {
  return {
    runtime: { status: "not-applicable", detail: "별도 CLI 패키지가 필요하지 않습니다." },
    authentication: { status: "ready", detail: "저장된 인증정보로 공급자에 연결했습니다." },
    catalog: { status: models ? "ready" : "not-verified", detail: models ? "모델 catalog를 확인했습니다." : "모델 catalog가 비어 있습니다." },
  };
}
function readyCliSetup(models: number): SetupSummary {
  return {
    runtime: { status: "ready", detail: "서버 PC에서 실행 파일을 확인했습니다." },
    authentication: { status: "ready", detail: "CLI 계정 상태를 확인했습니다." },
    catalog: { status: models ? "ready" : "not-verified", detail: models ? "모델 catalog를 확인했습니다." : "비대화형 catalog를 확인하지 못했습니다." },
  };
}
