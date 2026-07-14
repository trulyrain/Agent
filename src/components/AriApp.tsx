"use client";

import {
  Activity,
  Archive,
  ArrowUp,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Clock3,
  FileText,
  Folder,
  Gauge,
  LoaderCircle,
  Menu,
  MessageSquareText,
  MoreHorizontal,
  Pencil,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Plus,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Square,
  Waypoints,
  Pin,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibleDialog } from "./AccessibleDialog";

type Mode = "chat" | "work";
type RunStatus =
  | "planning"
  | "awaiting_approval"
  | "queued"
  | "running"
  | "verifying"
  | "synthesizing"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

interface ProjectView {
  id: string;
  name: string;
  instructions?: string;
  updatedAt: string;
}

interface ThreadView {
  id: string;
  projectId: string;
  title: string;
  mode: Mode;
  status?: string;
  updatedAt: string;
}

interface MessageView {
  id: string;
  threadId: string;
  role: "user" | "assistant" | "system";
  content: string;
  provider?: string;
  model?: string;
  createdAt: string;
}

interface TaskView {
  id: string;
  title: string;
  description?: string;
  agent?: string;
  role?: string;
  status: string;
  result?: string;
}

interface EventView {
  id: string;
  type?: string;
  label?: string;
  message?: string;
  createdAt: string;
}

interface RunView {
  id: string;
  threadId: string;
  objective: string;
  status: RunStatus;
  tasks?: TaskView[];
  plan?: { summary?: string; tasks?: TaskView[] } | TaskView[];
  events?: EventView[];
  result?: string;
  provider?: string;
  model?: string;
  createdAt: string;
  updatedAt: string;
}

type ProviderHealth = "ready" | "degraded" | "unavailable" | "disabled";

interface ProviderView {
  id: string;
  label: string;
  kind?: string;
  available?: boolean;
  ready?: boolean;
  status: ProviderHealth;
  model?: string;
  models?: string[];
  roles?: string[];
  reason?: string;
  detail?: string;
  costClass?: number | string;
  latencyMs?: number;
  checkedAt?: string;
}

