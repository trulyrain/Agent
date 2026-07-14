"use client";

import Link from "next/link";
import { FormEvent, useEffect, useState } from "react";

type Settings = {
  theme: "system" | "light" | "dark";
  language: "ko-KR" | "en-US";
  timezone: string;
  accessibility: { reducedMotion: boolean; highContrast: boolean; fontScale: "normal" | "large" | "larger" };
  routing: { profile: "auto" | "local-first" | "fast" | "deep"; localOnly: boolean };
  usage: { monthlyCostWarningUsd: number };
  dataControls: { temporaryChatRetentionHours: number };
  modelSelection?: { providerId?: string; model?: string };
};
type Provider = { id: string; label: string; configured: boolean; status: string; model?: string; models?: string[]; detail?: string };

const disabledTabs = [
  ["Agents & Tools", "Phase 3: tools and connectors are not enabled yet."],
  ["Personalization & Memory", "Phase 5: memory policy is not implemented yet."],
  ["Apps & Plugins", "Phase 3: app and plugin controls are not enabled yet."],
  ["Notifications", "Phase 4: notifications are not implemented yet."],
  ["Storage", "Phase 3: storage management is not implemented yet."],
  ["Security", "Phase 3: security controls are not implemented yet."],
  ["Advanced & About", "Phase 3: advanced diagnostics are not implemented yet."],
] as const;

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body as T;
}

export function SettingsApp() {
  const [settings, setSettings] = useState<Settings>();
  const [providers, setProviders] = useState<Provider[]>([]);
  const [message, setMessage] = useState<string>();
  const [saving, setSaving] = useState(false);

  const load = async () => {
    try {
      const next = await requestJson<{ settings: Settings; providers: Provider[] }>("/api/settings", { cache: "no-store" });
      setSettings(next.settings);
      setProviders(next.providers);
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
  }, [settings]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings) return;
    setSaving(true);
    try {
      const result = await requestJson<{ settings: Settings }>("/api/settings", { method: "PATCH", body: JSON.stringify(settings) });
      setSettings(result.settings);
      setMessage("설정을 저장했습니다. 다시 시작해도 유지됩니다.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "저장하지 못했습니다.");
    } finally { setSaving(false); }
  }

  async function diagnose() {
    try {
      const result = await requestJson<{ providers: Provider[] }>("/api/providers/diagnostics", { method: "POST", body: "{}" });
      setProviders(result.providers);
      setMessage("공급자 연결 점검을 완료했습니다.");
    } catch (error) { setMessage(error instanceof Error ? error.message : "점검하지 못했습니다."); }
  }
  const selectableProviders = providers.filter((provider) => provider.configured && provider.model);
  const selectedProvider = selectableProviders.find((provider) => provider.id === settings?.modelSelection?.providerId) ?? selectableProviders[0];
  const selectableModels = selectedProvider ? [...new Set([...(selectedProvider.models ?? []), selectedProvider.model].filter(Boolean))] : [];
  if (!settings) return <main className="settings-page"><p>설정을 준비하고 있습니다…</p></main>;
  return <main className="settings-page">
    <header><div><Link href="/">← Ari</Link><h1>설정</h1><p>자격 증명은 이 화면에 표시하거나 저장하지 않습니다.</p></div></header>
    <form onSubmit={save} className="settings-layout">
      <section className="settings-card"><h2>General & Accessibility</h2>
        <label>테마<select value={settings.theme} onChange={(e) => setSettings({ ...settings, theme: e.target.value as Settings["theme"] })}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
        <label>언어<select value={settings.language} onChange={(e) => setSettings({ ...settings, language: e.target.value as Settings["language"] })}><option value="ko-KR">한국어</option><option value="en-US">English</option></select></label>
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
      <section className="settings-card"><h2>Providers & Models</h2><button type="button" onClick={() => void diagnose()}>연결 점검</button>
        {selectedProvider && <><label>채팅 Provider<select value={settings.modelSelection?.providerId ?? selectedProvider.id} onChange={(e) => { const provider = selectableProviders.find((item) => item.id === e.target.value); setSettings({ ...settings, modelSelection: { providerId: provider?.id, model: provider?.model } }); }}><>{selectableProviders.map((provider) => <option key={provider.id} value={provider.id}>{provider.label}</option>)}</></select></label>
        <label>채팅 모델<select value={settings.modelSelection?.model ?? selectedProvider.model} onChange={(e) => setSettings({ ...settings, modelSelection: { providerId: selectedProvider.id, model: e.target.value } })}>{selectableModels.map((model) => <option key={model} value={model}>{model}</option>)}</select></label></>}
        <p className="settings-note">선택한 Provider/모델은 새 Chat 요청에 적용됩니다. 목록은 연결 점검으로 갱신됩니다.</p>{providers.map((provider) => <div className="settings-provider" key={provider.id}><strong>{provider.label}</strong><span>{provider.configured ? provider.status : "not configured"}</span><small>{provider.model ?? provider.detail}</small></div>)}</section>
      <section className="settings-card"><h2>Data Controls</h2><label>Temporary Chat 보존 시간<input type="number" min="0" max="8760" value={settings.dataControls.temporaryChatRetentionHours} onChange={(e) => setSettings({ ...settings, dataControls: { temporaryChatRetentionHours: Number(e.target.value) } })} /> 시간</label><p className="settings-note">Temporary Chat은 일반 기록·검색·내보내기에서 제외되며 닫거나 만료되면 내용이 삭제됩니다. 집계 사용량은 식별자 없이 유지됩니다.</p></section>
      <section className="settings-card"><h2>Usage & Budgets</h2><p className="settings-note">사용량은 메인 화면의 실행 패널에서 Provider별로 확인할 수 있습니다.</p></section>
      {disabledTabs.map(([title, reason]) => <section className="settings-card disabled-setting" key={title}><h2>{title}</h2><button type="button" disabled aria-disabled="true">사용 불가</button><p>{reason}</p></section>)}
      <footer className="settings-save"><span role="status">{message}</span><button type="submit" disabled={saving}>{saving ? "저장 중…" : "저장"}</button></footer>
    </form>
  </main>;
}
