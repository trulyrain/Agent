"use client";

import {
  BellRing,
  Bot,
  Database,
  MonitorCog,
  Palette,
  RadioTower,
  RefreshCw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Upload,
  PackageCheck,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { SelectableModelCatalogEntry } from "@/core/types";
import type { Ac05WorkspaceSummary } from "@/core/ac05-readiness";
import type { PublicRegistrySnapshot } from "@/server/registry/public";
import { RegistrySettings } from "./RegistrySettings";
import { RemoteAccessSettings } from "./RemoteAccessSettings";
import { AgentStudioSettings } from "./AgentStudioSettings";
import {
  AssistantNotificationSettings,
  type AssistantNotificationSettingsHandle,
} from "./AssistantNotificationSettings";

export type Settings = {
  theme: "system" | "light" | "dark";
  language: "ko-KR" | "en-US";
  timezone: string;
  accessibility: { reducedMotion: boolean; highContrast: boolean; fontScale: "normal" | "large" | "larger" };
  routing: { profile: "auto" | "local-first" | "fast" | "deep"; localOnly: boolean };
  usage: { monthlyCostWarningUsd: number };
  dataControls: { temporaryChatRetentionHours: number };
  localTools?: { systemInfo: "ask" | "auto" | "full" | "deny" };
  modelSelection?: { providerId?: string; model?: string; reasoningEffort?: ReasoningEffort };
  ui?: { lastActiveProjectId?: string };
};
type ReasoningEffort = "auto" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
type Diagnostics = {
  storage: { data: string; workspaces: string; schemaVersion: number };
  security: {
    loopbackOnly: boolean;
    browserCredentials: boolean;
    demoMode: boolean;
    credentialStore: { available: boolean; kind: "windows-dpapi" | "memory" };
  };
  app: { version: string; persistence: string };
};
type ImportPreview = {
  scope: "project" | "thread";
  projectName: string;
  counts: { projects: number; threads: number; messages: number; runs: number; runTasks: number; runEvents: number };
  remapsIds: true;
};
type SettingsSection =
  | "provider-agent"
  | "agent-studio"
  | "general"
  | "routing"
  | "notifications"
  | "remote-access"
  | "data"
  | "system";

const reasoningEffortLabels: Record<ReasoningEffort, string> = {
  auto: "자동",
  minimal: "최소",
  low: "낮음",
  medium: "보통",
  high: "높음",
  xhigh: "매우 높음",
  max: "최대",
  ultra: "울트라",
};

const sections: ReadonlyArray<{
  id: SettingsSection;
  label: string;
  description: string;
  icon: LucideIcon;
}> = [
  { id: "provider-agent", label: "공급자 및 Agent", description: "서버 PC의 모델 연결과 Agent 역할 정책", icon: Bot },
  { id: "agent-studio", label: "Agent Studio", description: "맞춤 Agent version과 평가", icon: PackageCheck },
  { id: "general", label: "일반", description: "화면과 접근성", icon: Palette },
  { id: "routing", label: "라우팅 및 개인정보", description: "기본 모델과 정책", icon: SlidersHorizontal },
  { id: "notifications", label: "알림", description: "업무 알림 채널과 방해 금지 시간", icon: BellRing },
  { id: "remote-access", label: "원격 접속", description: "장치, 세션과 보안 게이트", icon: RadioTower },
  { id: "data", label: "데이터", description: "보존과 가져오기", icon: Database },
  { id: "system", label: "시스템", description: "저장소, 보안, 진단", icon: MonitorCog },
];

const futureCapabilities = [
  ["Apps & Plugins", "서명된 Plugin 설치와 승인 흐름은 Phase 3에서 제공합니다.", "Phase 3"],
  ["Personalization & Memory", "기억 보존·삭제 정책은 Phase 5에서 제공합니다.", "Phase 5"],
  ["Backup & Restore", "검증 가능한 백업과 복원은 Phase 7에서 제공합니다.", "Phase 7"],
] as const;

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body as T;
}

