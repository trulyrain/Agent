"use client";

import { useMemo, useState } from "react";

import type { AgentDefinition, ModelProfile, RuntimeProfile } from "@/core/registry";
import type { PublicProviderConnection, PublicRegistrySnapshot } from "@/server/registry/public";

type Collection = "providers" | "models" | "runtimes" | "agents";
type RegistryTab = Collection;
type SetMessage = (message: string) => void;

const tabLabels: Record<RegistryTab, string> = {
  providers: "Providers",
  models: "Models",
  runtimes: "Runtimes",
  agents: "Agents",
};

const roleOptions = ["main", "planner", "researcher", "coder", "analyst", "verifier", "synthesizer", "custom"] as const;

async function requestRegistry(url: string, init: RequestInit): Promise<PublicRegistrySnapshot> {
  const response = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...init.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body.registry as PublicRegistrySnapshot;
}

function ownerLabel(model: ModelProfile, registry: PublicRegistrySnapshot) {
  if (model.providerConnectionId) {
    return registry.providerConnections.find((item) => item.id === model.providerConnectionId)?.displayName ?? "Unknown provider";
  }
  return registry.runtimeProfiles.find((item) => item.id === model.runtimeProfileId)?.displayName ?? "Unknown runtime";
}

export function RegistrySettings({
  registry,
  onRegistry,
  onMessage,
  onDiagnose,
}: {
  registry: PublicRegistrySnapshot;
  onRegistry: (registry: PublicRegistrySnapshot) => void;
  onMessage: SetMessage;
  onDiagnose: () => Promise<void>;
}) {
  const [tab, setTab] = useState<RegistryTab>("providers");
  const [busy, setBusy] = useState<string>();
  const [providerDraft, setProviderDraft] = useState({ displayName: "", kind: "openai-compatible", baseUrl: "http://127.0.0.1:8000" });
  const [modelDraft, setModelDraft] = useState({ displayName: "", ownerType: "provider", ownerId: "", modelId: "", reasoningEfforts: "" });
  const [runtimeDraft, setRuntimeDraft] = useState({ displayName: "", role: "custom" });
  const [agentDraft, setAgentDraft] = useState({ displayName: "", role: "custom", runtimeId: "", modelId: "", reasoning: "auto" });
  const owners = useMemo(() => [
    ...registry.providerConnections.map((item) => ({ id: item.id, type: "provider", label: `Provider · ${item.displayName}` })),
    ...registry.runtimeProfiles.map((item) => ({ id: item.id, type: "runtime", label: `Runtime · ${item.displayName}` })),
  ], [registry]);

  async function mutate(collection: Collection, method: "POST" | "PATCH" | "DELETE", id: string | undefined, body?: unknown) {
    const key = `${method}:${collection}:${id ?? "new"}`;
    setBusy(key);
    try {
      const next = await requestRegistry(`/api/registry/${collection}${id ? `/${encodeURIComponent(id)}` : ""}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      onRegistry(next);
      onMessage("Registry 변경을 서버에 저장했습니다.");
    } catch (error) {
      onMessage(error instanceof Error ? error.message : "Registry 변경을 저장하지 못했습니다.");
      throw error;
    } finally {
      setBusy(undefined);
    }
  }

  async function toggle(collection: Collection, item: { id: string; enabled: boolean }) {
    await mutate(collection, "PATCH", item.id, { enabled: !item.enabled });
  }

  async function rename(collection: Collection, item: { id: string; displayName: string }) {
    const displayName = window.prompt("새 표시 이름", item.displayName)?.trim();
    if (!displayName || displayName === item.displayName) return;
    await mutate(collection, "PATCH", item.id, { displayName });
  }

  async function remove(collection: Collection, item: { id: string; displayName: string }) {
    if (!window.confirm(`${item.displayName} 항목을 비활성화하고 Registry에서 삭제 상태로 표시할까요?`)) return;
    await mutate(collection, "DELETE", item.id);
  }

  return <section className="settings-card registry-settings" aria-labelledby="registry-settings-title">
    <div className="registry-heading">
      <div><h2 id="registry-settings-title">Agent Registry</h2><p>서버가 Provider, Model, Runtime, Agent 정의와 버전을 관리합니다.</p></div>
      <button type="button" onClick={() => void onDiagnose()} disabled={Boolean(busy)}>연결 점검</button>
    </div>
    <div className="registry-tabs" role="tablist" aria-label="Agent Registry 종류">
      {(Object.keys(tabLabels) as RegistryTab[]).map((item) => <button type="button" role="tab" aria-selected={tab === item} className={tab === item ? "selected" : ""} key={item} onClick={() => setTab(item)}>{tabLabels[item]}</button>)}
    </div>

    {tab === "providers" && <div className="registry-panel" role="tabpanel">
      <p className="settings-note">자격 증명은 서버 환경/Secret Provider에만 존재하며 이 화면에서는 구성 여부만 표시됩니다.</p>
      <div className="registry-list">{registry.providerConnections.map((item) => <ProviderRow key={item.id} item={item} busy={busy} onToggle={() => void toggle("providers", item)} onRename={() => void rename("providers", item)} onDelete={() => void remove("providers", item)} />)}</div>
      <div className="registry-create" aria-label="Provider 추가">
        <h3>Provider 추가</h3>
        <label>이름<input value={providerDraft.displayName} onChange={(event) => setProviderDraft({ ...providerDraft, displayName: event.target.value })} /></label>
        <label>종류<select value={providerDraft.kind} onChange={(event) => setProviderDraft({ ...providerDraft, kind: event.target.value })}><option value="openai-compatible">OpenAI compatible</option><option value="openai-api">OpenAI API</option><option value="gemini-api">Gemini API</option><option value="anthropic-api">Anthropic API</option></select></label>
        <label>서버 URL<input type="url" value={providerDraft.baseUrl} onChange={(event) => setProviderDraft({ ...providerDraft, baseUrl: event.target.value })} /></label>
        <button type="button" disabled={!providerDraft.displayName.trim() || !providerDraft.baseUrl.trim() || Boolean(busy)} onClick={() => void mutate("providers", "POST", undefined, { ...providerDraft, enabled: false, networkPolicy: providerDraft.baseUrl.startsWith("http://127.0.0.1") || providerDraft.baseUrl.startsWith("http://localhost") ? "local-only" : "fixed-origin", discovery: "configured" }).then(() => setProviderDraft({ ...providerDraft, displayName: "" }))}>비활성 상태로 추가</button>
      </div>
    </div>}

    {tab === "models" && <div className="registry-panel" role="tabpanel">
      <div className="registry-list">{registry.modelProfiles.map((item) => <RegistryRow key={item.id} title={item.displayName} subtitle={`${ownerLabel(item, registry)} · ${item.modelId}`} metadata={`${item.availability} · 추론 ${item.reasoningEfforts.length ? item.reasoningEfforts.join(", ") : "해당 없음"}`} item={item} busy={busy} collection="models" onToggle={() => void toggle("models", item)} onRename={() => void rename("models", item)} onDelete={() => void remove("models", item)} />)}</div>
      <div className="registry-create" aria-label="Model 추가"><h3>Model 추가</h3>
        <label>이름<input value={modelDraft.displayName} placeholder="비우면 model ID 사용" onChange={(event) => setModelDraft({ ...modelDraft, displayName: event.target.value })} /></label>
        <label>소유자<select value={`${modelDraft.ownerType}:${modelDraft.ownerId}`} onChange={(event) => { const owner = owners.find((item) => `${item.type}:${item.id}` === event.target.value); setModelDraft({ ...modelDraft, ownerType: owner?.type ?? "provider", ownerId: owner?.id ?? "" }); }}><option value="provider:">선택</option>{owners.map((item) => <option key={`${item.type}:${item.id}`} value={`${item.type}:${item.id}`}>{item.label}</option>)}</select></label>
        <label>Model ID<input value={modelDraft.modelId} onChange={(event) => setModelDraft({ ...modelDraft, modelId: event.target.value })} /></label>
        <label>추론 강도<input value={modelDraft.reasoningEfforts} placeholder="low, medium, high" onChange={(event) => setModelDraft({ ...modelDraft, reasoningEfforts: event.target.value })} /></label>
        <button type="button" disabled={!modelDraft.ownerId || !modelDraft.modelId.trim() || Boolean(busy)} onClick={() => void mutate("models", "POST", undefined, { displayName: modelDraft.displayName.trim() || undefined, ownerType: modelDraft.ownerType, ownerId: modelDraft.ownerId, modelId: modelDraft.modelId.trim(), enabled: false, capabilities: ["chat"], reasoningEfforts: modelDraft.reasoningEfforts.split(",").map((value) => value.trim()).filter(Boolean) }).then(() => setModelDraft({ ...modelDraft, displayName: "", modelId: "", reasoningEfforts: "" }))}>비활성 상태로 추가</button>
      </div>
    </div>}

    {tab === "runtimes" && <div className="registry-panel" role="tabpanel">
      <p className="settings-note">Codex, Gemini, Claude Code, Antigravity CLI는 서버에서 독립 진단합니다. 사용자 Runtime의 명령 실행 연결은 AC-02에서 활성화됩니다.</p>
      <div className="registry-list">{registry.runtimeProfiles.map((item) => <RegistryRow key={item.id} title={item.displayName} subtitle={`${item.kind} · ${item.version ?? "version unknown"}`} metadata={`${item.availability} · ${item.workspaceMode}`} item={item} busy={busy} collection="runtimes" onToggle={() => void toggle("runtimes", item)} onRename={() => void rename("runtimes", item)} onDelete={() => void remove("runtimes", item)} />)}</div>
      <div className="registry-create" aria-label="Runtime 정의 추가"><h3>Runtime 정의 추가</h3>
        <label>이름<input value={runtimeDraft.displayName} onChange={(event) => setRuntimeDraft({ ...runtimeDraft, displayName: event.target.value })} /></label>
        <label>역할<select value={runtimeDraft.role} onChange={(event) => setRuntimeDraft({ ...runtimeDraft, role: event.target.value })}>{roleOptions.map((role) => <option key={role} value={role}>{role}</option>)}</select></label>
        <button type="button" disabled={!runtimeDraft.displayName.trim() || Boolean(busy)} onClick={() => void mutate("runtimes", "POST", undefined, { displayName: runtimeDraft.displayName.trim(), enabled: false, supportedRoles: [runtimeDraft.role], capabilities: ["chat"], workspaceMode: "none", inputProtocol: "argv", outputProtocol: "text" }).then(() => setRuntimeDraft({ ...runtimeDraft, displayName: "" }))}>실행 비활성 상태로 추가</button>
      </div>
    </div>}

    {tab === "agents" && <div className="registry-panel" role="tabpanel">
      <p className="settings-note">Agent 수정은 기존 버전을 보존하고 새 revision을 만듭니다. 사용자 Agent의 다중 실행은 AC-02 범위입니다.</p>
      <div className="registry-list">{registry.agentDefinitions.filter((item) => item.isCurrent).map((item) => <RegistryRow key={item.id} title={item.displayName} subtitle={`${item.roles.join(", ")} · revision ${item.revision}`} metadata={`${item.workspaceAccess} · ${item.defaultReasoning}`} item={item} busy={busy} collection="agents" onToggle={() => void toggle("agents", item)} onRename={() => void rename("agents", item)} onDelete={() => void remove("agents", item)} />)}</div>
      <div className="registry-create" aria-label="Agent 추가"><h3>Agent 추가</h3>
        <label>이름<input value={agentDraft.displayName} onChange={(event) => setAgentDraft({ ...agentDraft, displayName: event.target.value })} /></label>
        <label>역할<select value={agentDraft.role} onChange={(event) => setAgentDraft({ ...agentDraft, role: event.target.value })}>{roleOptions.map((role) => <option key={role} value={role}>{role}</option>)}</select></label>
        <label>Runtime<select value={agentDraft.runtimeId} onChange={(event) => setAgentDraft({ ...agentDraft, runtimeId: event.target.value })}><option value="">정책 라우팅</option>{registry.runtimeProfiles.filter((item) => item.enabled).map((item) => <option key={item.id} value={item.id}>{item.displayName}</option>)}</select></label>
        <label>Model<select value={agentDraft.modelId} onChange={(event) => setAgentDraft({ ...agentDraft, modelId: event.target.value })}><option value="">정책 라우팅</option>{registry.modelProfiles.filter((item) => item.enabled).map((item) => <option key={item.id} value={item.id}>{item.displayName}</option>)}</select></label>
        <label>기본 추론<select value={agentDraft.reasoning} onChange={(event) => setAgentDraft({ ...agentDraft, reasoning: event.target.value })}>{Object.entries({ auto: "자동", low: "낮음", medium: "보통", high: "높음", xhigh: "매우 높음", max: "최대", ultra: "울트라" }).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <button type="button" disabled={!agentDraft.displayName.trim() || Boolean(busy)} onClick={() => void mutate("agents", "POST", undefined, { displayName: agentDraft.displayName.trim(), roles: [agentDraft.role], enabled: false, allowedRuntimeIds: agentDraft.runtimeId ? [agentDraft.runtimeId] : [], allowedModelIds: agentDraft.modelId ? [agentDraft.modelId] : [], requiredCapabilities: ["chat"], fallbackPolicy: "policy-routed", defaultReasoning: agentDraft.reasoning, permissionPolicyId: "policy:default:ask", workspaceAccess: "read", concurrency: 1, timeoutMs: 600000, retryLimit: 1 }).then(() => setAgentDraft({ ...agentDraft, displayName: "" }))}>비활성 상태로 추가</button>
      </div>
    </div>}
  </section>;
}

function ProviderRow({ item, busy, onToggle, onRename, onDelete }: { item: PublicProviderConnection; busy?: string; onToggle: () => void; onRename: () => void; onDelete: () => void }) {
  return <RegistryRow title={item.displayName} subtitle={`${item.kind} · ${item.origin ?? "origin not configured"}`} metadata={`${item.health} · credential ${item.secretConfigured ? "configured" : "not configured"}`} item={item} busy={busy} collection="providers" onToggle={onToggle} onRename={onRename} onDelete={onDelete} />;
}

function RegistryRow({ title, subtitle, metadata, item, busy, collection, onToggle, onRename, onDelete }: { title: string; subtitle: string; metadata: string; item: { id: string; enabled: boolean; managedBy: string }; busy?: string; collection: Collection; onToggle: () => void; onRename: () => void; onDelete: () => void }) {
  const isBusy = busy?.includes(`${collection}:${item.id}`) ?? false;
  return <article className="registry-row">
    <div><strong>{title}</strong><span>{subtitle}</span><small>{metadata} · {item.managedBy}</small></div>
    <div className="registry-actions">
      <button type="button" disabled={isBusy} aria-label={`${title} ${item.enabled ? "비활성화" : "활성화"}`} onClick={onToggle}>{item.enabled ? "사용 중" : "꺼짐"}</button>
      {item.managedBy === "user" && <><button type="button" disabled={isBusy} onClick={onRename}>수정</button><button type="button" disabled={isBusy} onClick={onDelete}>삭제</button></>}
    </div>
  </article>;
}
