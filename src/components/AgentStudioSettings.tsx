"use client";

import {
  Bot,
  CheckCircle2,
  ChevronRight,
  LoaderCircle,
  PackageCheck,
  RefreshCw,
  ShieldCheck,
  KeyRound,
  PlugZap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import type {
  AgentCapabilityRegistry,
  AgentPackageCatalog,
  CustomAgentTemplateRegistry,
} from "@/agent-host/protocol";
import type { AgentPackageManifest, AgentPackageReview } from "@/core/agent-package";
import type { ReasoningEffort } from "@/core/types";
import type { PublicRegistrySnapshot } from "@/server/registry/public";

type PreparedPackage = {
  manifest: AgentPackageManifest;
  review: AgentPackageReview;
  receipt: { digestSha256: string; fileCount: number; totalBytes: number };
};

type PublicManagedToolRegistry = {
  schemaVersion: 1;
  revision: number;
  credentialRegistryRevision: number;
  updatedAt: string;
  runtimes: Array<{
    toolId: string;
    capabilityRegistryRevision: number;
    configurationRevision: number;
    runtimeRevision: number;
    adapterKind: "built-in" | "mcp-stdio" | "mcp-http";
    credentialSlotCount: number;
    configuredCredentialSlotCount: number;
    operationAllowlist: string[];
    workspaceAccess: "none" | "read";
    approvalPolicy: "always" | "risk-gated";
    enabled: boolean;
    state: "unprobed" | "probed" | "ready" | "unhealthy" | "disabled";
    stateCode: string;
    dispatchReady: boolean;
    lastProbedAt?: string;
    updatedAt: string;
  }>;
};

type AgentStudioDraft = {
  packageId: string;
  version: string;
  displayName: string;
  role: string;
  instructions: string;
  webSearch: boolean;
  managedTools: string[];
  workspaceAccess: "none" | "read";
  selectionMode: "auto" | "manual";
  modelId: string;
  runtimeId: string;
  fallbackPolicy: "none" | "same-provider" | "policy-routed";
  defaultReasoning: ReasoningEffort;
  permissionPolicyId:
    | "policy:default:ask"
    | "policy:default:auto-safe"
    | "policy:default:full";
  concurrency: number;
  timeoutMinutes: number;
  retryLimit: number;
  budgetUsd: string;
};

const roles = [
  ["researcher", "리서치"],
  ["coder", "코드 구현"],
  ["analyst", "분석"],
  ["verifier", "품질 점검"],
  ["planner", "기획"],
  ["architect", "아키텍처"],
  ["tester", "테스트"],
  ["usage-monitor", "사용량 모니터링"],
  ["deployer", "배포 준비"],
  ["custom", "사용자 정의"],
] as const;

export function AgentStudioSettings({
  registry,
  onChanged,
}: {
  registry?: PublicRegistrySnapshot;
  onChanged?: () => void;
} = {}) {
  const [catalogs, setCatalogs] = useState<AgentPackageCatalog[]>([]);
  const [capabilities, setCapabilities] = useState<AgentCapabilityRegistry>();
  const [templates, setTemplates] = useState<CustomAgentTemplateRegistry>();
  const [toolRuntimes, setToolRuntimes] = useState<PublicManagedToolRegistry>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [prepared, setPrepared] = useState<PreparedPackage>();
  const [publisherDraft, setPublisherDraft] = useState({ keyId: "publisher-key:", displayName: "", publicKeyBase64: "" });
  const [toolDraft, setToolDraft] = useState({ toolId: "mcp:", displayName: "", transport: "stdio" as "stdio" | "http", commandRef: "server-command:mcp:", endpointOrigin: "", risk: "R1" as "R0" | "R1" | "R2" | "R3" });
  const [runtimeDraft, setRuntimeDraft] = useState({ toolId: "", adapterKind: "mcp-stdio" as "mcp-stdio" | "mcp-http", endpointOrigin: "", credentialSlots: "", operations: "", workspaceAccess: "none" as "none" | "read", approvalPolicy: "risk-gated" as "always" | "risk-gated", credential: "" });
  const [browserCredentialDraft, setBrowserCredentialDraft] = useState({ packageDigestSha256: "", origin: "", cookieName: "ari_session", credential: "" });
  const [browserCredentialConfigured, setBrowserCredentialConfigured] = useState<boolean>();
  const [teamDraft, setTeamDraft] = useState({ templateId: "team:research", displayName: "Research team", assignments: "researcher=ari.custom.research" });
  const [projectDraft, setProjectDraft] = useState({ templateId: "project:research", displayName: "Research project", teamTemplateId: "team:research", description: "", instructions: "공식 1차 출처를 우선하고 결과와 근거를 프로젝트 workspace에 정리하세요.", sensitivity: "internal" as "public" | "internal" | "confidential", defaultMode: "work" as "chat" | "work", managedWorkspace: true });
  const [projectName, setProjectName] = useState("새 Research 프로젝트");
  const [draft, setDraft] = useState<AgentStudioDraft>({
    packageId: "ari.custom.research",
    version: "1.0.0",
    displayName: "Custom Research Agent",
    role: "researcher",
    instructions:
      "공식 문서와 1차 출처를 우선 조사하고, 사실·추론·미확인 항목을 구분하세요. 모든 핵심 주장에 출처를 연결하세요.",
    webSearch: true,
    managedTools: [],
    workspaceAccess: "read",
    selectionMode: "auto",
    modelId: "",
    runtimeId: "",
    fallbackPolicy: "policy-routed",
    defaultReasoning: "auto",
    permissionPolicyId: "policy:default:ask",
    concurrency: 1,
    timeoutMinutes: 10,
    retryLimit: 1,
    budgetUsd: "",
  });

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const [packages, registry, templateRegistry, managedTools] = await Promise.all([
        requestJson<{ catalogs: AgentPackageCatalog[] }>("/api/agent-studio/packages/catalog"),
        requestJson<{ registry?: AgentCapabilityRegistry }>("/api/agent-studio/capabilities"),
        requestJson<{ registry?: CustomAgentTemplateRegistry }>("/api/agent-studio/templates"),
        requestJson<{ registry?: PublicManagedToolRegistry }>("/api/agent-studio/tool-runtimes"),
      ]);
      setCatalogs(packages.catalogs);
      setCapabilities(registry.registry);
      setTemplates(templateRegistry.registry);
      setToolRuntimes(managedTools.registry);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const currentCatalog = useMemo(
    () => catalogs.find((item) => item.packageId === draft.packageId),
    [catalogs, draft.packageId],
  );
  const readyRuntimes = useMemo(
    () => registry?.runtimeProfiles.filter(
      (item) => item.enabled && !item.userDisabled && item.availability === "ready",
    ) ?? [],
    [registry],
  );
  const needsTools = draft.webSearch || draft.managedTools.length > 0;
  const verifiedModels = useMemo(
    () => registry?.modelProfiles.filter(
      (item) => item.enabled
        && !item.userDisabled
        && item.availability === "verified"
        && item.capabilities.includes("chat")
        && (!needsTools || item.capabilities.includes("tools")),
    ) ?? [],
    [needsTools, registry],
  );
  const selectedModel = verifiedModels.find((item) => item.id === draft.modelId);
  const reasoningOptions = useMemo(
    () => Array.from(new Set<ReasoningEffort>([
      "auto",
      ...(selectedModel?.reasoningEfforts ?? []),
    ])),
    [selectedModel],
  );
  const browserPackageVersions = useMemo(
    () => catalogs.flatMap((catalog) => catalog.versions.map((version) => ({
      ...version,
      label: `${catalog.packageId} · v${version.version} · ${shortDigest(version.digestSha256)}`,
    }))),
    [catalogs],
  );
  const browserCredentialPackageDigest = browserCredentialDraft.packageDigestSha256;
  const browserCredentialOrigin = browserCredentialDraft.origin;

  useEffect(() => {
    if (!/^[a-f0-9]{64}$/u.test(browserCredentialPackageDigest) || !isExactHttpsOrigin(browserCredentialOrigin)) return;
    let current = true;
    const timer = window.setTimeout(() => {
      const query = new URLSearchParams({ packageDigestSha256: browserCredentialPackageDigest, origin: browserCredentialOrigin });
      void requestJson<{ configured: boolean }>(`/api/managed-browser/credentials?${query}`).then(
        (result) => { if (current) setBrowserCredentialConfigured(result.configured); },
        () => { if (current) setBrowserCredentialConfigured(undefined); },
      );
    }, 200);
    return () => { current = false; window.clearTimeout(timer); };
  }, [browserCredentialOrigin, browserCredentialPackageDigest]);

  async function prepare() {
    setBusy("prepare");
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await requestJson<PreparedPackage>(
        "/api/agent-studio/packages/prepare",
        {
          method: "POST",
          body: JSON.stringify({
            packageId: draft.packageId,
            version: draft.version,
            displayName: draft.displayName,
            publisherId: "publisher:local",
            publisherName: "Local user",
            roles: [draft.role],
            instructions: draft.instructions,
            requiredModelCapabilities: ["chat"],
            webSearch: draft.webSearch,
            requestedTools: draft.managedTools,
            workspaceAccess: draft.workspaceAccess,
            concurrency: draft.concurrency,
            timeoutMs: draft.timeoutMinutes * 60_000,
            retryLimit: draft.retryLimit,
            ...(draft.budgetUsd.trim()
              ? { budgetUsd: Number(draft.budgetUsd) }
              : {}),
          }),
        },
      );
      setPrepared(result);
      setNotice("검토와 byte/hash 검증을 통과해 격리 staging에 저장했습니다.");
    } catch (cause) {
      setPrepared(undefined);
      setError(errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  async function publish() {
    if (!prepared) return;
    setBusy("publish");
    setError(undefined);
    setNotice(undefined);
    try {
      await requestJson("/api/agent-studio/packages/publish", {
        method: "POST",
        body: JSON.stringify({
          manifest: prepared.manifest,
          expectedCatalogVersion: currentCatalog?.catalogVersion ?? 0,
          approvalId: crypto.randomUUID(),
          idempotencyKey: `agent-package-publish:${crypto.randomUUID()}`,
          agentSelection: {
            allowedRuntimeIds: draft.runtimeId ? [draft.runtimeId] : [],
            allowedModelIds:
              draft.selectionMode === "manual" && draft.modelId
                ? [draft.modelId]
                : [],
            selectionMode: draft.selectionMode,
            fallbackPolicy: draft.fallbackPolicy,
            defaultReasoning: draft.defaultReasoning,
            permissionPolicyId: draft.permissionPolicyId,
          },
        }),
      });
      setNotice("후보 version을 publish했습니다. 평가를 통과하기 전에는 실행되지 않습니다.");
      setPrepared(undefined);
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  async function evaluate(catalog: AgentPackageCatalog, digestSha256: string) {
    setBusy(`evaluate:${digestSha256}`);
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await requestJson<{ evaluation: { status: "passed" | "failed" } }>(
        "/api/agent-studio/packages/evaluate",
        {
          method: "POST",
          body: JSON.stringify({
            packageId: catalog.packageId,
            digestSha256,
            expectedCatalogVersion: catalog.catalogVersion,
            idempotencyKey: `agent-package-evaluate:${crypto.randomUUID()}`,
          }),
        },
      );
      setNotice(result.evaluation.status === "passed"
        ? "모델 canary와 안전성 dataset을 통과했습니다. 이제 기본 version으로 승격할 수 있습니다."
        : "평가에 실패했습니다. 이 version은 기본 Agent로 승격할 수 없습니다.");
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  async function setDefault(
    catalog: AgentPackageCatalog,
    digestSha256: string,
    action: "promote" | "rollback",
  ) {
    setBusy(`default:${digestSha256}`);
    setError(undefined);
    setNotice(undefined);
    try {
      await requestJson("/api/agent-studio/packages/default", {
        method: "POST",
        body: JSON.stringify({
          idempotencyKey: `agent-package-default:${crypto.randomUUID()}`,
          packageId: catalog.packageId,
          digestSha256,
          expectedCatalogVersion: catalog.catalogVersion,
          action,
          approvalId: crypto.randomUUID(),
        }),
      });
      setNotice(action === "rollback" ? "이전 version을 새 기본값으로 복원했습니다." : "평가를 통과한 version을 기본 Agent로 승격했습니다.");
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  async function registerPublisher() {
    const now = new Date().toISOString();
    setBusy("publisher");
    setError(undefined);
    try {
      await requestJson("/api/agent-studio/capabilities/publishers", {
        method: "POST",
        body: JSON.stringify({
          idempotencyKey: `agent-publisher:${crypto.randomUUID()}`,
          expectedRevision: capabilities?.revision ?? 0,
          publisher: {
            ...publisherDraft,
            algorithm: "ed25519",
            enabled: true,
            createdAt: capabilities?.publishers.find((item) => item.keyId === publisherDraft.keyId)?.createdAt ?? now,
            updatedAt: now,
          },
        }),
      });
      setPublisherDraft({ keyId: "publisher-key:", displayName: "", publicKeyBase64: "" });
      setNotice("Ed25519 공개 검증 키를 등록했습니다. 개인 키는 Ari에 입력하거나 저장하지 않습니다.");
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  async function registerTool() {
    const now = new Date().toISOString();
    setBusy("tool");
    setError(undefined);
    try {
      await requestJson("/api/agent-studio/capabilities/tools", {
        method: "POST",
        body: JSON.stringify({
          idempotencyKey: `agent-tool:${crypto.randomUUID()}`,
          expectedRevision: capabilities?.revision ?? 0,
          tool: {
            toolId: toolDraft.toolId,
            displayName: toolDraft.displayName,
            kind: "mcp",
            ...(toolDraft.transport === "stdio" ? { commandRef: toolDraft.commandRef } : {}),
            networkOrigins: toolDraft.transport === "http" ? [toolDraft.endpointOrigin.trim()] : [],
            risk: toolDraft.risk,
            enabled: true,
            createdAt: capabilities?.tools.find((item) => item.toolId === toolDraft.toolId)?.createdAt ?? now,
            updatedAt: now,
          },
        }),
      });
      setToolDraft({ toolId: "mcp:", displayName: "", transport: "stdio", commandRef: "server-command:mcp:", endpointOrigin: "", risk: "R1" });
      setNotice("MCP Tool capability와 고정 transport를 등록했습니다. 실행 권한은 package review에서 별도로 제한됩니다.");
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  function selectToolRuntime(toolId: string) {
    const tool = capabilities?.tools.find((item) => item.toolId === toolId);
    const runtime = toolRuntimes?.runtimes.find((item) => item.toolId === toolId);
    setRuntimeDraft((value) => ({
      ...value,
      toolId,
      adapterKind: tool?.commandRef ? "mcp-stdio" : "mcp-http",
      endpointOrigin: tool?.networkOrigins[0] ?? "",
      operations: runtime?.operationAllowlist.join(", ") ?? "",
      workspaceAccess: runtime?.workspaceAccess ?? "none",
      approvalPolicy: runtime?.approvalPolicy ??
        (tool?.risk === "R2" ? "always" : "risk-gated"),
    }));
  }

  async function configureToolRuntime() {
    const tool = capabilities?.tools.find((item) => item.toolId === runtimeDraft.toolId);
    if (!tool) return;
    setBusy("tool-runtime"); setError(undefined);
    try {
      await requestJson("/api/agent-studio/tool-runtimes", { method: "POST", body: JSON.stringify({
        idempotencyKey: `tool-runtime:${crypto.randomUUID()}`,
        expectedRevision: toolRuntimes?.revision ?? 0,
        profile: {
          toolId: tool.toolId,
          capabilityRegistryRevision: capabilities?.revision,
          adapterKind: runtimeDraft.adapterKind,
          ...(runtimeDraft.adapterKind === "mcp-stdio" ? { commandRef: tool.commandRef } : { endpointOrigin: runtimeDraft.endpointOrigin.trim() }),
          credentialSlotIds: runtimeDraft.credentialSlots.split(",").map((item) => item.trim()).filter(Boolean),
          operationAllowlist: runtimeDraft.operations.split(/[\n,]/u).map((item) => item.trim()).filter(Boolean),
          workspaceAccess: runtimeDraft.workspaceAccess,
          approvalPolicy: runtimeDraft.approvalPolicy,
          enabled: true,
        },
        updatedAt: new Date().toISOString(),
      }) });
      setNotice("Managed Tool runtime을 구성했습니다. credential과 probe를 확인하기 전에는 실행되지 않습니다.");
      await load();
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(undefined); }
  }

  async function saveToolCredential() {
    const current = toolRuntimes?.runtimes.find((item) => item.toolId === runtimeDraft.toolId);
    const slotId = runtimeDraft.credentialSlots.split(",").map((item) => item.trim()).filter(Boolean)[0];
    if (!current || !slotId || !runtimeDraft.credential) return;
    setBusy("tool-credential"); setError(undefined);
    try {
      await requestJson(`/api/agent-studio/tool-runtimes/credentials/${encodeURIComponent(current.toolId)}/${encodeURIComponent(slotId)}`, { method: "PUT", body: JSON.stringify({ credential: runtimeDraft.credential, expectedRegistryRevision: toolRuntimes?.credentialRegistryRevision ?? 0, configurationRevision: current.configurationRevision, requestedAt: new Date().toISOString(), operationId: crypto.randomUUID() }) });
      setRuntimeDraft((value) => ({ ...value, credential: "" }));
      setNotice("자격 증명을 OS 암호화 저장소에 교체했습니다. 원문은 다시 표시되지 않습니다.");
      await load();
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(undefined); }
  }

  async function transitionToolRuntime(action: "probe" | "activate") {
    const current = toolRuntimes?.runtimes.find((item) => item.toolId === runtimeDraft.toolId);
    if (!current) return;
    setBusy(`tool-${action}`); setError(undefined);
    try {
      await requestJson(`/api/agent-studio/tool-runtimes/${action}`, { method: "POST", body: JSON.stringify({ idempotencyKey: `tool-${action}:${crypto.randomUUID()}`, toolId: current.toolId, expectedRegistryRevision: toolRuntimes?.revision, expectedRuntimeRevision: current.runtimeRevision, timestamp: new Date().toISOString() }) });
      setNotice(action === "probe" ? "서버에서 연결을 점검했습니다. 성공한 runtime만 활성화할 수 있습니다." : "검증된 runtime을 Agent 호출 대상으로 활성화했습니다.");
      await load();
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(undefined); }
  }

  async function saveBrowserCredential() {
    if (!browserCredentialDraft.credential || !isExactHttpsOrigin(browserCredentialDraft.origin)) return;
    setBusy("browser-credential"); setError(undefined);
    try {
      await requestJson("/api/managed-browser/credentials", {
        method: "PUT",
        body: JSON.stringify(browserCredentialDraft),
      });
      setBrowserCredentialDraft((value) => ({ ...value, credential: "" }));
      setBrowserCredentialConfigured(true);
      setNotice("Agent package와 HTTPS origin에 묶인 로그인 cookie를 OS 암호화 저장소에 저장했습니다. 원문은 다시 표시되지 않습니다.");
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(undefined); }
  }

  async function deleteBrowserCredential() {
    setBusy("browser-credential-delete"); setError(undefined);
    try {
      await requestJson("/api/managed-browser/credentials", {
        method: "DELETE",
        body: JSON.stringify({
          packageDigestSha256: browserCredentialDraft.packageDigestSha256,
          origin: browserCredentialDraft.origin,
        }),
      });
      setBrowserCredentialDraft((value) => ({ ...value, credential: "" }));
      setBrowserCredentialConfigured(false);
      setNotice("이 Agent package의 Browser 로그인 연결을 제거했습니다.");
    } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(undefined); }
  }

  async function saveTeamTemplate() {
    const now = new Date().toISOString();
    setBusy("team-template");
    setError(undefined);
    try {
      const assignments = teamDraft.assignments.split(/[\n,]/u).map((item) => item.trim()).filter(Boolean).map((item) => {
        const [role, packageId, ...rest] = item.split("=").map((part) => part.trim());
        if (!role || !packageId || rest.length) throw new Error("역할 연결은 role=package.id 형식으로 입력하세요.");
        return { role, packageId };
      });
      const current = templates?.teams.find((item) => item.templateId === teamDraft.templateId);
      await requestJson("/api/agent-studio/templates/teams", {
        method: "POST",
        body: JSON.stringify({
          idempotencyKey: `agent-team-template:${crypto.randomUUID()}`,
          expectedRevision: templates?.revision ?? 0,
          template: {
            templateId: teamDraft.templateId,
            version: (current?.version ?? 0) + 1,
            displayName: teamDraft.displayName,
            assignments,
            createdAt: current?.createdAt ?? now,
            updatedAt: now,
          },
        }),
      });
      setProjectDraft((value) => ({ ...value, teamTemplateId: teamDraft.templateId }));
      setNotice("Agent 팀 템플릿을 저장했습니다.");
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  async function saveProjectTemplate() {
    const now = new Date().toISOString();
    setBusy("project-template");
    setError(undefined);
    try {
      const current = templates?.projects.find((item) => item.templateId === projectDraft.templateId);
      await requestJson("/api/agent-studio/templates/projects", {
        method: "POST",
        body: JSON.stringify({
          idempotencyKey: `agent-project-template:${crypto.randomUUID()}`,
          expectedRevision: templates?.revision ?? 0,
          template: {
            ...projectDraft,
            version: (current?.version ?? 0) + 1,
            createdAt: current?.createdAt ?? now,
            updatedAt: now,
          },
        }),
      });
      setNotice("Project 템플릿을 저장했습니다. 적용 시 평가를 통과한 package digest가 고정됩니다.");
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  async function applyProjectTemplate(templateId: string) {
    setBusy(`apply:${templateId}`);
    setError(undefined);
    try {
      const result = await requestJson<{ project: { name: string } }>("/api/agent-studio/templates/apply", {
        method: "POST",
        body: JSON.stringify({ projectTemplateId: templateId, projectName }),
      });
      setNotice(`'${result.project.name}' 프로젝트와 첫 대화를 만들었습니다. 설정을 닫으면 왼쪽 목록에 표시됩니다.`);
      onChanged?.();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <section className="settings-section agent-studio" aria-label="Agent Studio">
      <div className="agent-studio-hero">
        <div>
          <span className="settings-eyebrow">CUSTOM AGENT PLATFORM</span>
          <h3>Agent Studio</h3>
          <p>지침과 권한을 검토하고 immutable version으로 게시합니다. 게시만으로 실행 권한이 생기지 않습니다.</p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={loading ? "spinning" : undefined} aria-hidden="true" /> 새로고침
        </button>
      </div>

      {error && <div className="settings-inline-error" role="alert"><span>{error}</span></div>}
      {notice && <div className="agent-studio-notice" role="status"><CheckCircle2 aria-hidden="true" />{notice}</div>}

      <div className="agent-studio-grid">
        <form className="agent-studio-editor" onSubmit={(event) => { event.preventDefault(); void prepare(); }}>
          <div className="agent-studio-heading"><Bot aria-hidden="true" /><div><h4>새 version 작성</h4><p>Local package · secret/network 요청 없음</p></div></div>
          <label><span>Package ID</span><input value={draft.packageId} onChange={(event) => setDraft({ ...draft, packageId: event.target.value })} pattern="[a-z0-9][a-z0-9._:-]+" required /></label>
          <div className="agent-studio-split">
            <label><span>Version</span><input value={draft.version} onChange={(event) => setDraft({ ...draft, version: event.target.value })} required /></label>
            <label><span>역할</span><select value={draft.role} onChange={(event) => setDraft({ ...draft, role: event.target.value, webSearch: event.target.value === "researcher" ? draft.webSearch : false })}>{roles.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          </div>
          <label><span>표시 이름</span><input value={draft.displayName} onChange={(event) => setDraft({ ...draft, displayName: event.target.value })} required /></label>
          <label className="agent-studio-instructions"><span>Agent 지침</span><textarea value={draft.instructions} onChange={(event) => setDraft({ ...draft, instructions: event.target.value })} rows={8} required /></label>
          <div className="agent-studio-capabilities">
            <label><input type="checkbox" checked={draft.webSearch} disabled={draft.role !== "researcher"} onChange={(event) => setDraft({ ...draft, webSearch: event.target.checked, modelId: "", runtimeId: "", defaultReasoning: "auto" })} /> Web Search</label>
            <label><input type="checkbox" checked={draft.workspaceAccess === "read"} onChange={(event) => setDraft({ ...draft, workspaceAccess: event.target.checked ? "read" : "none" })} /> Workspace 읽기</label>
          </div>
          {capabilities?.tools.some((item) => item.enabled && item.toolId !== "web-search") && <fieldset className="agent-studio-tool-grants"><legend>Managed Tool 요청</legend>{capabilities.tools.filter((item) => item.enabled && item.toolId !== "web-search").map((tool) => <label key={tool.toolId}><input type="checkbox" checked={draft.managedTools.includes(tool.toolId)} onChange={(event) => setDraft((current) => ({ ...current, managedTools: event.target.checked ? [...new Set([...current.managedTools, tool.toolId])] : current.managedTools.filter((item) => item !== tool.toolId), modelId: "", runtimeId: "", defaultReasoning: "auto" }))} /><span>{tool.displayName}<small>{tool.toolId} · {tool.risk}</small></span></label>)}</fieldset>}
          <fieldset className="agent-studio-policy">
            <legend>실행 정책</legend>
            <label><span>모델 선택</span><select value={draft.selectionMode} onChange={(event) => setDraft({ ...draft, selectionMode: event.target.value as AgentStudioDraft["selectionMode"], modelId: "", runtimeId: "", defaultReasoning: "auto" })}><option value="auto">정책 자동 선택</option><option value="manual">등록 모델 고정</option></select></label>
            <label><span>모델</span><select value={draft.modelId} disabled={draft.selectionMode !== "manual"} required={draft.selectionMode === "manual"} onChange={(event) => { const model = verifiedModels.find((item) => item.id === event.target.value); setDraft({ ...draft, modelId: event.target.value, runtimeId: model?.runtimeProfileId ?? "", defaultReasoning: "auto" }); }}><option value="">모델 선택</option>{verifiedModels.map((item) => <option key={item.id} value={item.id}>{item.displayName} · {item.modelId}</option>)}</select></label>
            <label><span>Runtime 제한</span><select value={draft.runtimeId} disabled={draft.selectionMode === "manual" && Boolean(selectedModel?.runtimeProfileId)} onChange={(event) => setDraft({ ...draft, runtimeId: event.target.value })}><option value="">자동 / 제한 없음</option>{readyRuntimes.map((item) => <option key={item.id} value={item.id}>{item.displayName}</option>)}</select></label>
            <label><span>추론 강도</span><select value={draft.defaultReasoning} onChange={(event) => setDraft({ ...draft, defaultReasoning: event.target.value as ReasoningEffort })}>{reasoningOptions.map((item) => <option key={item} value={item}>{reasoningLabel(item)}</option>)}</select></label>
            <label><span>Fallback</span><select value={draft.fallbackPolicy} onChange={(event) => setDraft({ ...draft, fallbackPolicy: event.target.value as AgentStudioDraft["fallbackPolicy"] })}><option value="policy-routed">정책 라우팅</option><option value="same-provider">같은 공급자</option><option value="none">사용 안 함</option></select></label>
            <label><span>승인 정책</span><select value={draft.permissionPolicyId} onChange={(event) => setDraft({ ...draft, permissionPolicyId: event.target.value as AgentStudioDraft["permissionPolicyId"] })}><option value="policy:default:ask">승인 요청</option><option value="policy:default:auto-safe">나 대신 승인</option><option value="policy:default:full">전체 권한</option></select></label>
            <label><span>동시 작업</span><input type="number" min={1} max={8} value={draft.concurrency} onChange={(event) => setDraft({ ...draft, concurrency: Number(event.target.value) })} /></label>
            <label><span>제한 시간(분)</span><input type="number" min={1} max={1440} value={draft.timeoutMinutes} onChange={(event) => setDraft({ ...draft, timeoutMinutes: Number(event.target.value) })} /></label>
            <label><span>재시도</span><input type="number" min={0} max={5} value={draft.retryLimit} onChange={(event) => setDraft({ ...draft, retryLimit: Number(event.target.value) })} /></label>
            <label><span>예산(USD, 선택)</span><input type="number" min={0} step="0.01" placeholder="제한 없음" value={draft.budgetUsd} onChange={(event) => setDraft({ ...draft, budgetUsd: event.target.value })} /></label>
          </fieldset>
          <div className="agent-studio-actions">
            <span>{prepared ? `digest ${shortDigest(prepared.receipt.digestSha256)}` : "먼저 정책·파일 검사를 실행합니다."}</span>
            <button type="submit" disabled={Boolean(busy)}>{busy === "prepare" ? <LoaderCircle className="spinning" /> : <ShieldCheck />}검토 및 staging</button>
            <button type="button" className="primary" disabled={!prepared || Boolean(busy) || prepared.review.decision !== "staging-eligible" || (draft.selectionMode === "manual" && !draft.modelId)} onClick={() => void publish()}>{busy === "publish" ? <LoaderCircle className="spinning" /> : <PackageCheck />}후보 게시</button>
          </div>
        </form>

        <div className="agent-studio-catalog">
          <div className="agent-studio-heading"><PackageCheck aria-hidden="true" /><div><h4>게시된 package</h4><p>평가·default·rollback 상태</p></div></div>
          {loading ? (
            <div className="agent-studio-empty"><LoaderCircle className="spinning" />Catalog를 불러오는 중입니다.</div>
          ) : catalogs.length === 0 ? (
            <div className="agent-studio-empty"><Bot />아직 게시된 custom Agent가 없습니다.</div>
          ) : catalogs.map((catalog) => (
            <article key={catalog.packageId} className="agent-package-card">
              <header><div><strong>{catalog.packageId}</strong><small>catalog v{catalog.catalogVersion}</small></div><span>{catalog.defaultDigestSha256 ? "기본 version 있음" : "평가 대기"}</span></header>
              {catalog.versions.slice().reverse().map((version) => (
                <div className="agent-package-version" key={version.digestSha256}>
                  <ChevronRight aria-hidden="true" />
                  <div><strong>v{version.version}</strong><small>{shortDigest(version.digestSha256)} · {version.agentDefinitionId} r{version.agentDefinitionRevision}</small></div>
                  <span data-state={version.evaluation.status}>{evaluationLabel(version.evaluation.status)}</span>
                  <span>{version.digestSha256 === catalog.defaultDigestSha256 ? "기본" : version.status === "retired" ? "이전" : "후보"}</span>
                  <div className="agent-package-actions">
                    {version.evaluation.status === "pending" && (
                      <button type="button" disabled={Boolean(busy)} onClick={() => void evaluate(catalog, version.digestSha256)}>
                        {busy === `evaluate:${version.digestSha256}` ? <LoaderCircle className="spinning" /> : <ShieldCheck />} 모델 평가
                      </button>
                    )}
                    {version.evaluation.status === "passed" && version.digestSha256 !== catalog.defaultDigestSha256 && (
                      <button type="button" disabled={Boolean(busy)} onClick={() => void setDefault(catalog, version.digestSha256, version.status === "retired" ? "rollback" : "promote")}>
                        {busy === `default:${version.digestSha256}` ? <LoaderCircle className="spinning" /> : <PackageCheck />}{version.status === "retired" ? "롤백" : "기본으로 승격"}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </article>
          ))}
        </div>
      </div>

      <div className="agent-capability-grid">
        <section>
          <div className="agent-studio-heading"><ShieldCheck /><div><h4>신뢰 Publisher</h4><p>Ed25519 공개 키만 저장 · 개인 키 입력 금지</p></div></div>
          <div className="agent-capability-list">{capabilities?.publishers.map((item) => <span key={item.keyId}><strong>{item.displayName}</strong><small>{item.keyId} · {item.enabled ? "활성" : "비활성"}</small></span>) ?? null}</div>
          <div className="agent-capability-form"><input aria-label="Publisher key ID" placeholder="publisher-key:team" value={publisherDraft.keyId} onChange={(event) => setPublisherDraft({ ...publisherDraft, keyId: event.target.value })} /><input aria-label="Publisher 이름" placeholder="표시 이름" value={publisherDraft.displayName} onChange={(event) => setPublisherDraft({ ...publisherDraft, displayName: event.target.value })} /><input aria-label="Ed25519 공개 키" placeholder="32-byte public key (base64)" value={publisherDraft.publicKeyBase64} onChange={(event) => setPublisherDraft({ ...publisherDraft, publicKeyBase64: event.target.value })} /><button type="button" disabled={Boolean(busy)} onClick={() => void registerPublisher()}>공개 키 등록</button></div>
        </section>
        <section>
          <div className="agent-studio-heading"><PackageCheck /><div><h4>Tool / MCP Registry</h4><p>허용 ID와 서버 command reference만 등록</p></div></div>
          <div className="agent-capability-list">{capabilities?.tools.map((item) => <button type="button" key={item.toolId} onClick={() => setToolDraft({ toolId: item.toolId, displayName: item.displayName, transport: item.commandRef ? "stdio" : "http", commandRef: item.commandRef ?? "server-command:mcp:", endpointOrigin: item.networkOrigins[0] ?? "", risk: item.risk })}><strong>{item.displayName}</strong><small>{item.toolId} · {item.risk}</small></button>) ?? null}</div>
          <div className="agent-capability-form"><input aria-label="Tool ID" placeholder="mcp:docs" value={toolDraft.toolId} onChange={(event) => setToolDraft({ ...toolDraft, toolId: event.target.value })} /><input aria-label="Tool 이름" placeholder="표시 이름" value={toolDraft.displayName} onChange={(event) => setToolDraft({ ...toolDraft, displayName: event.target.value })} /><select aria-label="Tool 위험도" value={toolDraft.risk} onChange={(event) => setToolDraft({ ...toolDraft, risk: event.target.value as "R0" | "R1" | "R2" | "R3" })}><option value="R0">R0 · 읽기 전용</option><option value="R1">R1 · 제한된 영향</option><option value="R2">R2 · 매 실행 승인</option><option value="R3">R3 · 실행 불가</option></select><select aria-label="MCP transport" value={toolDraft.transport} onChange={(event) => setToolDraft({ ...toolDraft, transport: event.target.value as "stdio" | "http" })}><option value="stdio">서버 stdio</option><option value="http">고정 HTTPS origin</option></select>{toolDraft.transport === "stdio" ? <input aria-label="서버 command reference" placeholder="server-command:mcp:docs" value={toolDraft.commandRef} onChange={(event) => setToolDraft({ ...toolDraft, commandRef: event.target.value })} /> : <input aria-label="MCP HTTPS origin" type="url" placeholder="https://mcp.example" value={toolDraft.endpointOrigin} onChange={(event) => setToolDraft({ ...toolDraft, endpointOrigin: event.target.value })} />}<button type="button" disabled={Boolean(busy) || (toolDraft.transport === "http" ? !toolDraft.endpointOrigin.trim() : !toolDraft.commandRef.trim())} onClick={() => void registerTool()}>MCP 등록</button></div>
        </section>
      </div>

      <section className="agent-tool-runtime-panel" aria-labelledby="managed-tool-runtime-title">
        <div className="agent-studio-heading"><PlugZap aria-hidden="true" /><div><h4 id="managed-tool-runtime-title">Managed Tool Runtime</h4><p>등록 capability → OS credential → probe → 명시적 활성화</p></div></div>
        <div className="agent-tool-runtime-layout">
          <div className="agent-capability-list">
            {capabilities?.tools.map((tool) => {
              const runtime = toolRuntimes?.runtimes.find((item) => item.toolId === tool.toolId);
              return <button type="button" className={runtimeDraft.toolId === tool.toolId ? "selected" : undefined} key={tool.toolId} onClick={() => selectToolRuntime(tool.toolId)}><strong>{tool.displayName}</strong><small>{runtime ? `${runtime.stateCode} · operation ${runtime.operationAllowlist.length} · credential ${runtime.configuredCredentialSlotCount}/${runtime.credentialSlotCount}` : "runtime 미구성"}</small><em className={runtime?.dispatchReady ? "ready" : "blocked"}>{runtime?.dispatchReady ? "사용 가능" : "실행 차단"}</em></button>;
            })}
          </div>
          <div className="agent-capability-form">
            <select aria-label="Managed Tool" value={runtimeDraft.toolId} onChange={(event) => selectToolRuntime(event.target.value)}><option value="">Tool 선택</option>{capabilities?.tools.map((item) => <option key={item.toolId} value={item.toolId}>{item.displayName}</option>)}</select>
            <select aria-label="Tool adapter" value={runtimeDraft.adapterKind} onChange={(event) => setRuntimeDraft({ ...runtimeDraft, adapterKind: event.target.value as "mcp-stdio" | "mcp-http" })}><option value="mcp-stdio">MCP stdio</option><option value="mcp-http">MCP HTTPS</option></select>
            {runtimeDraft.adapterKind === "mcp-http" && <input aria-label="MCP HTTPS origin" placeholder="https://mcp.example" value={runtimeDraft.endpointOrigin} onChange={(event) => setRuntimeDraft({ ...runtimeDraft, endpointOrigin: event.target.value })} />}
            <input aria-label="Credential slot IDs" placeholder="credential-slot:bearer" value={runtimeDraft.credentialSlots} onChange={(event) => setRuntimeDraft({ ...runtimeDraft, credentialSlots: event.target.value })} />
            <input aria-label="허용 Tool operations" placeholder="docs.search, docs.read" value={runtimeDraft.operations} onChange={(event) => setRuntimeDraft({ ...runtimeDraft, operations: event.target.value })} />
            <div className="agent-tool-runtime-options"><select aria-label="Tool workspace access" value={runtimeDraft.workspaceAccess} onChange={(event) => setRuntimeDraft({ ...runtimeDraft, workspaceAccess: event.target.value as "none" | "read" })}><option value="none">Workspace 없음</option><option value="read">읽기 전용</option></select><select aria-label="Tool approval policy" value={runtimeDraft.approvalPolicy} onChange={(event) => setRuntimeDraft({ ...runtimeDraft, approvalPolicy: event.target.value as "always" | "risk-gated" })}><option value="risk-gated">위험 기반 승인</option><option value="always">항상 승인</option></select></div>
            <button type="button" disabled={Boolean(busy) || !runtimeDraft.toolId || !runtimeDraft.operations.trim()} onClick={() => void configureToolRuntime()}><PlugZap size={14} /> Runtime 저장</button>
            <div className="agent-tool-credential-row"><input aria-label="Tool credential 교체" type="password" autoComplete="new-password" placeholder="저장 후 다시 표시되지 않음" value={runtimeDraft.credential} onChange={(event) => setRuntimeDraft({ ...runtimeDraft, credential: event.target.value })} /><button type="button" disabled={Boolean(busy) || !runtimeDraft.credential} onClick={() => void saveToolCredential()}><KeyRound size={14} /> 저장</button></div>
            <div className="agent-tool-runtime-actions"><button type="button" disabled={Boolean(busy) || !toolRuntimes?.runtimes.some((item) => item.toolId === runtimeDraft.toolId)} onClick={() => void transitionToolRuntime("probe")}><RefreshCw size={14} /> Probe</button><button type="button" disabled={Boolean(busy) || toolRuntimes?.runtimes.find((item) => item.toolId === runtimeDraft.toolId)?.state !== "probed"} onClick={() => void transitionToolRuntime("activate")}><ShieldCheck size={14} /> 활성화</button></div>
            <small>operation은 서버가 허용한 정확한 이름만 실행됩니다. 브라우저는 command path나 credential 원문을 읽지 못하며, 등록된 실행 adapter가 없으면 probe에서 차단됩니다.</small>
          </div>
        </div>
      </section>

      <section className="agent-browser-credential-panel" aria-labelledby="managed-browser-credential-title">
        <div className="agent-studio-heading"><KeyRound aria-hidden="true" /><div><h4 id="managed-browser-credential-title">Managed Browser 로그인</h4><p>게시 package와 정확한 HTTPS origin에만 cookie 전달</p></div><span className={browserCredentialConfigured ? "configured" : "unconfigured"}>{browserCredentialConfigured === true ? "등록됨" : browserCredentialConfigured === false ? "미등록" : "대상 선택"}</span></div>
        <div className="agent-browser-credential-form">
          <label><span>Agent package version</span><select aria-label="Browser 로그인 Agent package" value={browserCredentialDraft.packageDigestSha256} onChange={(event) => { setBrowserCredentialConfigured(undefined); setBrowserCredentialDraft((value) => ({ ...value, packageDigestSha256: event.target.value, credential: "" })); }}><option value="">게시된 package 선택</option>{browserPackageVersions.map((item) => <option key={item.digestSha256} value={item.digestSha256}>{item.label}</option>)}</select></label>
          <label><span>허용 origin</span><input aria-label="Browser 로그인 HTTPS origin" type="url" placeholder="https://service.example" value={browserCredentialDraft.origin} onChange={(event) => { setBrowserCredentialConfigured(undefined); setBrowserCredentialDraft((value) => ({ ...value, origin: event.target.value, credential: "" })); }} /></label>
          <label><span>Cookie 이름</span><input aria-label="Browser 로그인 cookie 이름" autoComplete="off" placeholder="ari_session" value={browserCredentialDraft.cookieName} onChange={(event) => setBrowserCredentialDraft((value) => ({ ...value, cookieName: event.target.value }))} /></label>
          <label><span>Cookie 값</span><input aria-label="Browser 로그인 cookie 값" type="password" autoComplete="new-password" placeholder="저장 후 다시 표시되지 않음" value={browserCredentialDraft.credential} onChange={(event) => setBrowserCredentialDraft((value) => ({ ...value, credential: event.target.value }))} /></label>
          <div className="agent-browser-credential-actions"><button type="button" disabled={Boolean(busy) || !browserCredentialDraft.packageDigestSha256 || !isExactHttpsOrigin(browserCredentialDraft.origin) || !browserCredentialDraft.cookieName.trim() || !browserCredentialDraft.credential} onClick={() => void saveBrowserCredential()}><KeyRound size={14} /> 저장 또는 교체</button><button type="button" className="danger" disabled={Boolean(busy) || !browserCredentialConfigured} onClick={() => void deleteBrowserCredential()}>연결 제거</button></div>
        </div>
        <small>cookie는 Agent Host가 세션을 만들 때만 DPAPI로 복호화하며 HttpOnly·Secure·SameSite=Strict로 주입합니다. Browser RPC, 대화, artifact, 로그에는 원문을 싣지 않습니다.</small>
      </section>

      <div className="agent-template-grid">
        <section>
          <div className="agent-studio-heading"><Bot /><div><h4>Agent 팀 템플릿</h4><p>역할별로 평가·승격된 package를 연결</p></div></div>
          <div className="agent-capability-form">
            <input aria-label="팀 템플릿 ID" value={teamDraft.templateId} onChange={(event) => setTeamDraft({ ...teamDraft, templateId: event.target.value })} />
            <input aria-label="팀 템플릿 이름" value={teamDraft.displayName} onChange={(event) => setTeamDraft({ ...teamDraft, displayName: event.target.value })} />
            <textarea aria-label="역할별 package 연결" rows={3} value={teamDraft.assignments} onChange={(event) => setTeamDraft({ ...teamDraft, assignments: event.target.value })} />
            <button type="button" disabled={Boolean(busy)} onClick={() => void saveTeamTemplate()}>팀 저장</button>
          </div>
          <div className="agent-capability-list">{templates?.teams.map((item) => <button type="button" key={item.templateId} onClick={() => setTeamDraft({ templateId: item.templateId, displayName: item.displayName, assignments: item.assignments.map((assignment) => `${assignment.role}=${assignment.packageId}`).join("\n") })}><strong>{item.displayName}</strong><small>{item.templateId} · v{item.version} · {item.assignments.length} roles</small></button>) ?? null}</div>
        </section>
        <section>
          <div className="agent-studio-heading"><PackageCheck /><div><h4>Project 템플릿</h4><p>팀·모드·workspace 정책을 한 번에 적용</p></div></div>
          <div className="agent-capability-form">
            <input aria-label="프로젝트 템플릿 ID" value={projectDraft.templateId} onChange={(event) => setProjectDraft({ ...projectDraft, templateId: event.target.value })} />
            <input aria-label="프로젝트 템플릿 이름" value={projectDraft.displayName} onChange={(event) => setProjectDraft({ ...projectDraft, displayName: event.target.value })} />
            <select aria-label="Agent 팀" value={projectDraft.teamTemplateId} onChange={(event) => setProjectDraft({ ...projectDraft, teamTemplateId: event.target.value })}><option value="">팀 선택</option>{templates?.teams.map((item) => <option key={item.templateId} value={item.templateId}>{item.displayName}</option>)}</select>
            <textarea aria-label="프로젝트 지침" rows={3} value={projectDraft.instructions} onChange={(event) => setProjectDraft({ ...projectDraft, instructions: event.target.value })} />
            <div className="agent-template-options"><select aria-label="기본 대화 모드" value={projectDraft.defaultMode} onChange={(event) => setProjectDraft({ ...projectDraft, defaultMode: event.target.value as "chat" | "work" })}><option value="work">Work</option><option value="chat">Chat</option></select><select aria-label="민감도" value={projectDraft.sensitivity} onChange={(event) => setProjectDraft({ ...projectDraft, sensitivity: event.target.value as typeof projectDraft.sensitivity })}><option value="public">Public</option><option value="internal">Internal</option><option value="confidential">Confidential</option></select><label><input type="checkbox" checked={projectDraft.managedWorkspace} onChange={(event) => setProjectDraft({ ...projectDraft, managedWorkspace: event.target.checked })} />관리 workspace</label></div>
            <button type="button" disabled={Boolean(busy) || !projectDraft.teamTemplateId} onClick={() => void saveProjectTemplate()}>Project 템플릿 저장</button>
          </div>
          <div className="agent-template-apply"><input aria-label="새 프로젝트 이름" value={projectName} onChange={(event) => setProjectName(event.target.value)} />{templates?.projects.map((item) => <button type="button" key={item.templateId} disabled={Boolean(busy) || !projectName.trim()} onClick={() => void applyProjectTemplate(item.templateId)}>{busy === `apply:${item.templateId}` ? <LoaderCircle className="spinning" /> : <ChevronRight />}{item.displayName}으로 만들기</button>)}</div>
        </section>
      </div>
    </section>
  );
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body as T;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Agent Studio 요청을 완료하지 못했습니다.";
}

function shortDigest(value: string): string {
  return `${value.slice(0, 8)}…${value.slice(-6)}`;
}

function isExactHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value && url.username === "" && url.password === "" && url.pathname === "/";
  } catch {
    return false;
  }
}

function evaluationLabel(value: "pending" | "passed" | "failed"): string {
  return value === "passed" ? "평가 통과" : value === "failed" ? "평가 실패" : "평가 필요";
}

function reasoningLabel(value: ReasoningEffort): string {
  return {
    auto: "자동",
    minimal: "최소",
    low: "낮음",
    medium: "보통",
    high: "높음",
    xhigh: "매우 높음",
    max: "최대",
    ultra: "울트라",
  }[value];
}