export function SettingsApp({
  embedded = false,
  initialData,
  onSaved,
  onDirtyChange,
  activeProjectId,
  onOpenProjectSettings,
}: {
  embedded?: boolean;
  initialData?: {
    settings: Settings;
    modelCatalog: SelectableModelCatalogEntry[];
    registry: PublicRegistrySnapshot;
    workspaces: Ac05WorkspaceSummary[];
  };
  onSaved?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  activeProjectId?: string;
  onOpenProjectSettings?: (projectId?: string) => void;
} = {}) {
  const [activeSection, setActiveSection] = useState<SettingsSection>("provider-agent");
  const [settings, setSettings] = useState<Settings | undefined>(
    initialData?.settings,
  );
  const [settingsBaseline, setSettingsBaseline] = useState<string | undefined>(
    initialData ? JSON.stringify(initialData.settings) : undefined,
  );
  const [registryDirty, setRegistryDirty] = useState(false);
  const [notificationDirty, setNotificationDirty] = useState(false);
  const [modelCatalog, setModelCatalog] = useState<SelectableModelCatalogEntry[]>(
    initialData?.modelCatalog ?? [],
  );
  const [registry, setRegistry] = useState<PublicRegistrySnapshot | undefined>(
    initialData?.registry,
  );
  const [workspaces, setWorkspaces] = useState<Ac05WorkspaceSummary[]>(
    initialData?.workspaces ?? [],
  );
  const [message, setMessage] = useState<string>();
  const [loading, setLoading] = useState(!initialData);
  const [loadError, setLoadError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagnostics, setDiagnostics] = useState<Diagnostics>();
  const [importSession, setImportSession] = useState<{ token: string; preview: ImportPreview }>();
  const [importing, setImporting] = useState(false);
  const persistedAppearance = useRef<Settings | undefined>(
    initialData?.settings,
  );
  const notificationSettingsRef = useRef<AssistantNotificationSettingsHandle>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(undefined);
    try {
      const next = await requestJson<{
        settings: Settings;
        modelCatalog: SelectableModelCatalogEntry[];
        registry: PublicRegistrySnapshot;
        workspaces: Ac05WorkspaceSummary[];
        diagnostics: Diagnostics;
      }>("/api/settings", { cache: "no-store" });
      setSettings(next.settings);
      setSettingsBaseline(JSON.stringify(next.settings));
      persistedAppearance.current = next.settings;
      setModelCatalog(next.modelCatalog);
      setRegistry(next.registry);
      setWorkspaces(next.workspaces);
      setDiagnostics(next.diagnostics);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "설정을 불러오지 못했습니다.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => void load());
  }, [load]);

  const refreshModelCatalog = useCallback(async () => {
    try {
      const next = await requestJson<{ modelCatalog: SelectableModelCatalogEntry[] }>(
        "/api/settings",
        { cache: "no-store" },
      );
      setModelCatalog(next.modelCatalog);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "사용 가능한 모델 목록을 다시 불러오지 못했습니다.");
    }
  }, []);

  const updateRegistry = useCallback((next: PublicRegistrySnapshot) => {
    setRegistry(next);
    // Registry records commit independently from the general settings form.
    // Refresh only the catalog here so unrelated unsaved settings drafts and their
    // baseline are not overwritten, then notify the embedded Ari shell.
    void refreshModelCatalog();
    onSaved?.();
  }, [onSaved, refreshModelCatalog]);

  useEffect(() => {
    if (!settings) return;
    applyAppearance(settings);
  }, [settings]);
  useEffect(() => () => {
    if (persistedAppearance.current) applyAppearance(persistedAppearance.current);
  }, []);

  const settingsDirty = useMemo(
    () => Boolean(settings && settingsBaseline && JSON.stringify(settings) !== settingsBaseline),
    [settings, settingsBaseline],
  );

  useEffect(() => {
    onDirtyChange?.(settingsDirty || registryDirty || notificationDirty);
  }, [notificationDirty, onDirtyChange, registryDirty, settingsDirty]);

  async function save() {
    if (!settings || (!settingsDirty && !notificationDirty)) return;
    setSaving(true);
    try {
      const savedGeneral = settingsDirty;
      let savedNotifications = false;
      if (savedGeneral) {
        const result = await requestJson<{ settings: Settings }>("/api/settings", {
          method: "PATCH",
          body: JSON.stringify(settings),
        });
        setSettings(result.settings);
        setSettingsBaseline(JSON.stringify(result.settings));
        persistedAppearance.current = result.settings;
      }
      if (notificationDirty) {
        if (!notificationSettingsRef.current) {
          throw new Error("알림 설정을 준비하지 못했습니다. 알림 섹션을 다시 열어 주세요.");
        }
        savedNotifications = await notificationSettingsRef.current.save();
        if (savedNotifications) setNotificationDirty(false);
      }
      setMessage(
        savedGeneral && savedNotifications
          ? "일반 설정과 Agent Host 알림 정책을 저장했습니다."
          : savedNotifications
            ? "Agent Host 알림 정책을 저장했습니다."
            : "설정을 저장했습니다. 다음 실행에도 동일하게 적용됩니다.",
      );
      onSaved?.();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "설정을 저장하지 못했습니다.");
    } finally {
      setSaving(false);
    }
  }

  async function diagnose() {
    setDiagnosing(true);
    try {
      const result = await requestJson<{
        registry: PublicRegistrySnapshot;
        userProviders: Array<{ status: string }>;
        runtimes: Array<{ status?: string; availability?: string }>;
      }>("/api/providers/diagnostics", { method: "POST", body: "{}" });
      setRegistry(result.registry);
      const unavailableRuntimes = result.runtimes.filter(
        (item) => (item.status ?? item.availability) === "unavailable",
      ).length;
      const unavailableProviders = result.userProviders.filter((item) => item.status === "unavailable").length;
      setMessage(
        unavailableRuntimes || unavailableProviders
          ? `연결 점검을 완료했습니다. 공급자 ${unavailableProviders}개와 Runtime ${unavailableRuntimes}개에 조치가 필요합니다.`
          : "공급자와 Runtime 연결 점검을 완료했습니다.",
      );
      await load();
      onSaved?.();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "연결을 점검하지 못했습니다.");
    } finally {
      setDiagnosing(false);
    }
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
      setMessage("가져오기 파일을 검증했습니다. 변경 내용을 확인한 뒤 승인하세요.");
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
      onSaved?.();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "가져오기를 완료하지 못했습니다.");
    } finally {
      setImporting(false);
    }
  }

  if (loading && !settings) {
    return (
      <main className={`settings-page ${embedded ? "embedded" : ""}`} aria-busy="true">
        <div className="settings-load-state" role="status">
          <RefreshCw aria-hidden="true" className="spinning" />
          <h1>설정을 준비하고 있습니다</h1>
          <p>서버의 공급자, Agent와 보안 설정을 확인하는 중입니다.</p>
        </div>
      </main>
    );
  }

  if (!settings) {
    return (
      <main className={`settings-page ${embedded ? "embedded" : ""}`}>
        <div className="settings-load-state" role="alert">
          <ShieldCheck aria-hidden="true" />
          <h1>설정을 열 수 없습니다</h1>
          <p>{loadError ?? "서버 연결을 확인한 뒤 다시 시도하세요."}</p>
          <button type="button" onClick={() => void load()}>
            <RefreshCw aria-hidden="true" /> 다시 시도
          </button>
        </div>
      </main>
    );
  }

  const selectableProviders = modelCatalog;
  const selectedProvider = modelCatalog.find(
    (provider) => provider.id === settings.modelSelection?.providerId,
  );
  const selectedModel = selectedProvider?.models.find(
    (model) => model.id === settings.modelSelection?.model,
  );
  const reasoningOptions = selectedModel?.reasoningEfforts ?? [];
  const persistedReasoning = settings.modelSelection?.reasoningEffort ?? "auto";
  const selectedReasoningEffort = persistedReasoning === "auto" || reasoningOptions.includes(persistedReasoning)
    ? persistedReasoning
    : "auto";
  const currentSection = sections.find((section) => section.id === activeSection) ?? sections[0];

  return (
    <main className={`settings-page ${embedded ? "embedded" : ""}`}>
      <div className="settings-shell">
        <aside className="settings-sidebar">
          <div className="settings-brand">
            {!embedded && <Link href="/">← Ari로 돌아가기</Link>}
            <span>ARI CONTROL CENTER</span>
            <h1>설정</h1>
            <p>공급자 연결부터 실행 정책까지 한곳에서 관리합니다.</p>
          </div>
          <nav className="settings-nav" aria-label="설정 섹션">
            {sections.map((section) => {
              const Icon = section.icon;
              return (
                <button
                  key={section.id}
                  type="button"
                  className={activeSection === section.id ? "selected" : ""}
                  aria-current={activeSection === section.id ? "page" : undefined}
                  onClick={() => setActiveSection(section.id)}
                >
                  <Icon aria-hidden="true" />
                  <span><strong>{section.label}</strong><small>{section.description}</small></span>
                </button>
              );
            })}
          </nav>
          <div className="settings-sidebar-meta">
            <ShieldCheck aria-hidden="true" />
            <span><strong>Ari 서버 PC에서 실행</strong><small>현재 버전은 동일 PC의 loopback 브라우저만 지원</small></span>
          </div>
        </aside>

        <div className={`settings-content ${activeSection === "provider-agent" ? "registry-active" : ""}`}>
          <header className="settings-content-header">
            <div>
              <h2>{currentSection.label}</h2>
              <p>{currentSection.description}</p>
            </div>
          </header>

          {loadError && (
            <div className="settings-inline-error" role="alert">
              <span>{loadError}</span>
              <button type="button" onClick={() => void load()}>다시 불러오기</button>
            </div>
          )}

          <div className="settings-content-scroll">
            {activeSection === "provider-agent" && (
              <section className="settings-section settings-registry-section" aria-label="공급자 및 Agent 설정">
                {registry ? (
                  <RegistrySettings
                    registry={registry}
                    workspaces={workspaces}
                    activeProjectId={activeProjectId}
                    onOpenProjectSettings={onOpenProjectSettings}
                    onRegistry={updateRegistry}
                    onMessage={setMessage}
                    onDiagnose={diagnose}
                    onDirtyChange={setRegistryDirty}
                    credentialStore={diagnostics?.security.credentialStore}
                  />
                ) : (
                  <div className="settings-empty-state" role="status">
                    <Bot aria-hidden="true" />
                    <h3>Registry를 불러오지 못했습니다</h3>
                    <p>서버 상태를 확인한 뒤 설정을 다시 불러오세요.</p>
                    <button type="button" onClick={() => void load()}>다시 시도</button>
                  </div>
                )}
              </section>
            )}

            <AssistantNotificationSettings
              ref={notificationSettingsRef}
              active={activeSection === "notifications"}
              appTimeZone={settings.timezone}
              onDirtyChange={setNotificationDirty}
              onMessage={setMessage}
            />

            {activeSection === "general" && (
              <form className="settings-section" onSubmit={(event) => { event.preventDefault(); void save(); }}>
                <SectionIntro title="화면 및 접근성" description="Ari의 표시 방식은 즉시 미리 적용되며 저장 후 유지됩니다." />
                <div className="settings-row-group">
                  <SettingRow label="테마" description="운영체제 설정을 따르거나 밝고 어두운 테마를 고정합니다." htmlFor="setting-theme">
                    <select id="setting-theme" value={settings.theme} onChange={(event) => setSettings({ ...settings, theme: event.target.value as Settings["theme"] })}>
                      <option value="system">시스템 설정</option>
                      <option value="light">라이트</option>
                      <option value="dark">다크</option>
                    </select>
                  </SettingRow>
                  <SettingRow label="언어" description="현재 전체 UI는 한국어만 지원합니다. 영어 UI는 i18n 단계에서 제공합니다." htmlFor="setting-language">
                    <select id="setting-language" value={settings.language} onChange={(event) => setSettings({ ...settings, language: event.target.value as Settings["language"] })}>
                      <option value="ko-KR">한국어</option>
                      <option value="en-US" disabled>English (Phase 5)</option>
                    </select>
                  </SettingRow>
                  <SettingRow label="시간대" description="작업 이력과 알림 시간에 사용할 IANA timezone입니다." htmlFor="setting-timezone">
                    <input id="setting-timezone" value={settings.timezone} onChange={(event) => setSettings({ ...settings, timezone: event.target.value })} placeholder="Asia/Seoul" />
                  </SettingRow>
                  <SettingRow label="글자 크기" description="모든 패널과 설정 화면의 기본 배율을 조정합니다." htmlFor="setting-font-scale">
                    <select id="setting-font-scale" value={settings.accessibility.fontScale} onChange={(event) => setSettings({ ...settings, accessibility: { ...settings.accessibility, fontScale: event.target.value as Settings["accessibility"]["fontScale"] } })}>
                      <option value="normal">기본</option>
                      <option value="large">크게</option>
                      <option value="larger">더 크게</option>
                    </select>
                  </SettingRow>
                  <ToggleRow
                    label="동작 줄이기"
                    description="전환과 진행 애니메이션을 최소화합니다."
                    checked={settings.accessibility.reducedMotion}
                    onChange={(checked) => setSettings({ ...settings, accessibility: { ...settings.accessibility, reducedMotion: checked } })}
                  />
                  <ToggleRow
                    label="고대비"
                    description="본문과 경계선의 대비를 높입니다."
                    checked={settings.accessibility.highContrast}
                    onChange={(checked) => setSettings({ ...settings, accessibility: { ...settings.accessibility, highContrast: checked } })}
                  />
                </div>
                <button type="submit" hidden aria-hidden="true" />
              </form>
            )}

            {activeSection === "agent-studio" && (
              <AgentStudioSettings registry={registry} onChanged={onSaved} />
            )}

            {activeSection === "routing" && (
              <form className="settings-section" onSubmit={(event) => { event.preventDefault(); void save(); }}>
                <SectionIntro title="기본 채팅 모델" description="새 대화에서 사용할 기본값입니다. 개별 대화의 선택은 이 설정을 덮어쓸 수 있습니다." />
                <div className="settings-row-group">
                  {selectableProviders.length ? (
                    <>
                      <SettingRow label="모델 공급자" description="연결 점검을 통과하고 활성화된 공급자만 표시합니다." htmlFor="setting-provider">
                        <select
                          id="setting-provider"
                          value={selectedProvider?.id ?? ""}
                          onChange={(event) => {
                            const provider = selectableProviders.find((item) => item.id === event.target.value);
                            const model = provider?.models[0];
                            const options = model?.reasoningEfforts ?? [];
                            const previous = settings.modelSelection?.reasoningEffort;
                            const effort = previous && previous !== "auto" && options.includes(previous)
                              ? previous
                              : options.includes("medium") ? "medium" : "auto";
                            setSettings({ ...settings, modelSelection: { providerId: provider?.id, model: model?.id, reasoningEffort: effort } });
                          }}
                        >
                          {!selectedProvider && <option value="">저장된 모델을 사용할 수 없음 · 다시 선택</option>}
                          {selectableProviders.map((provider) => <option key={provider.id} value={provider.id}>{provider.label}{provider.source === "demo" ? " · 데모 (실제 모델 호출 없음)" : ""}</option>)}
                        </select>
                      </SettingRow>
                      {!selectedProvider && <div className="settings-row settings-row-message"><div><strong>저장된 기본 공급자를 사용할 수 없습니다</strong><p>연결 상태가 바뀌었습니다. 새 공급자를 선택하고 변경사항을 저장하세요.</p></div></div>}
                      {selectedProvider && <>
                      <SettingRow label="모델" description="공급자에서 확인된 활성 모델입니다." htmlFor="setting-model">
                        <select
                          id="setting-model"
                          value={selectedModel?.id ?? ""}
                          onChange={(event) => {
                            const model = selectedProvider.models.find((item) => item.id === event.target.value);
                            if (!model) return;
                            const options = model.reasoningEfforts;
                            const previous = settings.modelSelection?.reasoningEffort;
                            const effort = previous && previous !== "auto" && options.includes(previous)
                              ? previous
                              : options.includes("medium") ? "medium" : "auto";
                            setSettings({ ...settings, modelSelection: { providerId: selectedProvider.id, model: model.id, reasoningEffort: effort } });
                          }}
                        >
                          {!selectedModel && <option value="">모델을 다시 선택하세요</option>}
                          {selectedProvider.models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
                        </select>
                      </SettingRow>
                      {selectedModel && reasoningOptions.length > 0 && (
                        <SettingRow label="추론 강도" description="이 모델이 실제로 지원한다고 보고한 값만 선택할 수 있습니다." htmlFor="setting-reasoning">
                          <select
                            id="setting-reasoning"
                            value={selectedReasoningEffort}
                            onChange={(event) => setSettings({ ...settings, modelSelection: { providerId: selectedProvider.id, model: selectedModel.id, reasoningEffort: event.target.value as ReasoningEffort } })}
                          >
                            <option value="auto">자동 (Runtime 기본값)</option>
                            {reasoningOptions.map((effort) => <option key={effort} value={effort}>{reasoningEffortLabels[effort]}</option>)}
                          </select>
                        </SettingRow>
                      )}
                      </>}
                    </>
                  ) : (
                    <div className="settings-row settings-row-message">
                      <div><strong>선택 가능한 모델이 없습니다</strong><p>공급자 및 Agent에서 연결과 모델 활성화를 먼저 완료하세요.</p></div>
                      <button type="button" onClick={() => setActiveSection("provider-agent")}>공급자 설정 열기</button>
                    </div>
                  )}
                </div>

                <SectionIntro title="라우팅 및 제한" description="자동 선택과 외부 전송 범위를 명시적으로 제어합니다." />
                <div className="settings-row-group">
                  <SettingRow label="라우팅 프로필" description="자동, 로컬 우선, 속도 우선 또는 깊은 추론 정책을 선택합니다." htmlFor="setting-routing-profile">
                    <select id="setting-routing-profile" value={settings.routing.profile} onChange={(event) => setSettings({ ...settings, routing: { ...settings.routing, profile: event.target.value as Settings["routing"]["profile"] } })}>
                      <option value="auto">자동</option>
                      <option value="local-first">로컬 우선</option>
                      <option value="fast">속도 우선</option>
                      <option value="deep">깊은 추론</option>
                    </select>
                  </SettingRow>
                  <ToggleRow
                    label="Cloud fallback 차단"
                    description="활성화하면 요청을 로컬 Runtime 밖으로 보내지 않습니다."
                    checked={settings.routing.localOnly}
                    onChange={(checked) => setSettings({ ...settings, routing: { ...settings.routing, localOnly: checked } })}
                  />
                  <SettingRow label="월 비용 경고" description="경고 기준이며 자동 차단은 아직 적용되지 않습니다." htmlFor="setting-cost-warning">
                    <span className="settings-unit-control"><input id="setting-cost-warning" type="number" min="0" step="0.01" value={settings.usage.monthlyCostWarningUsd} onChange={(event) => setSettings({ ...settings, usage: { monthlyCostWarningUsd: Number(event.target.value) } })} /><span>USD</span></span>
                  </SettingRow>
                </div>
                <p className="settings-context-note">실제 Run에는 해석된 Agent, Runtime, 모델 revision과 추론 강도가 snapshot으로 저장됩니다.</p>
                <button type="submit" hidden aria-hidden="true" />
              </form>
            )}

            {activeSection === "data" && (
              <form className="settings-section" onSubmit={(event) => { event.preventDefault(); void save(); }}>
                <SectionIntro title="보존 정책" description="대화 내용의 로컬 보존 기간과 가져오기를 관리합니다." />
                <div className="settings-row-group">
                  <SettingRow label="Temporary Chat 보존" description="일반 기록·검색·내보내기에서 제외되며 만료되면 내용이 삭제됩니다." htmlFor="setting-retention">
                    <span className="settings-unit-control"><input id="setting-retention" type="number" min="0" max="8760" value={settings.dataControls.temporaryChatRetentionHours} onChange={(event) => setSettings({ ...settings, dataControls: { temporaryChatRetentionHours: Number(event.target.value) } })} /><span>시간</span></span>
                  </SettingRow>
                </div>

                <SectionIntro title="데이터 가져오기" description="검증과 미리보기 단계에서는 서버 데이터를 변경하지 않습니다." />
                <div className="settings-import-panel">
                  <Upload aria-hidden="true" />
                  <div><strong>Ari JSON 가져오기</strong><p>Project 또는 Thread 내보내기 파일을 선택하세요. 충돌하는 ID는 새 값으로 remap됩니다.</p></div>
                  <label className="import-picker">
                    <span>{importing ? "검증 중…" : "JSON 선택"}</span>
                    <input type="file" accept="application/json,.json" disabled={importing} onChange={(event) => { void previewImport(event.target.files?.[0]); event.currentTarget.value = ""; }} />
                  </label>
                </div>
                {importSession && (
                  <div className="import-preview" role="status">
                    <strong>{importSession.preview.projectName}</strong>
                    <span>{importSession.preview.scope === "project" ? "Project" : "Thread"} 가져오기</span>
                    <dl>
                      <div><dt>대화</dt><dd>{importSession.preview.counts.threads}</dd></div>
                      <div><dt>메시지</dt><dd>{importSession.preview.counts.messages}</dd></div>
                      <div><dt>Work</dt><dd>{importSession.preview.counts.runs}</dd></div>
                    </dl>
                    <p>Project, Thread, Run과 Task ID를 모두 새 값으로 remap합니다.</p>
                    <div>
                      <button type="button" onClick={() => setImportSession(undefined)} disabled={importing}>취소</button>
                      <button type="button" onClick={() => void commitImport()} disabled={importing}>{importing ? "가져오는 중…" : "검증된 변경 승인"}</button>
                    </div>
                  </div>
                )}
                <p className="settings-context-note">JSON 또는 Markdown 내보내기는 메인 화면의 Project와 대화 메뉴에서 실행합니다.</p>
                <button type="submit" hidden aria-hidden="true" />
              </form>
            )}

            {activeSection === "remote-access" && (
              <RemoteAccessSettings />
            )}

            {activeSection === "system" && (
              <section className="settings-section">
                <div className="settings-section-heading-with-action">
                  <SectionIntro title="시스템 상태" description="표시된 값은 현재 서버가 보고한 진단 결과입니다." />
                  <button type="button" onClick={() => void diagnose()} disabled={diagnosing}>
                    <RefreshCw aria-hidden="true" className={diagnosing ? "spinning" : undefined} />
                    {diagnosing ? "점검 중…" : "연결 다시 점검"}
                  </button>
                </div>
                <div className="settings-diagnostic-grid">
                  <DiagnosticGroup title="저장소">
                    <Diagnostic label="데이터" value={diagnostics?.storage.data ?? "서버 관리"} />
                    <Diagnostic label="Workspace" value={diagnostics?.storage.workspaces ?? "서버 관리"} />
                    <Diagnostic label="Schema" value={`v${diagnostics?.storage.schemaVersion ?? 4}`} />
                  </DiagnosticGroup>
                  <DiagnosticGroup title="보안">
                    <Diagnostic label="브라우저 접속 범위" value={diagnostics?.security.loopbackOnly ? "동일 PC · Loopback only" : "지원되지 않는 원격 접속"} attention={!diagnostics?.security.loopbackOnly} />
                    <Diagnostic label="브라우저 자격증명" value={diagnostics?.security.browserCredentials ? "확인 필요" : "보존하지 않음"} attention={diagnostics?.security.browserCredentials} />
                    <Diagnostic label="인증정보 저장소" value={diagnostics?.security.credentialStore.available ? diagnostics.security.credentialStore.kind : "사용 불가"} attention={!diagnostics?.security.credentialStore.available} />
                    <Diagnostic label="실행 모드" value={diagnostics?.security.demoMode ? "Demo" : "Configured providers"} />
                  </DiagnosticGroup>
                  <DiagnosticGroup title="Ari">
                    <Diagnostic label="버전" value={`v${diagnostics?.app.version ?? "0.1.0"}`} />
                    <Diagnostic label="영속 저장" value={diagnostics?.app.persistence ?? "Local JSON"} />
                    <Diagnostic label="사용량" value="메인 실행 패널" />
                  </DiagnosticGroup>
                </div>
                <p className="settings-context-note">{diagnostics?.security.credentialStore.available ? diagnostics.security.credentialStore.kind === "windows-dpapi" ? "API 인증정보는 Windows DPAPI CurrentUser 저장소에 암호화합니다." : "API 인증정보는 현재 격리된 테스트 secret store에 보관됩니다." : "이 서버에서는 OS 계정 기반 암호화 저장소를 사용할 수 없어 API 인증정보 입력이 비활성화됩니다."} CLI 계정은 각 CLI의 로그인 저장소를 그대로 사용합니다.</p>

                <SectionIntro title="확장 기능" description="아직 동작하지 않는 항목은 목표 단계와 함께 명확히 표시합니다." />
                <div className="settings-row-group settings-future-list">
                  {futureCapabilities.map(([title, reason, phase]) => (
                    <div className="settings-row" key={title}>
                      <div><strong>{title}</strong><p>{reason}</p></div>
                      <span className="settings-phase-badge">{phase}</span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>

          {(message || settingsDirty || notificationDirty) && (
            <footer className="settings-form-actions">
              <div className="settings-feedback" role="status" aria-live="polite">
                {message && <span>{message}</span>}
                {(settingsDirty || notificationDirty) && <small>저장하지 않은 설정 변경이 있습니다.</small>}
              </div>
              {(settingsDirty || notificationDirty) && (
                <button type="button" className="primary" onClick={() => void save()} disabled={saving}>
                  <Save aria-hidden="true" /> {saving ? "저장 중…" : "변경사항 저장"}
                </button>
              )}
            </footer>
          )}
        </div>
      </div>
    </main>
  );
}

function applyAppearance(settings: Settings) {
  document.documentElement.dataset.theme = settings.theme;
  document.documentElement.dataset.fontScale = settings.accessibility.fontScale;
  document.documentElement.dataset.highContrast = String(settings.accessibility.highContrast);
  document.documentElement.dataset.reducedMotion = String(settings.accessibility.reducedMotion);
  document.documentElement.lang = settings.language;
}

function SectionIntro({ title, description }: { title: string; description: string }) {
  return <div className="settings-section-intro"><h3>{title}</h3><p>{description}</p></div>;
}

function SettingRow({
  label,
  description,
  htmlFor,
  children,
}: {
  label: string;
  description: string;
  htmlFor: string;
  children: React.ReactNode;
}) {
  return (
    <div className="settings-row">
      <div><label htmlFor={htmlFor}>{label}</label><p>{description}</p></div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}

function ToggleRow({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="settings-row">
      <div><strong>{label}</strong><p>{description}</p></div>
      <label className="settings-switch">
        <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
        <span aria-hidden="true" />
        <span className="sr-only">{label}</span>
      </label>
    </div>
  );
}

function DiagnosticGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="settings-diagnostic-group"><h3>{title}</h3><dl>{children}</dl></section>;
}

function Diagnostic({ label, value, attention = false }: { label: string; value: string; attention?: boolean }) {
  return <div><dt>{label}</dt><dd className={attention ? "attention" : ""}>{value}</dd></div>;
}
