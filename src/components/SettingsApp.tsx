"use client";

import Link from "next/link";
import { FormEvent, useEffect, useState } from "react";

import type { PublicRegistrySnapshot } from "@/server/registry/public";
import { RegistrySettings } from "./RegistrySettings";

type Settings = {
  theme: "system" | "light" | "dark";
  language: "ko-KR" | "en-US";
  timezone: string;
  accessibility: { reducedMotion: boolean; highContrast: boolean; fontScale: "normal" | "large" | "larger" };
  routing: { profile: "auto" | "local-first" | "fast" | "deep"; localOnly: boolean };
  usage: { monthlyCostWarningUsd: number };
  dataControls: { temporaryChatRetentionHours: number };
  localTools?: { systemInfo: "ask" | "auto" | "full" | "deny" };
  modelSelection?: { providerId?: string; model?: string; reasoningEffort?: ReasoningEffort };
};
type ReasoningEffort = "auto" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
type Provider = { id: string; label: string; configured: boolean; available?: boolean; ready?: boolean; status: string; model?: string; models?: string[]; detail?: string; reasoningEfforts?: Record<string, ReasoningEffort[]> };
type Diagnostics = {
  storage: { data: string; workspaces: string; schemaVersion: number };
  security: { loopbackOnly: boolean; browserCredentials: boolean; demoMode: boolean };
  app: { version: string; persistence: string };
};
type ImportPreview = {
  scope: "project" | "thread";
  projectName: string;
  counts: { projects: number; threads: number; messages: number; runs: number; runTasks: number; runEvents: number };
  remapsIds: true;
};
const reasoningEffortLabels: Record<ReasoningEffort, string> = { auto: "자동", minimal: "최소", low: "낮음", medium: "보통", high: "높음", xhigh: "매우 높음", max: "최대", ultra: "울트라" };

const disabledTabs = [
  ["Agents & Tools", "Phase 3: tools and connectors are not enabled yet."],
  ["Personalization & Memory", "Phase 5: memory policy is not implemented yet."],
  ["Apps & Plugins", "Phase 3: app and plugin controls are not enabled yet."],
  ["Notifications", "Phase 4: notifications are not implemented yet."],
] as const;

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body as T;
}