interface ProviderUsageView {
  provider: string;
  requests: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

interface SettingsView {
  localTools?: { systemInfo: "ask" | "auto" | "full" | "deny" };
  modelSelection?: { providerId?: string; model?: string };
  ui?: { lastActiveProjectId?: string };
}

interface BootstrapState {
  projects: ProjectView[];
  threads: ThreadView[];
  messages: MessageView[];
  runs: RunView[];
  providers: ProviderView[];
  settings?: SettingsView;
  usage?: {
    requests?: number;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    estimatedCostUsd?: number;
    byProvider?: ProviderUsageView[];
  };
}

const emptyState: BootstrapState = {
  projects: [],
  threads: [],
  messages: [],
  runs: [],
  providers: [],
};

const terminalRunStatuses = new Set<RunStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

function providerReady(provider: ProviderView) {
  return provider.available ?? provider.ready ?? provider.status === "ready";
}

function providerStatusLabel(status: ProviderHealth) {
  const labels: Record<ProviderHealth, string> = {
    ready: "준비",
    degraded: "저하",
    unavailable: "연결 실패",
    disabled: "꺼짐",
  };
  return labels[status];
}

function providerDetail(provider: ProviderView) {
  if (provider.status === "ready") {
    return provider.model ?? provider.detail ?? provider.reason ?? "사용 가능";
  }
  return provider.detail ?? provider.reason ?? provider.model ?? "설정 필요";
}

function formatCheckedAt(value?: string) {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat("ko-KR", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function runTasks(run?: RunView) {
  if (!run) return [];
  if (run.tasks) return run.tasks;
  if (Array.isArray(run.plan)) return run.plan;
  return run.plan?.tasks ?? [];
}

function formatTime(value: string) {
  return new Intl.DateTimeFormat("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function cleanError(error: unknown) {
  return error instanceof Error ? error.message : "요청을 완료하지 못했습니다.";
}

function requestsSystemInfo(content: string) {
  return /(?:pc|컴퓨터|시스템).{0,12}(?:정보|사양)|(?:cpu|ram|gpu).{0,12}(?:정보|사양)|현재.{0,12}(?:pc|컴퓨터).{0,12}(?:정보|사양)/i.test(content);
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.error ?? body.message ?? `HTTP ${response.status}`);
  }
  return body as T;
}

function AriMark() {
  return (
    <div className="ari-mark" aria-label="Ari">
      <span>A</span>
    </div>
  );
}

function StatusIcon({ status }: { status: string }) {
  if (status === "completed") return <CheckCircle2 size={16} />;
  if (status === "failed" || status === "cancelled") return <XCircle size={16} />;
  if (status === "running") return <LoaderCircle className="spin" size={16} />;
  if (status === "awaiting_approval" || status === "interrupted") {
    return <Pause size={15} />;
  }
  return <CircleDashed size={15} />;
}

export function AriApp() {
  const [state, setState] = useState<BootstrapState>(emptyState);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<Mode>("chat");
  const [activeProjectId, setActiveProjectId] = useState<string>();
  const [activeThreadId, setActiveThreadId] = useState<string>();
  const [composer, setComposer] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [projectDialog, setProjectDialog] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [diagnosingProviders, setDiagnosingProviders] = useState(false);
  const [pendingSystemApproval, setPendingSystemApproval] = useState(false);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [modelProviderId, setModelProviderId] = useState<string>();
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [projectMenuId, setProjectMenuId] = useState<string>();
  const [renamingProject, setRenamingProject] = useState<ProjectView>();
  const [renameValue, setRenameValue] = useState("");
  const [deletingProject, setDeletingProject] = useState<ProjectView>();
  const bottomRef = useRef<HTMLDivElement>(null);

  const loadState = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const next = await requestJson<BootstrapState>("/api/bootstrap", { cache: "no-store" });
      setState({ ...emptyState, ...next });
      setActiveProjectId((current) =>
        current && next.projects.some((project) => project.id === current)
          ? current
          : next.projects.find((project) => project.id === next.settings?.ui?.lastActiveProjectId)?.id ?? next.projects[0]?.id,
      );
      setActiveThreadId((current) =>
        current && next.threads.some((thread) => thread.id === current) ? current : undefined,
      );
      setError(undefined);
    } catch (loadError) {
      setError(cleanError(loadError));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => void loadState());
  }, [loadState]);

  const activeProject = state.projects.find((project) => project.id === activeProjectId);
  const activeThread = state.threads.find((thread) => thread.id === activeThreadId);
  const messages = state.messages
    .filter((message) => message.threadId === activeThreadId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const activeRun = state.runs
    .filter((run) => run.threadId === activeThreadId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const selectableProviders = state.providers.filter((provider) => providerReady(provider) && provider.model);
  const selectedProvider = selectableProviders.find(
    (provider) => provider.id === state.settings?.modelSelection?.providerId,
  ) ?? selectableProviders[0];
  const selectedProviderModels = selectedProvider
    ? Array.from(new Set([...(selectedProvider.models ?? []), selectedProvider.model].filter(Boolean)))
    : [];
  const selectedModel = state.settings?.modelSelection?.model && selectedProviderModels.includes(state.settings.modelSelection.model)
    ? state.settings.modelSelection.model
    : selectedProvider?.model;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, activeRun?.status]);

  useEffect(() => {
    if (!activeRun || terminalRunStatuses.has(activeRun.status) || activeRun.status === "awaiting_approval") {
      return;
    }
    const timer = window.setInterval(() => void loadState(true), 1400);
    return () => window.clearInterval(timer);
  }, [activeRun, loadState]);

  const enabledProviders = useMemo(
    () => state.providers.filter(providerReady).length,
    [state.providers],
  );

  async function createThread(targetMode = mode) {
    if (!activeProjectId) throw new Error("먼저 프로젝트를 만들어 주세요.");
    const result = await requestJson<{ thread: ThreadView }>("/api/threads", {
      method: "POST",
      body: JSON.stringify({ projectId: activeProjectId, mode: targetMode }),
    });
    setMode(targetMode);
    setActiveThreadId(result.thread.id);
    await loadState(true);
    return result.thread;
  }

  async function sendMessage(event?: FormEvent, toolApproval?: "system.info") {
    event?.preventDefault();
    const content = composer.trim();
    if (!content || sending) return;
    const systemInfoRequested = mode === "chat" && requestsSystemInfo(content);
    const permission = state.settings?.localTools?.systemInfo ?? "ask";
    if (systemInfoRequested && permission === "deny") {
      setError("PC 정보 조회는 채팅 권한 설정에서 차단되어 있습니다.");
      return;
    }
    if (systemInfoRequested && permission === "ask" && toolApproval !== "system.info") {
      setPendingSystemApproval(true);
      return;
    }
    setSending(true);
    setError(undefined);
    setComposer("");

    try {
      const thread = activeThread && activeThread.mode === mode ? activeThread : await createThread(mode);
      const optimistic: MessageView = {
        id: `optimistic-${Date.now()}`,
        threadId: thread.id,
        role: "user",
        content,
        createdAt: new Date().toISOString(),
      };
      setState((current) => ({ ...current, messages: [...current.messages, optimistic] }));
      await requestJson(`/api/threads/${thread.id}/messages`, {
        method: "POST",
        body: JSON.stringify({ content, sensitivity: "normal", ...(toolApproval ? { toolApproval } : {}) }),
      });
      setActiveThreadId(thread.id);
      await loadState(true);
    } catch (sendError) {
      setError(cleanError(sendError));
      await loadState(true);
    } finally {
      setSending(false);
    }
  }

  async function setSystemInfoPermission(permission: "ask" | "auto" | "full" | "deny") {
    try {
      const result = await requestJson<{ settings: SettingsView }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ localTools: { systemInfo: permission } }),
      });
      setState((current) => ({ ...current, settings: result.settings }));
    } catch (settingsError) {
      setError(cleanError(settingsError));
    }
  }

  async function setModelSelection(providerId?: string, model?: string) {
    try {
      const result = await requestJson<{ settings: SettingsView }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ modelSelection: { providerId, model } }),
      });
      setState((current) => ({ ...current, settings: result.settings }));
      setModelsOpen(false);
    } catch (settingsError) {
      setError(cleanError(settingsError));
    }
  }

  async function selectProject(projectId: string) {
    setPermissionsOpen(false);
    setModelsOpen(false);
    setProjectMenuId(undefined);
    setActiveProjectId(projectId);
    setActiveThreadId(undefined);
    try {
      const result = await requestJson<{ settings: SettingsView }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ ui: { lastActiveProjectId: projectId } }),
      });
      setState((current) => ({ ...current, settings: result.settings }));
    } catch (settingsError) {
      setError(cleanError(settingsError));
    }
  }

  async function updateProject(projectId: string, body: Record<string, unknown>) {
    const result = await requestJson<{ project: ProjectView }>(`/api/projects/${projectId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    setState((current) => ({
      ...current,
      projects: current.projects.map((project) => project.id === result.project.id ? { ...project, ...result.project } : project),
    }));
    return result.project;
  }

  async function renameProject(event: FormEvent) {
    event.preventDefault();
    if (!renamingProject || !renameValue.trim()) return;
    try {
      await updateProject(renamingProject.id, { name: renameValue.trim() });
      setRenamingProject(undefined);
    } catch (projectError) {
      setError(cleanError(projectError));
    }
  }

  async function deleteProject() {
    if (!deletingProject) return;
    try {
      await requestJson(`/api/projects/${deletingProject.id}`, { method: "DELETE" });
      setDeletingProject(undefined);
      await loadState(true);
    } catch (projectError) {
      setError(cleanError(projectError));
    }
  }

  function selectThread(thread: ThreadView) {
    setPermissionsOpen(false);
    setModelsOpen(false);
    void selectProject(thread.projectId);
    setActiveThreadId(thread.id);
    setMode(thread.mode);
  }

  async function approveRun() {
    if (!activeRun) return;
    setSending(true);
    try {
      await requestJson(`/api/runs/${activeRun.id}/approve`, {
        method: "POST",
        body: JSON.stringify({ approved: true }),
      });
      await loadState(true);
    } catch (approveError) {
      setError(cleanError(approveError));
    } finally {
      setSending(false);
    }
  }

  async function cancelRun() {
    if (!activeRun) return;
    try {
      await requestJson(`/api/runs/${activeRun.id}/cancel`, { method: "POST", body: "{}" });
      await loadState(true);
    } catch (cancelError) {
      setError(cleanError(cancelError));
    }
  }

  async function diagnoseProviders() {
    if (diagnosingProviders) return;
    setDiagnosingProviders(true);
    setError(undefined);
    try {
      const result = await requestJson<{ providers: ProviderView[] }>(
        "/api/providers/diagnostics",
        { method: "POST", body: "{}" },
      );
      setState((current) => ({ ...current, providers: result.providers }));
    } catch (diagnosticError) {
      setError(cleanError(diagnosticError));
    } finally {
      setDiagnosingProviders(false);
    }
  }

  async function createProject(event: FormEvent) {
    event.preventDefault();
    if (!projectName.trim()) return;
    try {
      const result = await requestJson<{ project: ProjectView }>("/api/projects", {
        method: "POST",
        body: JSON.stringify({ name: projectName.trim() }),
      });
      await selectProject(result.project.id);
      setProjectName("");
      setProjectDialog(false);
      await loadState(true);
    } catch (projectError) {
      setError(cleanError(projectError));
    }
  }

  const starterCards = [
    { icon: <FileText size={18} />, title: "자료를 요약해줘", copy: "첨부한 자료를 핵심 쟁점과 다음 행동 중심으로 정리해줘." },
    { icon: <Waypoints size={18} />, title: "업무를 계획해줘", copy: "목표를 달성하기 위한 실행 계획을 만들고 필요한 하위 업무를 나눠줘." },
    { icon: <Gauge size={18} />, title: "선택지를 비교해줘", copy: "선택지들을 비용, 효과, 위험 기준으로 비교하고 추천해줘." },
  ];

  return (
    <main className={`app-shell ${sidebarOpen ? "" : "sidebar-collapsed"} ${inspectorOpen ? "" : "inspector-collapsed"}`}>
      <aside className="sidebar">
        <div className="brand-row">
          <AriMark />
          <div className="brand-copy">
            <strong>Ari</strong>
            <span>Personal agent</span>
          </div>
          <button className="icon-button sidebar-hide" onClick={() => setSidebarOpen(false)} aria-label="사이드바 닫기">
            <PanelRightClose size={18} />
          </button>
        </div>

        <button className="new-task" onClick={() => void createThread(mode)}>
          <Plus size={17} />
          <span>새 작업</span>
          <kbd>Ctrl N</kbd>
        </button>

        <nav className="primary-nav">
          <button className="nav-row" onClick={() => setSearchOpen(true)}><Search size={17} /><span>검색</span></button>
          <button className="nav-row"><Activity size={17} /><span>활동</span></button>
          <button className="nav-row"><Archive size={17} /><span>보관함</span></button>
        </nav>

        <div className="sidebar-section projects-section">
          <div className="section-heading">
            <span>프로젝트</span>
            <button className="mini-button" onClick={() => setProjectDialog(true)} aria-label="프로젝트 추가"><Plus size={15} /></button>
          </div>
          <div className="project-list">
            {state.projects.map((project) => (
              <div className="project-tree" key={project.id}>
                <div className={`project-row ${project.id === activeProjectId ? "active" : ""}`}>
                  <button
                    className="project-name-button"
                    onClick={() => void selectProject(project.id)}
                  >
                    <span className="folder-glyph"><Folder size={15} /></span>
                    <span>{project.name}</span>
                  </button>
                  <button
                    className={`project-expand ${expandedProjects[project.id] === true ? "expanded" : ""}`}
                    onClick={() => setExpandedProjects((current) => ({ ...current, [project.id]: current[project.id] !== true }))}
                    aria-label={`${project.name} 대화 ${expandedProjects[project.id] === true ? "접기" : "펼치기"}`}
                    aria-expanded={expandedProjects[project.id] === true}
                  ><ChevronDown size={15} /></button>
                  <div className="project-menu-anchor">
                    <button
                      className="project-menu-trigger"
                      onClick={() => setProjectMenuId((current) => current === project.id ? undefined : project.id)}
                      aria-label={`${project.name} 프로젝트 메뉴`}
                      aria-expanded={projectMenuId === project.id}
                      aria-haspopup="menu"
                    ><MoreHorizontal size={16} /></button>
                    {projectMenuId === project.id && (
                      <div className="project-menu" role="menu" aria-label={`${project.name} 설정`}>
                        <button type="button" role="menuitem" onClick={() => { void updateProject(project.id, { pinned: true }); setProjectMenuId(undefined); }}><Pin size={16} />프로젝트 고정</button>
                        <button type="button" role="menuitem" onClick={() => { setRenameValue(project.name); setRenamingProject(project); setProjectMenuId(undefined); }}><Pencil size={16} />프로젝트 이름 변경</button>
                        <button type="button" role="menuitem" onClick={() => { void updateProject(project.id, { archived: true }); setProjectMenuId(undefined); }}><Archive size={16} />작업 보관</button>
                        <button type="button" role="menuitem" className="danger" onClick={() => { setDeletingProject(project); setProjectMenuId(undefined); }}><Trash2 size={16} />제거하기</button>
                      </div>
                    )}
                  </div>
                </div>
                {expandedProjects[project.id] === true && (
                  <div className="project-conversation-list">
                    {state.threads.filter((thread) => thread.projectId === project.id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((thread) => (
                      <button
                        key={thread.id}
                        className={`conversation-row ${thread.id === activeThreadId ? "active" : ""}`}
                        onClick={() => selectThread(thread)}
                      >
                        {thread.mode === "work" ? <Waypoints size={14} /> : <MessageSquareText size={14} />}
                        <span>{thread.title}</span>
                      </button>
                    ))}
                    {state.threads.every((thread) => thread.projectId !== project.id) && <p className="empty-list">아직 대화가 없습니다.</p>}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="account-row">
          <div className="avatar">L</div>
          <div><strong>Local workspace</strong><span>{enabledProviders}개 모델 경로 준비</span></div>
          <Settings2 size={17} />
        </div>
      </aside>

      <section className="workspace">
        <header className="topbar">
          {!sidebarOpen && <button className="icon-button" onClick={() => setSidebarOpen(true)} aria-label="사이드바 열기"><Menu size={19} /></button>}
          <button className="project-picker">
            <span>{activeProject?.name ?? "프로젝트"}</span>
            <ChevronDown size={15} />
          </button>
          <div className="mode-switch" aria-label="작업 모드">
            <button className={mode === "chat" ? "active" : ""} onClick={() => setMode("chat")}>
              <MessageSquareText size={15} /> Chat
            </button>
            <button className={mode === "work" ? "active" : ""} onClick={() => setMode("work")}>
              <Waypoints size={15} /> Work
            </button>
          </div>
          <div className="topbar-actions">
            <span className="privacy-pill"><ShieldCheck size={14} /> 로컬 우선</span>
            <button className="icon-button" onClick={() => setInspectorOpen((open) => !open)} aria-label="실행 패널 전환">
              {inspectorOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
            </button>
          </div>
        </header>

        <div className="conversation-area">
          {loading ? (
            <div className="center-state"><LoaderCircle className="spin" size={26} /><span>Ari를 준비하고 있습니다</span></div>
          ) : !activeThreadId || messages.length === 0 ? (
            <div className="welcome">
              <div className="welcome-mark"><Sparkles size={25} /></div>
              <h1>{mode === "chat" ? "무엇을 함께 생각해볼까요?" : "어떤 일을 맡겨볼까요?"}</h1>
              <p>
                {mode === "chat"
                  ? "빠른 질문, 설명, 아이디어를 대화로 풀어보세요."
                  : "목표를 알려주면 Ari가 계획하고, 전문 Agent에게 나누고, 검토 가능한 결과로 가져옵니다."}
              </p>
              <div className="starter-grid">
                {starterCards.map((card) => (
                  <button key={card.title} onClick={() => setComposer(card.copy)}>
                    <span>{card.icon}</span><strong>{card.title}</strong><p>{card.copy}</p>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="message-stream">
              <div className="thread-title-row">
                <div>
                  <span>{activeThread?.mode === "work" ? "WORK" : "CHAT"}</span>
                  <h1>{activeThread?.title}</h1>
                </div>
                <button className="icon-button" aria-label="대화 메뉴"><MoreHorizontal size={18} /></button>
              </div>
              {messages.map((message) => (
                <article key={message.id} className={`message ${message.role}`}>
                  <div className="message-avatar">{message.role === "assistant" ? <Bot size={17} /> : "L"}</div>
                  <div className="message-body">
                    <div className="message-meta">
                      <strong>{message.role === "assistant" ? "Ari" : "나"}</strong>
                      <time>{formatTime(message.createdAt)}</time>
                      {message.model && <span>{message.model}</span>}
                    </div>
                    <div className="message-content">{message.content}</div>
                  </div>
                </article>
              ))}
              {mode === "work" && activeRun && <WorkRunCard run={activeRun} onApprove={approveRun} onCancel={cancelRun} busy={sending} />}
              {sending && mode === "chat" && (
                <article className="message assistant pending-message">
                  <div className="message-avatar"><Bot size={17} /></div>
                  <div className="message-body"><div className="thinking"><span /><span /><span /> Ari가 생각하고 있습니다</div></div>
                </article>
              )}
              <div ref={bottomRef} />
            </div>
          )}
        </div>

        <div className="composer-wrap">
          {error && <div className="error-banner"><XCircle size={16} /><span>{error}</span><button onClick={() => setError(undefined)} aria-label="오류 닫기"><X size={15} /></button></div>}
          <form className="composer" onSubmit={sendMessage}>
            <textarea
              value={composer}
              onChange={(event) => setComposer(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void sendMessage();
                }
              }}
              placeholder={mode === "chat" ? "Ari에게 메시지 보내기" : "완료할 업무와 원하는 결과를 설명하세요"}
              rows={1}
            />
            <div className="composer-footer">
              <div className="composer-tools">
                <button type="button" className="attach-button" aria-label="첨부 옵션" disabled title="파일 첨부는 Phase 3에서 지원됩니다."><Plus size={17} /></button>
                <button type="button" disabled title="파일 도구는 Phase 3에서 지원됩니다."><FileText size={15} /> 파일</button>
                <div className="composer-popover-anchor">
                  <button
                    type="button"
                    className="composer-pill"
                    onClick={() => { setPermissionsOpen((open) => !open); setModelsOpen(false); }}
                    aria-expanded={permissionsOpen}
                    aria-haspopup="menu"
                  ><ShieldCheck size={15} />{permissionLabel(state.settings?.localTools?.systemInfo ?? "ask")}<ChevronDown size={14} /></button>
                  {permissionsOpen && (
                    <div className="composer-popover permission-popover" role="menu" aria-label="로컬 도구 승인 방식">
                      <div className="popover-title"><span>로컬 도구 실행은 어떻게 승인할까요?</span></div>
                      <PermissionOption mode="ask" current={state.settings?.localTools?.systemInfo ?? "ask"} title="승인 요청" description="PC 정보 조회 전마다 확인합니다." onSelect={() => { void setSystemInfoPermission("ask"); setPermissionsOpen(false); }} />
                      <PermissionOption mode="auto" current={state.settings?.localTools?.systemInfo ?? "ask"} title="나 대신 승인" description="읽기 전용 PC 정보 조회는 자동으로 실행합니다." onSelect={() => { void setSystemInfoPermission("auto"); setPermissionsOpen(false); }} />
                      <PermissionOption mode="full" current={state.settings?.localTools?.systemInfo ?? "ask"} title="전체 권한" description="현재 등록된 로컬 도구를 자동으로 실행합니다." onSelect={() => { void setSystemInfoPermission("full"); setPermissionsOpen(false); }} />
                      <p className="popover-note">임의 명령 실행이나 파일 수정은 아직 제공하지 않습니다.</p>
                    </div>
                  )}
                </div>
                <div className="composer-popover-anchor">
                  <button
                    type="button"
                    className="composer-pill model-pill"
                    onClick={() => { setModelsOpen((open) => !open); setPermissionsOpen(false); setModelProviderId(selectedProvider?.id); }}
                    aria-expanded={modelsOpen}
                    aria-haspopup="menu"
                  ><Bot size={15} />{selectedModel ?? "자동 선택"}<ChevronDown size={14} /></button>
                  {modelsOpen && (
                    <div className="composer-popover model-popover" role="menu" aria-label="모델 설정">
                      <div className="popover-title"><span>모델 제공자</span><small>{selectedProvider?.label ?? "자동 선택"}</small></div>
                      <div className="model-options">
                        {selectableProviders.map((provider) => <button key={provider.id} type="button" className={`provider-choice ${provider.id === modelProviderId ? "selected" : ""}`} onMouseEnter={() => setModelProviderId(provider.id)} onFocus={() => setModelProviderId(provider.id)} onClick={() => setModelProviderId(provider.id)}><span>{provider.label}</span><ChevronRight size={16} /></button>)}
                        {selectableProviders.length === 0 && <p className="empty-list">연결된 모델이 없습니다. 실행 패널에서 연결 점검을 해주세요.</p>}
                      </div>
                      {modelProviderId && (() => {
                        const provider = selectableProviders.find((item) => item.id === modelProviderId);
                        if (!provider) return null;
                        const models = Array.from(new Set([...(provider.models ?? []), provider.model].filter(Boolean)));
                        const supportsChat = provider.roles?.includes("main") ?? true;
                        return <div className="model-submenu"><div><strong>{provider.label}</strong><small>{supportsChat ? "사용 가능한 모델" : "전문 Agent 전용"}</small></div>{models.map((model) => <button key={model} type="button" disabled={!supportsChat} className={provider.id === selectedProvider?.id && model === selectedModel ? "selected" : ""} onClick={() => void setModelSelection(provider.id, model)}><span>{model}</span>{provider.id === selectedProvider?.id && model === selectedModel && <Check size={16} />}</button>)}</div>;
                      })()}
                      <div className="popover-static-row"><span>추론 강도</span><small>Provider 기본값 사용</small></div>
                      <div className="popover-static-row"><span>속도</span><small>Provider 기본값 사용</small></div>
                      {selectableProviders[0] && <button type="button" className="popover-reset" onClick={() => void setModelSelection(selectableProviders[0].id, selectableProviders[0].model)}>기본값으로 재설정</button>}
                    </div>
                  )}
                </div>
                {mode === "work" && <span className="work-hint"><Waypoints size={14} /> 계획 승인 후 실행</span>}
              </div>
              <button className="send-button" type="submit" disabled={!composer.trim() || sending} aria-label={sending ? "응답 생성 중" : "메시지 보내기"}>
                {sending ? <Square size={14} fill="currentColor" /> : <ArrowUp size={18} />}
              </button>
            </div>
          </form>
          <p className="composer-note">Ari는 실수할 수 있습니다. 중요한 외부 작업은 승인 후 실행됩니다.</p>
        </div>
      </section>

      <aside className="inspector">
        <div className="inspector-header"><div><Activity size={17} /><strong>실행 상태</strong></div><button className="icon-button" onClick={() => setInspectorOpen(false)} aria-label="실행 패널 닫기"><X size={17} /></button></div>
        {activeRun ? (
          <RunInspector run={activeRun} />
        ) : (
          <div className="inspector-empty">
            <div><Waypoints size={22} /></div>
            <strong>Work 실행이 없습니다</strong>
            <p>Work 모드에서 목표를 맡기면 계획, 하위 Agent, 진행 상황이 여기에 표시됩니다.</p>
          </div>
        )}
        <div className="provider-panel">
          <div className="panel-heading provider-heading">
            <span>모델 경로</span>
            <div>
              <span>{enabledProviders}/{state.providers.length}</span>
              <button
                type="button"
                onClick={() => void diagnoseProviders()}
                disabled={diagnosingProviders}
                aria-busy={diagnosingProviders}
              >
                {diagnosingProviders && <LoaderCircle className="spin" size={11} />}
                {diagnosingProviders ? "점검 중" : "연결 점검"}
              </button>
            </div>
          </div>
          {state.providers.map((provider) => {
            const checkedAt = formatCheckedAt(provider.checkedAt);
            const detail = providerDetail(provider);
            return (
              <div className="provider-row" key={provider.id}>
                <span className={`provider-dot ${provider.status}`} aria-hidden="true" />
                <div className="provider-copy">
                  <strong>{provider.label}</strong>
                  <span className="provider-detail" title={detail}>{detail}</span>
                  {(provider.latencyMs !== undefined || checkedAt) && (
                    <small>
                      {provider.latencyMs !== undefined && `${provider.latencyMs.toLocaleString()}ms`}
                      {provider.latencyMs !== undefined && checkedAt && " · "}
                      {checkedAt && `${checkedAt} 점검`}
                    </small>
                  )}
                </div>
                <span className={`provider-state ${provider.status}`}>
                  {providerStatusLabel(provider.status)}
                </span>
              </div>
            );
          })}
        </div>
        <div className="usage-card">
          <div className="usage-title"><Gauge size={16} /><strong>이번 로컬 저장소</strong></div>
          <dl>
            <div><dt>요청</dt><dd>{state.usage?.requests ?? 0}</dd></div>
            <div><dt>입력 토큰</dt><dd>{(state.usage?.inputTokens ?? 0).toLocaleString()}</dd></div>
            <div><dt>출력 토큰</dt><dd>{(state.usage?.outputTokens ?? 0).toLocaleString()}</dd></div>
            <div><dt>전체 토큰</dt><dd>{(state.usage?.totalTokens ?? 0).toLocaleString()}</dd></div>
            <div><dt>예상 API 비용</dt><dd>${(state.usage?.estimatedCostUsd ?? 0).toFixed(3)}</dd></div>
          </dl>
          {(state.usage?.byProvider?.length ?? 0) > 0 && (
            <div className="usage-breakdown">
              <span>Provider별 사용량</span>
              {state.usage?.byProvider?.map((entry) => (
                <div className="usage-provider-row" key={entry.provider}>
                  <div><strong>{entry.provider}</strong><small>{entry.requests.toLocaleString()}회</small></div>
                  <span>{entry.totalTokens.toLocaleString()} tokens</span>
                  <b>${entry.estimatedCostUsd.toFixed(3)}</b>
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>

      {projectDialog && (
        <div className="modal-backdrop" onMouseDown={() => setProjectDialog(false)}>
          <form className="modal" onSubmit={createProject} onMouseDown={(event) => event.stopPropagation()}>
            <div className="modal-icon"><Folder size={21} /></div>
            <h2>새 프로젝트</h2>
            <p>관련 대화, 업무, 지침과 파일을 한곳에 모읍니다.</p>
            <label>프로젝트 이름<input autoFocus value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="예: 2026 사업계획" /></label>
            <div className="modal-actions"><button type="button" onClick={() => setProjectDialog(false)}>취소</button><button className="primary" type="submit">프로젝트 만들기</button></div>
          </form>
        </div>
      )}

      {renamingProject && (
        <AccessibleDialog title="프로젝트 이름 변경" onClose={() => setRenamingProject(undefined)}>
          <form onSubmit={renameProject}>
            <div className="modal-icon"><Pencil size={21} /></div>
            <h2>프로젝트 이름 변경</h2>
            <p>이 프로젝트의 기존 대화와 Work 기록은 그대로 유지됩니다.</p>
            <label>프로젝트 이름<input autoFocus value={renameValue} onChange={(event) => setRenameValue(event.target.value)} maxLength={80} /></label>
            <div className="modal-actions"><button type="button" onClick={() => setRenamingProject(undefined)}>취소</button><button className="primary" type="submit">저장</button></div>
          </form>
        </AccessibleDialog>
      )}

      {deletingProject && (
        <AccessibleDialog title="프로젝트 제거 확인" onClose={() => setDeletingProject(undefined)}>
          <div className="modal-icon"><Trash2 size={21} /></div>
          <h2>프로젝트를 제거할까요?</h2>
          <p>프로젝트의 대화와 완료된 Work 기록이 함께 삭제됩니다. 실행 중인 Work가 있거나 마지막 활성 프로젝트라면 서버가 삭제를 거절합니다.</p>
          <div className="modal-actions"><button type="button" onClick={() => setDeletingProject(undefined)}>취소</button><button className="danger-button" type="button" onClick={() => void deleteProject()}>제거하기</button></div>
        </AccessibleDialog>
      )}

      {searchOpen && (
        <div className="modal-backdrop search-backdrop" onMouseDown={() => setSearchOpen(false)}>
          <div className="search-dialog" onMouseDown={(event) => event.stopPropagation()}>
            <Search size={19} /><input autoFocus placeholder="대화와 프로젝트 검색" /><kbd>ESC</kbd>
          <div className="search-results"><p>최근 대화</p>{state.threads.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 5).map((thread) => <button key={thread.id} onClick={() => { selectThread(thread); setSearchOpen(false); }}><MessageSquareText size={15} />{thread.title}</button>)}</div>
          </div>
        </div>
      )}
      {pendingSystemApproval && (
        <AccessibleDialog title="PC 정보 조회 승인" onClose={() => setPendingSystemApproval(false)}>
          <div className="modal-icon"><ShieldCheck size={21} /></div>
          <h2>PC 정보 조회를 허용할까요?</h2>
          <p>서버가 내 PC에서 OS, CPU, 메모리, GPU, 디스크 여유 공간만 읽습니다. 파일, 환경 변수, 개인 계정 정보는 읽지 않습니다.</p>
          <div className="modal-actions">
            <button type="button" onClick={() => setPendingSystemApproval(false)}>거절</button>
            <button className="primary" type="button" onClick={() => { setPendingSystemApproval(false); void sendMessage(undefined, "system.info"); }}>허용하고 실행</button>
          </div>
        </AccessibleDialog>
      )}
    </main>
  );
}

function permissionLabel(permission: "ask" | "auto" | "full" | "deny") {
  return ({ ask: "승인 요청", auto: "나 대신 승인", full: "전체 권한", deny: "권한 차단" })[permission];
}

function PermissionOption({
  mode,
  current,
  title,
  description,
  onSelect,
}: {
  mode: "ask" | "auto" | "full";
  current: "ask" | "auto" | "full" | "deny";
  title: string;
  description: string;
  onSelect: () => void;
}) {
  return (
    <button type="button" className="permission-option" role="menuitemradio" aria-checked={current === mode} onClick={onSelect}>
      <ShieldCheck size={24} /><span><strong>{title}</strong><small>{description}</small></span>{current === mode && <Check size={20} />}
    </button>
  );
}

function WorkRunCard({ run, onApprove, onCancel, busy }: { run: RunView; onApprove: () => void; onCancel: () => void; busy: boolean }) {
  const tasks = runTasks(run);
  return (
    <section className="work-card">
      <header>
        <div className={`run-status-icon ${run.status}`}><StatusIcon status={run.status} /></div>
        <div><span>ARI WORK</span><h2>{runHeadline(run.status)}</h2></div>
        <span className={`status-badge ${run.status}`}>{statusLabel(run.status)}</span>
      </header>
      {run.plan && !Array.isArray(run.plan) && run.plan.summary && <p className="plan-summary">{run.plan.summary}</p>}
      <div className="task-list">
        {tasks.map((task, index) => (
          <div className={`task-item ${task.status}`} key={task.id}>
            <div className="task-index">{task.status === "completed" ? <Check size={14} /> : index + 1}</div>
            <div><strong>{task.title}</strong><p>{task.description}</p><span>{task.agent ?? task.role ?? "specialist"}</span></div>
            <StatusIcon status={task.status} />
          </div>
        ))}
      </div>
      {run.status === "awaiting_approval" && (
        <div className="approval-row">
          <div><ShieldCheck size={17} /><span>계획만 승인합니다. 외부 변경은 별도 승인을 요청합니다.</span></div>
          <button onClick={onApprove} disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />} 승인하고 실행</button>
        </div>
      )}
      {!terminalRunStatuses.has(run.status) && run.status !== "awaiting_approval" && <button className="cancel-run" onClick={onCancel}><Square size={12} fill="currentColor" /> 실행 중지</button>}
    </section>
  );
}

function RunInspector({ run }: { run: RunView }) {
  const tasks = runTasks(run);
  return (
    <div className="run-inspector">
      <div className="run-overview">
        <span className={`status-badge ${run.status}`}>{statusLabel(run.status)}</span>
        <h3>{run.objective}</h3>
        <p>{tasks.filter((task) => task.status === "completed").length}/{tasks.length} 단계 완료</p>
        <div className="progress"><span style={{ width: `${tasks.length ? (tasks.filter((task) => task.status === "completed").length / tasks.length) * 100 : 8}%` }} /></div>
      </div>
      <div className="timeline">
        <div className="panel-heading"><span>타임라인</span><Clock3 size={14} /></div>
        {(run.events ?? []).slice().reverse().map((event) => (
          <div className="timeline-event" key={event.id}>
            <span className="timeline-dot" />
            <div><strong>{event.label ?? event.type ?? "진행"}</strong><p>{event.message}</p><time>{formatTime(event.createdAt)}</time></div>
          </div>
        ))}
        {(run.events ?? []).length === 0 && <p className="empty-list">첫 실행 이벤트를 기다리고 있습니다.</p>}
      </div>
    </div>
  );
}

function statusLabel(status: RunStatus) {
  const labels: Record<RunStatus, string> = {
    planning: "계획 중",
    awaiting_approval: "승인 대기",
    queued: "대기 중",
    running: "실행 중",
    verifying: "검증 중",
    synthesizing: "정리 중",
    completed: "완료",
    failed: "실패",
    cancelled: "취소됨",
    interrupted: "중단됨",
  };
  return labels[status];
}

function runHeadline(status: RunStatus) {
  if (status === "awaiting_approval") return "실행 계획을 준비했습니다";
  if (status === "completed") return "업무를 완료했습니다";
  if (status === "failed") return "업무를 완료하지 못했습니다";
  if (status === "cancelled") return "업무가 취소되었습니다";
  if (status === "interrupted") return "업무 실행이 중단되었습니다";
  return "업무를 진행하고 있습니다";
}