export function SettingsApp({ embedded = false, onSaved }: { embedded?: boolean; onSaved?: () => void } = {}) {
  const [settings, setSettings] = useState<Settings>();
  const [providers, setProviders] = useState<Provider[]>([]);
  const [registry, setRegistry] = useState<PublicRegistrySnapshot>();
  const [message, setMessage] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [diagnostics, setDiagnostics] = useState<Diagnostics>();
  const [importSession, setImportSession] = useState<{ token: string; preview: ImportPreview }>();
  const [importing, setImporting] = useState(false);

  const load = async () => {
    try {
      const next = await requestJson<{ settings: Settings; providers: Provider[]; registry: PublicRegistrySnapshot; diagnostics: Diagnostics }>("/api/settings", { cache: "no-store" });
      setSettings(next.settings);
      setProviders(next.providers);
      setRegistry(next.registry);
      setDiagnostics(next.diagnostics);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "설정을 불러오지 못했습니다.");
    }
  };
  useEffect(() => { queueMicrotask(() => void load()); }, []);
  useEffect(() => {
    if (!settings) return;
    document.documentElement.dataset.theme = settings.theme;
    document.documentElement.dataset.fontScale = settings.accessibility.fontScale;
    document.documentElement.dataset.highContrast = String(settings.accessibility.highContrast);
    document.documentElement.dataset.reducedMotion = String(settings.accessibility.reducedMotion);
    document.documentElement.lang = settings.language;
  }, [settings]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings) return;
    setSaving(true);
    try {
      const result = await requestJson<{ settings: Settings }>("/api/settings", { method: "PATCH", body: JSON.stringify(settings) });
      setSettings(result.settings);
      setMessage("설정을 저장했습니다. 다시 시작해도 유지됩니다.");
      onSaved?.();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "저장하지 못했습니다.");
    } finally { setSaving(false); }
  }

  async function diagnose() {
    try {
      const result = await requestJson<{ providers: Provider[]; registry: PublicRegistrySnapshot; runtimes: Array<{ availability: string }> }>("/api/providers/diagnostics", { method: "POST", body: "{}" });
      setProviders(result.providers);
      setRegistry(result.registry);
      const unavailable = result.runtimes.filter((item) => item.availability === "unavailable").length;
      setMessage(unavailable ? `연결 점검을 완료했습니다. Runtime ${unavailable}개는 사용할 수 없습니다.` : "공급자와 Runtime 연결 점검을 완료했습니다.");
      onSaved?.();
    } catch (error) { setMessage(error instanceof Error ? error.message : "점검하지 못했습니다."); }
  }

  async function previewImport(file?: File) {
    if (!file) return;
    setImporting(true);
    setImportSession(undefined);
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const rawBundle = parsed && typeof parsed === "object" && "bundle" in parsed
        ? (parsed as { bundle: unknown }).bundle
        : parsed;
      const result = await requestJson<{ token: string; preview: ImportPreview }>("/api/data/import/preview", {
        method: "POST",
        body: JSON.stringify({ bundle: rawBundle }),
      });
      setImportSession(result);
      setMessage("가져오기 파일을 검증했습니다. 아래 변경을 확인한 뒤 승인하세요.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "가져오기 파일을 검증하지 못했습니다.");
    } finally {
      setImporting(false);
    }
  }

  async function commitImport() {
    if (!importSession) return;
    setImporting(true);
    try {
      await requestJson("/api/data/import/commit", {
        method: "POST",
        body: JSON.stringify({ token: importSession.token }),
      });
      setImportSession(undefined);
      setMessage("가져오기를 완료했습니다. 모든 ID는 새 값으로 안전하게 remap되었습니다.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "가져오기를 완료하지 못했습니다.");
    } finally {
      setImporting(false);
    }
  }
  const selectableProviders = providers.filter((provider) => provider.configured && (provider.available ?? provider.ready ?? provider.status === "ready") && provider.model);
  const selectedProvider = selectableProviders.find((provider) => provider.id === settings?.modelSelection?.providerId) ?? selectableProviders[0];
  const selectableModels = selectedProvider ? [...new Set([...(selectedProvider.models ?? []), selectedProvider.model].filter(Boolean))] : [];
  const selectedModel = settings?.modelSelection?.model && selectableModels.includes(settings.modelSelection.model) ? settings.modelSelection.model : selectedProvider?.model;
  const reasoningOptions = selectedProvider && selectedModel ? selectedProvider.reasoningEfforts?.[selectedModel] ?? [] : [];
  const selectedReasoningEffort = reasoningOptions.includes(settings?.modelSelection?.reasoningEffort ?? "auto") ? settings?.modelSelection?.reasoningEffort ?? "auto" : "auto";
  if (!settings) return <main className={`settings-page ${embedded ? "embedded" : ""}`}><p>설정을 준비하고 있습니다…</p></main>;
  return <main className={`settings-page ${embedded ? "embedded" : ""}`}>
    <header><div>{!embedded && <Link href="/">← Ari</Link>}<h1>설정</h1><p>자격 증명은 이 화면에 표시하거나 저장하지 않습니다.</p></div></header>
    <form onSubmit={save} className="settings-layout">
      <section className="settings-card"><h2>General & Accessibility</h2>
        <label>테마<select value={settings.theme} onChange={(e) => setSettings({ ...settings, theme: e.target.value as Settings["theme"] })}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
        <label>언어<select value="ko-KR" onChange={(e) => setSettings({ ...settings, language: e.target.value as Settings["language"] })}><option value="ko-KR">한국어</option></select></label>
        <p className="settings-note">Phase 1에서 완전히 지원하는 UI 언어는 한국어입니다.</p>
        <label>IANA timezone<input value={settings.timezone} onChange={(e) => setSettings({ ...settings, timezone: e.target.value })} placeholder="Asia/Seoul" /></label>
        <label>글자 크기<select value={settings.accessibility.fontScale} onChange={(e) => setSettings({ ...settings, accessibility: { ...settings.accessibility, fontScale: e.target.value as Settings["accessibility"]["fontScale"] } })}><option value="normal">기본</option><option value="large">크게</option><option value="larger">더 크게</option></select></label>
        <label><input type="checkbox" checked={settings.accessibility.reducedMotion} onChange={(e) => setSettings({ ...settings, accessibility: { ...settings.accessibility, reducedMotion: e.target.checked } })} /> 동작 줄이기</label>
        <label><input type="checkbox" checked={settings.accessibility.highContrast} onChange={(e) => setSettings({ ...settings, accessibility: { ...settings.accessibility, highContrast: e.target.checked } })} /> 고대비</label>
      </section>
      <section className="settings-card"><h2>Routing & Privacy</h2>
        <label>라우팅 프로필<select value={settings.routing.profile} onChange={(e) => setSettings({ ...settings, routing: { ...settings.routing, profile: e.target.value as Settings["routing"]["profile"] } })}><option value="auto">Auto</option><option value="local-first">Local-first</option><option value="fast">Fast</option><option value="deep">Deep</option></select></label>
        <label><input type="checkbox" checked={settings.routing.localOnly} onChange={(e) => setSettings({ ...settings, routing: { ...settings.routing, localOnly: e.target.checked } })} /> local-only: cloud fallback 차단</label>
        <label>월 비용 경고(USD)<input type="number" min="0" step="0.01" value={settings.usage.monthlyCostWarningUsd} onChange={(e) => setSettings({ ...settings, usage: { monthlyCostWarningUsd: Number(e.target.value) } })} /></label>
        <p className="settings-note">이 값은 경고 기준입니다. Phase 7의 hard stop은 아직 구현되지 않았습니다.</p>
      </section>
      <section className="settings-card"><h2>기본 채팅 모델</h2>
        {selectedProvider ? <><label>채팅 Provider<select value={settings.modelSelection?.providerId ?? selectedProvider.id} onChange={(e) => { const provider = selectableProviders.find((item) => item.id === e.target.value); const model = provider?.model; const options = provider && model ? provider.reasoningEfforts?.[model] ?? [] : []; const previous = settings.modelSelection?.reasoningEffort; const effort = previous && previous !== "auto" && options.includes(previous) ? previous : options.includes("medium") ? "medium" : "auto"; setSettings({ ...settings, modelSelection: { providerId: provider?.id, model, reasoningEffort: effort } }); }}><>{selectableProviders.map((provider) => <option key={provider.id} value={provider.id}>{provider.label}</option>)}</></select></label>
        <label>채팅 모델<select value={selectedModel ?? selectedProvider.model} onChange={(e) => { const model = e.target.value; const options = selectedProvider.reasoningEfforts?.[model] ?? []; const previous = settings.modelSelection?.reasoningEffort; const effort = previous && previous !== "auto" && options.includes(previous) ? previous : options.includes("medium") ? "medium" : "auto"; setSettings({ ...settings, modelSelection: { providerId: selectedProvider.id, model, reasoningEffort: effort } }); }}>{selectableModels.map((model) => <option key={model} value={model}>{model}</option>)}</select></label>
        {reasoningOptions.length > 0 && <label>추론 강도<select value={selectedReasoningEffort} onChange={(e) => setSettings({ ...settings, modelSelection: { providerId: selectedProvider.id, model: selectedModel, reasoningEffort: e.target.value as ReasoningEffort } })}><option value="auto">자동 (Runtime 기본값)</option>{reasoningOptions.map((effort) => <option key={effort} value={effort}>{reasoningEffortLabels[effort]}</option>)}</select></label>}</> : <p className="settings-note">진단에 성공하고 활성화된 채팅 모델이 없습니다. 아래 Registry에서 서버 연결을 확인하세요.</p>}
        <p className="settings-note">선택값은 새 Chat과 Work 요청의 기본값입니다. 실제 Run에는 해석된 Agent·Runtime·Model revision과 추론 강도가 snapshot으로 저장됩니다.</p>
      </section>
      {registry && <RegistrySettings registry={registry} onRegistry={setRegistry} onMessage={setMessage} onDiagnose={diagnose} />}
      <section className="settings-card"><h2>Data Controls</h2><label>Temporary Chat 보존 시간<input type="number" min="0" max="8760" value={settings.dataControls.temporaryChatRetentionHours} onChange={(e) => setSettings({ ...settings, dataControls: { temporaryChatRetentionHours: Number(e.target.value) } })} /> 시간</label><p className="settings-note">Temporary Chat은 일반 기록·검색·내보내기에서 제외되며 닫거나 만료되면 내용이 삭제됩니다. 집계 사용량은 식별자 없이 유지됩니다.</p>
        <label className="import-picker">Ari JSON 가져오기<input type="file" accept="application/json,.json" disabled={importing} onChange={(event) => { void previewImport(event.target.files?.[0]); event.currentTarget.value = ""; }} /></label>
        <p className="settings-note">Project/Thread 내보내기는 메인 화면의 각 항목 메뉴에서 JSON 또는 Markdown으로 실행할 수 있습니다. 가져오기는 검증·미리보기 단계에서 데이터를 쓰지 않습니다.</p>
        {importSession && <div className="import-preview" role="status"><strong>{importSession.preview.projectName}</strong><span>{importSession.preview.scope === "project" ? "Project" : "Thread"} 가져오기</span><dl><div><dt>대화</dt><dd>{importSession.preview.counts.threads}</dd></div><div><dt>메시지</dt><dd>{importSession.preview.counts.messages}</dd></div><div><dt>Work</dt><dd>{importSession.preview.counts.runs}</dd></div></dl><p>충돌을 피하기 위해 Project, Thread, Run과 Task ID를 모두 새 값으로 remap합니다.</p><div><button type="button" onClick={() => setImportSession(undefined)} disabled={importing}>취소</button><button type="button" onClick={() => void commitImport()} disabled={importing}>{importing ? "가져오는 중…" : "검증된 변경 승인"}</button></div></div>}
      </section>
      <section className="settings-card"><h2>Usage & Budgets</h2><p className="settings-note">사용량은 메인 화면의 실행 패널에서 Provider별로 확인할 수 있습니다.</p></section>
      <section className="settings-card"><h2>Storage</h2><p className="settings-note">경로 원문은 브라우저에 노출하지 않습니다.</p><dl className="diagnostic-list"><div><dt>데이터</dt><dd>{diagnostics?.storage.data ?? "서버 관리"}</dd></div><div><dt>Workspace</dt><dd>{diagnostics?.storage.workspaces ?? "서버 관리"}</dd></div><div><dt>Schema</dt><dd>v{diagnostics?.storage.schemaVersion ?? 3}</dd></div></dl><button type="button" disabled aria-disabled="true" title="Phase 7에서 backup/restore를 제공합니다.">Backup/restore · Phase 7</button></section>
      <section className="settings-card"><h2>Security</h2><dl className="diagnostic-list"><div><dt>서버 공개 범위</dt><dd>{diagnostics?.security.loopbackOnly ? "Loopback only" : "확인 필요"}</dd></div><div><dt>브라우저 자격 증명</dt><dd>{diagnostics?.security.browserCredentials ? "위험" : "저장하지 않음"}</dd></div><div><dt>실행 모드</dt><dd>{diagnostics?.security.demoMode ? "Demo" : "Configured providers"}</dd></div></dl><p className="settings-note">키 원문은 환경 또는 향후 OS SecretProvider에서만 관리합니다.</p></section>
      <section className="settings-card"><h2>Advanced & About</h2><dl className="diagnostic-list"><div><dt>Ari</dt><dd>v{diagnostics?.app.version ?? "0.1.0"}</dd></div><div><dt>영속 저장</dt><dd>{diagnostics?.app.persistence ?? "Local JSON"}</dd></div></dl><button type="button" disabled aria-disabled="true" title="Phase 7에서 background service를 제공합니다.">Background service · Phase 7</button></section>
      {disabledTabs.map(([title, reason]) => <section className="settings-card disabled-setting" key={title}><h2>{title}</h2><button type="button" disabled aria-disabled="true">사용 불가</button><p>{reason}</p></section>)}
      <footer className="settings-save"><span role="status">{message}</span><button type="submit" disabled={saving}>{saving ? "저장 중…" : "저장"}</button></footer>
    </form>
  </main>;
}
