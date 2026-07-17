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
  FolderOpen,
  Gauge,
  LoaderCircle,
  Menu,
  MessageSquarePlus,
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
import {
  FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ResolvedModelSelection, SelectableModelCatalogEntry } from "@/core/types";
import { AccessibleDialog } from "./AccessibleDialog";
import { SettingsApp } from "./SettingsApp";
import { ProjectWorkspaceSettings, WorkspaceFilesPanel } from "./WorkspaceFilesPanel";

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
  description?: string;
  sensitivity?: "public" | "internal" | "confidential";
  status: "active" | "archived";
  pinnedAt?: string;
  updatedAt: string;
}

interface ThreadView {
  id: string;
  projectId: string;
  title: string;
  mode: Mode;
  status: "active" | "archived";
  pinnedAt?: string;
  temporary?: boolean;
  expiresAt?: string;
  updatedAt: string;
}

interface SearchResultView {
  thread: ThreadView;
  matched: "title" | "message";
  snippet: string;
}

interface MessageView {
  id: string;
  threadId: string;
  role: "user" | "assistant" | "system";
  content: string;
  provider?: string;
  model?: string;
  status?: "pending" | "streaming" | "completed" | "failed";
  error?: string;
  metadata?: Record<string, unknown>;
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
type ReasoningEffort = "auto" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

const reasoningEffortLabels: Record<ReasoningEffort, string> = {
  auto: "자동", minimal: "최소", low: "낮음", medium: "보통", high: "높음", xhigh: "매우 높음", max: "최대", ultra: "울트라",
};

interface ProviderView {
  id: string;
  label: string;
  kind?: string;
  available?: boolean;
  ready?: boolean;
  status: ProviderHealth;
  model?: string;
  models?: string[];
  reasoningEfforts?: Record<string, ReasoningEffort[]>;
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
  measuredRequests?: number;
  costMeasuredRequests?: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

interface SettingsView {
  theme?: "system" | "light" | "dark";
  language?: "ko-KR" | "en-US";
  timezone?: string;
  accessibility?: { reducedMotion: boolean; highContrast: boolean; fontScale: "normal" | "large" | "larger" };
  routing?: { profile: "auto" | "local-first" | "fast" | "deep"; localOnly: boolean };
  localTools?: { systemInfo: "ask" | "auto" | "full" | "deny" };
  modelSelection?: { providerId?: string; model?: string; reasoningEffort?: ReasoningEffort };
  ui?: { lastActiveProjectId?: string };
}

interface BootstrapState {
  projects: ProjectView[];
  threads: ThreadView[];
  messages: MessageView[];
  runs: RunView[];
  providers: ProviderView[];
  /** Server-filtered models that can actually handle Main/Chat dispatch (plus explicit Demo mode only). */
  modelCatalog: SelectableModelCatalogEntry[];
  defaultModelSelection?: ResolvedModelSelection;
  settings?: SettingsView;
  usage?: {
    requests?: number;
    measuredRequests?: number;
    unavailableRequests?: number;
    costMeasuredRequests?: number;
    costUnavailableRequests?: number;
    sources?: Array<"provider_reported" | "cli_reported" | "estimated" | "unavailable">;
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
  modelCatalog: [],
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

function metadataText(message: MessageView, key: string) {
  const value = message.metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function elapsedLabel(startedAt: string | undefined, now: number) {
  const started = startedAt ? new Date(startedAt).getTime() : Number.NaN;
  const seconds = Number.isFinite(started) ? Math.max(0, Math.floor((now - started) / 1000)) : 0;
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}분 ${String(seconds % 60).padStart(2, "0")}초` : `${seconds}초`;
}

function cleanError(error: unknown) {
  return error instanceof Error ? error.message : "요청을 완료하지 못했습니다.";
}

function byPinnedAndUpdated<T extends { pinnedAt?: string; updatedAt: string; id: string }>(left: T, right: T) {
  return (
    Number(Boolean(right.pinnedAt)) - Number(Boolean(left.pinnedAt)) ||
    right.updatedAt.localeCompare(left.updatedAt) ||
    left.id.localeCompare(right.id)
  );
}

function handleMenuKeys(event: ReactKeyboardEvent<HTMLElement>, close: () => void) {
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[role='menuitem']"));
  const current = items.indexOf(document.activeElement as HTMLElement);
  if (event.key === "Escape") {
    event.preventDefault();
    const trigger = event.currentTarget.parentElement?.querySelector<HTMLElement>("[aria-haspopup='menu']");
    close();
    queueMicrotask(() => trigger?.focus());
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const next = event.key === "Home"
    ? 0
    : event.key === "End"
      ? items.length - 1
      : event.key === "ArrowDown"
        ? (current + 1 + items.length) % items.length
        : (current - 1 + items.length) % items.length;
  items[next]?.focus();
}

function requestsSystemInfo(content: string) {
  return /(?:pc|컴퓨터|시스템).{0,18}(?:정보|사양|info(?:rmation)?|spec(?:ification)?s?)|(?:cpu|ram|gpu|hardware).{0,18}(?:정보|사양|info(?:rmation)?|spec(?:ification)?s?)|현재.{0,12}(?:pc|컴퓨터).{0,12}(?:정보|사양)|system\s+(?:info(?:rmation)?|spec(?:ification)?s?)/i.test(content);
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
  const [sendingStartedAt, setSendingStartedAt] = useState<string>();
  const [error, setError] = useState<string>();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorView, setInspectorView] = useState<"run" | "files">("run");
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const [projectDialog, setProjectDialog] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchProjectId, setSearchProjectId] = useState("all");
  const [searchStatus, setSearchStatus] = useState<"active" | "archived" | "all">("active");
  const [searchMode, setSearchMode] = useState<Mode | "all">("all");
  const [searchResults, setSearchResults] = useState<SearchResultView[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchIndex, setSearchIndex] = useState(0);
  const [sidebarView, setSidebarView] = useState<"projects" | "archive">("projects");
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [diagnosingProviders, setDiagnosingProviders] = useState(false);
  const [pendingSystemApproval, setPendingSystemApproval] = useState(false);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [modelProviderId, setModelProviderId] = useState<string>();
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [projectMenuId, setProjectMenuId] = useState<string>();
  const [threadMenuId, setThreadMenuId] = useState<string>();
  const [renamingProject, setRenamingProject] = useState<ProjectView>();
  const [renameValue, setRenameValue] = useState("");
  const [deletingProject, setDeletingProject] = useState<ProjectView>();
  const [editingProject, setEditingProject] = useState<ProjectView>();
  const [projectDescription, setProjectDescription] = useState("");
  const [projectInstructions, setProjectInstructions] = useState("");
  const [projectSensitivity, setProjectSensitivity] = useState<"public" | "internal" | "confidential">("internal");
  const [renamingThread, setRenamingThread] = useState<ThreadView>();
  const [threadRenameValue, setThreadRenameValue] = useState("");
  const [movingThread, setMovingThread] = useState<ThreadView>();
  const [movingThreadProjectId, setMovingThreadProjectId] = useState("");
  const [deletingThread, setDeletingThread] = useState<ThreadView>();
  const [workFeedbackMode, setWorkFeedbackMode] = useState<"revise" | "reject">();
  const [workFeedback, setWorkFeedback] = useState("");
  const [clock, setClock] = useState(() => Date.now());
  const bottomRef = useRef<HTMLDivElement>(null);
  const activeTemporaryThreadRef = useRef<string | undefined>(undefined);
  const activeProjectIdRef = useRef<string | undefined>(undefined);
  const activeThreadIdRef = useRef<string | undefined>(undefined);

  const loadState = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const temporaryThreadId = activeTemporaryThreadRef.current;
      const bootstrapUrl = temporaryThreadId
        ? `/api/bootstrap?temporaryThreadId=${encodeURIComponent(temporaryThreadId)}`
        : "/api/bootstrap";
      const next = await requestJson<BootstrapState>(bootstrapUrl, { cache: "no-store" });
      setState({ ...emptyState, ...next });
      const selectedProjectId = activeProjectIdRef.current && next.projects.some((project) => project.id === activeProjectIdRef.current)
        ? activeProjectIdRef.current
        : next.projects.find((project) => project.id === next.settings?.ui?.lastActiveProjectId)?.id ?? next.projects[0]?.id;
      const currentThread = next.threads.find((thread) => thread.id === activeThreadIdRef.current && thread.projectId === selectedProjectId);
      const selectedThread = currentThread ?? next.threads
        .filter((thread) => thread.projectId === selectedProjectId && thread.status === "active" && !thread.temporary)
        .sort(byPinnedAndUpdated)[0];
      setActiveProjectId(selectedProjectId);
      setActiveThreadId(selectedThread?.id);
      if (selectedThread) setMode(selectedThread.mode);
      if (!quiet) setError(undefined);
    } catch (loadError) {
      setError(cleanError(loadError));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => { activeProjectIdRef.current = activeProjectId; }, [activeProjectId]);
  useEffect(() => { activeThreadIdRef.current = activeThreadId; }, [activeThreadId]);

  useEffect(() => {
    queueMicrotask(() => void loadState());
  }, [loadState]);

  useEffect(() => {
    const settings = state.settings;
    if (!settings) return;
    if (settings.theme) document.documentElement.dataset.theme = settings.theme;
    if (settings.language) document.documentElement.lang = settings.language;
    if (settings.accessibility) {
      document.documentElement.dataset.fontScale = settings.accessibility.fontScale;
      document.documentElement.dataset.highContrast = String(settings.accessibility.highContrast);
      document.documentElement.dataset.reducedMotion = String(settings.accessibility.reducedMotion);
    }
  }, [state.settings]);

  const activeProject = state.projects.find((project) => project.id === activeProjectId);
  const activeThread = state.threads.find((thread) => thread.id === activeThreadId);
  const messages = state.messages
    .filter((message) => message.threadId === activeThreadId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const activeRun = state.runs
    .filter((run) => run.threadId === activeThreadId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const activeProjects = state.projects.filter((project) => project.status === "active").sort(byPinnedAndUpdated);
  const archivedProjects = state.projects.filter((project) => project.status === "archived").sort(byPinnedAndUpdated);
  const archivedThreadProjectIds = new Set(
    state.threads.filter((thread) => !thread.temporary && thread.status === "archived").map((thread) => thread.projectId),
  );
  const visibleProjects = sidebarView === "archive"
    ? state.projects.filter((project) => project.status === "archived" || archivedThreadProjectIds.has(project.id)).sort(byPinnedAndUpdated)
    : activeProjects;
  // Diagnostics include environment compatibility adapters and unavailable providers.
  // The composer deliberately consumes only the server-filtered execution catalog,
  // then applies the active Project sensitivity and immutable thread mode.
  const activeSensitivity = activeProject?.sensitivity ?? "internal";
  const selectableProviders = state.modelCatalog
    .map((provider) => ({
      ...provider,
      models: provider.models.filter((model) =>
        catalogModelSupports(model, mode) &&
        catalogAllowsSensitivity(provider.maxSensitivity, activeSensitivity)),
    }))
    .filter((provider) => provider.models.length > 0);
  const catalogBlockedByContext = state.modelCatalog.length > 0 && selectableProviders.length === 0;
  const serverDefaultSelection = state.defaultModelSelection;
  const serverDefaultProvider = selectableProviders.find(
    (provider) => provider.id === serverDefaultSelection?.providerId,
  );
  const serverDefaultModel = serverDefaultProvider?.models.find(
    (model) => model.id === serverDefaultSelection?.model,
  );
  const fallbackProvider = selectableProviders[0];
  const fallbackModel = fallbackProvider?.models[0];
  const resolvedModelSelection: ResolvedModelSelection | undefined = serverDefaultProvider && serverDefaultModel
    ? serverDefaultSelection
    : fallbackProvider && fallbackModel
      ? {
          providerId: fallbackProvider.id,
          model: fallbackModel.id,
          reasoningEffort: "auto",
          source: fallbackProvider.source === "demo" ? "demo" : "catalog",
        }
      : undefined;
  const selectedProvider = selectableProviders.find(
    (provider) => provider.id === resolvedModelSelection?.providerId,
  );
  const selectedModel = selectedProvider?.models.find(
    (model) => model.id === resolvedModelSelection?.model,
  );
  const selectedReasoningOptions = selectedModel?.reasoningEfforts ?? [];
  const persistedReasoningEffort = resolvedModelSelection?.reasoningEffort ?? "auto";
  const selectedReasoningEffort = persistedReasoningEffort === "auto"
    || selectedReasoningOptions.includes(persistedReasoningEffort)
    ? persistedReasoningEffort
    : "auto";
  const hasModelSelection = Boolean(selectedProvider && selectedModel);
  const visibleModelProviderId = modelProviderId && state.modelCatalog.some((provider) => provider.id === modelProviderId)
    ? modelProviderId
    : selectedProvider?.id ?? state.modelCatalog[0]?.id;
  const hasPendingChat = messages.some((message) => message.status === "pending" || message.status === "streaming");

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, activeRun?.status]);

  useEffect(() => {
    const workActive = activeRun && !terminalRunStatuses.has(activeRun.status) && activeRun.status !== "awaiting_approval";
    if (!workActive && !sending && !hasPendingChat) return;
    const timer = window.setInterval(() => {
      setClock(Date.now());
      void loadState(true);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeRun, hasPendingChat, loadState, sending]);

  useEffect(() => {
    const compact = window.matchMedia("(max-width: 850px)");
    const applyCompactLayout = () => {
      if (!compact.matches) return;
      setSidebarOpen(false);
      setInspectorOpen(false);
    };
    queueMicrotask(applyCompactLayout);
    compact.addEventListener("change", applyCompactLayout);
    return () => compact.removeEventListener("change", applyCompactLayout);
  }, []);

  useEffect(() => {
    if (!searchOpen || !searchQuery.trim()) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSearching(true);
      const parameters = new URLSearchParams({ q: searchQuery.trim(), status: searchStatus, limit: "30" });
      if (searchProjectId !== "all") parameters.set("projectId", searchProjectId);
      if (searchMode !== "all") parameters.set("mode", searchMode);
      void requestJson<{ results: SearchResultView[] }>(`/api/search?${parameters.toString()}`, {
        cache: "no-store",
        signal: controller.signal,
      })
        .then((result) => {
          setSearchResults(result.results);
          setSearchIndex(0);
        })
        .catch((searchError) => {
          if (!controller.signal.aborted) setError(cleanError(searchError));
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searchMode, searchOpen, searchProjectId, searchQuery, searchStatus]);

  const enabledProviders = useMemo(
    () => state.providers.filter(providerReady).length,
    [state.providers],
  );
  const hasMeasuredUsage = (state.usage?.measuredRequests ?? 0) > 0;
  const hasMeasuredCost = (state.usage?.costMeasuredRequests ?? 0) > 0;

  const createThread = useCallback(async (targetMode = mode, temporary = false) => {
    if (!activeProjectId) throw new Error("먼저 프로젝트를 만들어 주세요.");
    const result = await requestJson<{ thread: ThreadView }>("/api/threads", {
      method: "POST",
      body: JSON.stringify({ projectId: activeProjectId, mode: targetMode, ...(temporary ? { temporary: true } : {}) }),
    });
    setMode(targetMode);
    setActiveThreadId(result.thread.id);
    if (temporary) {
      activeTemporaryThreadRef.current = result.thread.id;
      setState((current) => ({ ...current, threads: [...current.threads, result.thread] }));
    } else {
      activeTemporaryThreadRef.current = undefined;
      await loadState(true);
    }
    // loadState may still observe the previous active-thread ref. Re-assert the
    // newly created session so a Chat -> Work switch cannot snap back to Chat.
    setMode(targetMode);
    setActiveThreadId(result.thread.id);
    return result.thread;
  }, [activeProjectId, loadState, mode]);

  const beginThread = useCallback((targetMode = mode, temporary = false) => {
    void createThread(targetMode, temporary).catch((threadError) => setError(cleanError(threadError)));
  }, [createThread, mode]);

  const beginDraft = useCallback((targetMode = mode) => {
    activeTemporaryThreadRef.current = undefined;
    setMode(targetMode);
    setActiveThreadId(undefined);
    setComposer("");
    setError(undefined);
  }, [mode]);

  async function sendMessage(event?: FormEvent, toolApproval?: "system.info") {
    event?.preventDefault();
    const content = composer.trim();
    if (!content || sending) return;
    const systemInfoRequested = mode === "chat" && requestsSystemInfo(content);
    if (!systemInfoRequested && (!selectedProvider || !selectedModel)) {
      setError("사용 가능한 모델을 선택하세요. 등록된 모델이 없다면 설정에서 모델 공급자를 먼저 연결하세요.");
      setPermissionsOpen(false);
      setModelsOpen(true);
      setModelProviderId(selectableProviders[0]?.id);
      return;
    }
    const permission = state.settings?.localTools?.systemInfo ?? "ask";
    if (systemInfoRequested && permission === "deny") {
      setError("PC 정보 조회는 채팅 권한 설정에서 차단되어 있습니다.");
      return;
    }
    if (systemInfoRequested && permission === "ask" && toolApproval !== "system.info") {
      setPendingSystemApproval(true);
      return;
    }
    const optimisticCreatedAt = new Date();
    setSending(true);
    setSendingStartedAt(optimisticCreatedAt.toISOString());
    setClock(optimisticCreatedAt.getTime());
    setError(undefined);
    setComposer("");

    try {
      const thread = activeThread && activeThread.mode === mode ? activeThread : await createThread(mode);
      const optimistic: MessageView = {
        id: `optimistic-${optimisticCreatedAt.getTime()}`,
        threadId: thread.id,
        role: "user",
        content,
        createdAt: optimisticCreatedAt.toISOString(),
      };
      setState((current) => ({ ...current, messages: [...current.messages, optimistic] }));
      await requestJson(`/api/threads/${thread.id}/messages`, {
        method: "POST",
        body: JSON.stringify({
          content,
          ...(toolApproval ? { toolApproval } : {}),
          ...(!systemInfoRequested && selectedProvider && selectedModel ? {
            preferredProvider: selectedProvider.id,
            preferredModel: selectedModel.id,
            reasoningEffort: selectedReasoningEffort,
          } : {}),
        }),
      });
      setActiveThreadId(thread.id);
      await loadState(true);
    } catch (sendError) {
      setError(cleanError(sendError));
      await loadState(true);
    } finally {
      setSending(false);
      setSendingStartedAt(undefined);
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

  async function setModelSelection(providerId: string, modelId: string, reasoningEffort?: ReasoningEffort) {
    try {
      const provider = selectableProviders.find((item) => item.id === providerId);
      const model = provider?.models.find((item) => item.id === modelId);
      if (!provider || !model) throw new Error("선택한 모델은 현재 사용 가능한 Registry catalog에 없습니다.");
      const supported = model.reasoningEfforts;
      const previous = resolvedModelSelection?.reasoningEffort;
      const nextReasoning = reasoningEffort ?? (
        previous && previous !== "auto" && supported.includes(previous)
          ? previous
          : supported.includes("medium") ? "medium" : "auto"
      );
      const result = await requestJson<{ settings: SettingsView }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ modelSelection: { providerId, model: modelId, reasoningEffort: nextReasoning } }),
      });
      setState((current) => ({
        ...current,
        settings: result.settings,
        defaultModelSelection: {
          providerId,
          model: modelId,
          reasoningEffort: nextReasoning,
          source: "settings",
        },
      }));
      setModelsOpen(false);
    } catch (settingsError) {
      setError(cleanError(settingsError));
    }
  }

  async function restoreAgentDefaultModel() {
    try {
      await requestJson<{ settings: SettingsView }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ modelSelection: {} }),
      });
      setModelsOpen(false);
      await loadState(true);
    } catch (settingsError) {
      setError(cleanError(settingsError));
    }
  }

  async function selectProject(projectId: string) {
    setPermissionsOpen(false);
    setModelsOpen(false);
    setProjectMenuId(undefined);
    setThreadMenuId(undefined);
    setProjectPickerOpen(false);
    activeTemporaryThreadRef.current = undefined;
    setActiveProjectId(projectId);
    const latestThread = state.threads
      .filter((thread) => thread.projectId === projectId && thread.status === "active" && !thread.temporary)
      .sort(byPinnedAndUpdated)[0];
    setActiveThreadId(latestThread?.id);
    if (latestThread) setMode(latestThread.mode);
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

  async function updateThread(threadId: string, body: Record<string, unknown>) {
    const result = await requestJson<{ thread: ThreadView }>(`/api/threads/${threadId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    setState((current) => ({
      ...current,
      threads: current.threads.map((thread) => thread.id === result.thread.id ? result.thread : thread),
    }));
    return result.thread;
  }

  async function quickUpdateThread(threadId: string, body: Record<string, unknown>) {
    try {
      const updated = await updateThread(threadId, body);
      if (body.archived === false) {
        setSidebarView("projects");
        setExpandedProjects((current) => ({ ...current, [updated.projectId]: true }));
        selectThread(updated);
      }
    } catch (threadError) {
      setError(cleanError(threadError));
    }
  }

  async function downloadExport(scope: "project" | "thread", id: string, format: "json" | "markdown") {
    try {
      const parameters = new URLSearchParams({ scope, id, format });
      const response = await fetch(`/api/data/export?${parameters.toString()}`, { cache: "no-store" });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error ?? `HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = `ari-${scope}-export.${format === "markdown" ? "md" : "json"}`;
      anchor.click();
      URL.revokeObjectURL(href);
    } catch (exportError) {
      setError(cleanError(exportError));
    }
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

  async function saveProjectSettings(event: FormEvent) {
    event.preventDefault();
    if (!editingProject || !renameValue.trim()) return;
    try {
      await updateProject(editingProject.id, {
        name: renameValue.trim(),
        description: projectDescription.trim(),
        instructions: projectInstructions.trim(),
        sensitivity: projectSensitivity,
      });
      setEditingProject(undefined);
    } catch (projectError) {
      setError(cleanError(projectError));
    }
  }

  function openProjectSettings(project: ProjectView) {
    setRenameValue(project.name);
    setProjectDescription(project.description ?? "");
    setProjectInstructions(project.instructions ?? "");
    setProjectSensitivity(project.sensitivity ?? "internal");
    setEditingProject(project);
    setProjectMenuId(undefined);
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

  async function renameThreadSubmit(event: FormEvent) {
    event.preventDefault();
    if (!renamingThread || !threadRenameValue.trim()) return;
    try {
      await updateThread(renamingThread.id, { title: threadRenameValue.trim() });
      setRenamingThread(undefined);
    } catch (threadError) {
      setError(cleanError(threadError));
    }
  }

  async function moveThreadSubmit(event: FormEvent) {
    event.preventDefault();
    if (!movingThread || !movingThreadProjectId) return;
    try {
      const thread = await updateThread(movingThread.id, { projectId: movingThreadProjectId });
      setMovingThread(undefined);
      setActiveProjectId(thread.projectId);
      await loadState(true);
    } catch (threadError) {
      setError(cleanError(threadError));
    }
  }

  async function deleteThread() {
    if (!deletingThread) return;
    try {
      await requestJson(`/api/threads/${deletingThread.id}`, { method: "DELETE" });
      if (deletingThread.id === activeThreadId) setActiveThreadId(undefined);
      setDeletingThread(undefined);
      await loadState(true);
    } catch (threadError) {
      setError(cleanError(threadError));
    }
  }

  async function closeTemporaryThread() {
    if (!activeThread?.temporary) return;
    try {
      await requestJson(`/api/threads/${activeThread.id}`, { method: "DELETE" });
      activeTemporaryThreadRef.current = undefined;
      setActiveThreadId(undefined);
      await loadState(true);
    } catch (threadError) {
      setError(cleanError(threadError));
    }
  }

  function selectThread(thread: ThreadView) {
    setPermissionsOpen(false);
    setModelsOpen(false);
    setThreadMenuId(undefined);
    activeTemporaryThreadRef.current = thread.temporary ? thread.id : undefined;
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

  async function submitPlanFeedback(event: FormEvent) {
    event.preventDefault();
    if (!activeRun || !workFeedbackMode || !workFeedback.trim()) return;
    setSending(true);
    try {
      await requestJson(`/api/runs/${activeRun.id}/plan-feedback`, {
        method: "POST",
        body: JSON.stringify({ action: workFeedbackMode, feedback: workFeedback.trim() }),
      });
      setWorkFeedbackMode(undefined);
      setWorkFeedback("");
      await loadState(true);
    } catch (feedbackError) {
      setError(cleanError(feedbackError));
    } finally {
      setSending(false);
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

  function openThreadRename(thread: ThreadView) {
    setThreadRenameValue(thread.title);
    setRenamingThread(thread);
    setThreadMenuId(undefined);
  }

  function openThreadMove(thread: ThreadView) {
    setMovingThreadProjectId(thread.projectId);
    setMovingThread(thread);
    setThreadMenuId(undefined);
  }

  function openSidebar() {
    if (window.matchMedia("(max-width: 850px)").matches) setInspectorOpen(false);
    setSidebarOpen(true);
  }

  function closeSettings() {
    if (settingsDirty && !window.confirm("저장하지 않은 설정 변경사항을 버리고 설정을 닫을까요?")) return;
    setSettingsDirty(false);
    setSettingsOpen(false);
    // Registry mutations are committed independently from the general settings form.
    // Refresh again on close so the composer never keeps an obsolete model catalog.
    void loadState(true);
  }

  function toggleInspector() {
    setInspectorView("run");
    setInspectorOpen((open) => {
      const next = !open;
      if (next && window.matchMedia("(max-width: 850px)").matches) setSidebarOpen(false);
      return next;
    });
  }

  function openFiles() {
    setInspectorView("files");
    setInspectorOpen(true);
    if (window.matchMedia("(max-width: 850px)").matches) setSidebarOpen(false);
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.key.toLocaleLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(true);
      }
      if (event.key.toLocaleLowerCase() === "n") {
        event.preventDefault();
        beginDraft(mode);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [beginDraft, mode]);

  const starterCards = [
    { icon: <FileText size={18} />, title: "내용을 요약해줘", copy: "아래에 붙여 넣을 내용을 핵심 쟁점과 다음 행동 중심으로 정리해줘." },
    { icon: <Waypoints size={18} />, title: "업무를 계획해줘", copy: "목표를 달성하기 위한 실행 계획을 만들고 필요한 하위 업무를 나눠줘." },
    { icon: <Gauge size={18} />, title: "선택지를 비교해줘", copy: "선택지들을 비용, 효과, 위험 기준으로 비교하고 추천해줘." },
  ];
  const displayedSearchResults = searchQuery.trim()
    ? searchResults
    : state.threads
      .filter((thread) => !thread.temporary && (searchStatus === "all" || thread.status === searchStatus) && (searchProjectId === "all" || thread.projectId === searchProjectId) && (searchMode === "all" || thread.mode === searchMode))
      .sort(byPinnedAndUpdated)
      .slice(0, 8)
      .map((thread) => ({ thread, matched: "title" as const, snippet: "최근 대화" }));

  return (
    <main className={`app-shell ${sidebarOpen ? "" : "sidebar-collapsed"} ${inspectorOpen ? "" : "inspector-collapsed"} ${inspectorView === "files" ? "files-inspector" : ""}`}>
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

        <button className="new-task" disabled={loading || !activeProjectId} onClick={() => beginDraft(mode)}>
          <Plus size={17} />
          <span>새 작업</span>
          <kbd>Ctrl N</kbd>
        </button>

        <nav className="primary-nav">
          <button className="nav-row" onClick={() => setSearchOpen(true)}><Search size={17} /><span>검색</span></button>
          <button className="nav-row" type="button" disabled={loading || !activeProjectId} onClick={() => beginThread("chat", true)}><ShieldCheck size={17} /><span>Temporary Chat</span></button>
          <button className="nav-row" type="button" disabled title="실행 활동 통합 화면은 Phase 4에서 제공됩니다."><Activity size={17} /><span>활동 · Phase 4</span></button>
          <button className={`nav-row ${sidebarView === "archive" ? "active" : ""}`} type="button" onClick={() => setSidebarView((view) => view === "archive" ? "projects" : "archive")}><Archive size={17} /><span>{sidebarView === "archive" ? "프로젝트로 돌아가기" : "보관함"}</span></button>
        </nav>

        <div className="sidebar-section projects-section">
          <div className="section-heading">
            <span>{sidebarView === "archive" ? "보관함" : "프로젝트"}</span>
            <button className="mini-button" onClick={() => setProjectDialog(true)} aria-label="프로젝트 추가"><Plus size={15} /></button>
          </div>
          <div className="project-list">
            {visibleProjects.map((project) => (
              <div className="project-tree" key={project.id}>
                <div className={`project-row ${project.id === activeProjectId ? "active" : ""}`}>
                  <button
                    className="project-name-button"
                    onClick={() => void selectProject(project.id)}
                    title={`${project.name}\n${project.description || "설명 없음"}\n${project.status === "active" ? "활성" : "보관됨"} · 최근 수정 ${new Date(project.updatedAt).toLocaleString("ko-KR")}`}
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
                      <div className="project-menu" role="menu" aria-label={`${project.name} 설정`} onKeyDown={(event) => handleMenuKeys(event, () => setProjectMenuId(undefined))}>
                        <button autoFocus type="button" role="menuitem" onClick={() => { void updateProject(project.id, { pinned: !project.pinnedAt }); setProjectMenuId(undefined); }}><Pin size={16} />{project.pinnedAt ? "프로젝트 고정 해제" : "프로젝트 고정"}</button>
                        <button type="button" role="menuitem" onClick={() => openProjectSettings(project)}><Settings2 size={16} />프로젝트 설정</button>
                        <button type="button" role="menuitem" onClick={() => { setRenameValue(project.name); setRenamingProject(project); setProjectMenuId(undefined); }}><Pencil size={16} />프로젝트 이름 변경</button>
                        <button type="button" role="menuitem" onClick={() => { void updateProject(project.id, { archived: project.status !== "archived" }); setProjectMenuId(undefined); }}><Archive size={16} />{project.status === "archived" ? "프로젝트 복원" : "작업 보관"}</button>
                        <button type="button" role="menuitem" onClick={() => { void downloadExport("project", project.id, "json"); setProjectMenuId(undefined); }}><FileText size={16} />JSON 내보내기</button>
                        <button type="button" role="menuitem" onClick={() => { void downloadExport("project", project.id, "markdown"); setProjectMenuId(undefined); }}><FileText size={16} />Markdown 내보내기</button>
                        <button type="button" role="menuitem" className="danger" onClick={() => { setDeletingProject(project); setProjectMenuId(undefined); }}><Trash2 size={16} />제거하기</button>
                      </div>
                    )}
                  </div>
                  <button
                    className="project-new-thread"
                    type="button"
                    aria-label={`${project.name}에서 새 대화`}
                    title="새 대화"
                    onClick={() => void selectProject(project.id).then(() => beginDraft("chat"))}
                  ><MessageSquarePlus size={16} /></button>
                </div>
                {expandedProjects[project.id] === true && (
                  <div className="project-conversation-list">
                    {state.threads
                      .filter((thread) => thread.projectId === project.id && !thread.temporary && thread.status === (sidebarView === "archive" ? "archived" : "active"))
                      .sort(byPinnedAndUpdated)
                      .map((thread) => (
                        <div className="conversation-item" key={thread.id}>
                          <button className={`conversation-row ${thread.id === activeThreadId ? "active" : ""}`} onClick={() => selectThread(thread)}>
                            {thread.mode === "work" ? <Waypoints size={14} /> : <MessageSquareText size={14} />}
                            <span>{thread.title}</span>
                            {thread.pinnedAt && <Pin size={12} aria-label="고정됨" />}
                          </button>
                          <div className="project-menu-anchor">
                            <button className="thread-menu-trigger" type="button" aria-label={`${thread.title} 추가 작업`} aria-haspopup="menu" aria-expanded={threadMenuId === `sidebar:${thread.id}`} onClick={() => setThreadMenuId((current) => current === `sidebar:${thread.id}` ? undefined : `sidebar:${thread.id}`)}><MoreHorizontal size={14} /></button>
                            {threadMenuId === `sidebar:${thread.id}` && <ThreadMenu thread={thread} projects={activeProjects} close={() => setThreadMenuId(undefined)} updateThread={quickUpdateThread} exportData={downloadExport} rename={() => openThreadRename(thread)} move={() => openThreadMove(thread)} remove={() => { setDeletingThread(thread); setThreadMenuId(undefined); }} />}
                          </div>
                        </div>
                      ))}
                    {state.threads.every((thread) => thread.projectId !== project.id || thread.temporary || thread.status !== (sidebarView === "archive" ? "archived" : "active")) && <p className="empty-list">{sidebarView === "archive" ? "보관된 대화가 없습니다." : "아직 대화가 없습니다."}</p>}
                  </div>
                )}
              </div>
            ))}
            {visibleProjects.length === 0 && <p className="empty-list">{sidebarView === "archive" ? "보관된 프로젝트가 없습니다." : "활성 프로젝트가 없습니다."}</p>}
          </div>
        </div>

        <button className="account-row" type="button" aria-label="Ari 설정 열기" onClick={() => setSettingsOpen(true)}>
          <div className="avatar">L</div>
          <div><strong>Local workspace</strong><span>{enabledProviders}개 모델 경로 준비</span></div>
          <Settings2 size={17} />
        </button>
      </aside>

      <section className="workspace">
        <header className="topbar">
          {!sidebarOpen && <button className="icon-button" onClick={openSidebar} aria-label="사이드바 열기"><Menu size={19} /></button>}
          <div className="project-picker-anchor">
            <button className="project-picker" type="button" onClick={() => setProjectPickerOpen((open) => !open)} aria-haspopup="menu" aria-expanded={projectPickerOpen}>
              <span>{activeProject?.name ?? "프로젝트"}</span>
              <ChevronDown size={15} />
            </button>
            {projectPickerOpen && <div className="project-picker-menu" role="menu" aria-label="프로젝트 선택" onKeyDown={(event) => handleMenuKeys(event, () => setProjectPickerOpen(false))}>{activeProjects.map((project, index) => <button autoFocus={index === 0} role="menuitem" type="button" key={project.id} onClick={() => void selectProject(project.id)}>{project.name}{project.id === activeProjectId && <Check size={14} />}</button>)}</div>}
          </div>
          <div className="mode-switch" aria-label="작업 모드">
            <button className={mode === "chat" ? "active" : ""} disabled={loading || !activeProjectId} onClick={() => setMode("chat")}>
              <MessageSquareText size={15} /> Chat
            </button>
            <button className={mode === "work" ? "active" : ""} disabled={loading || !activeProjectId} onClick={() => setMode("work")}>
              <Waypoints size={15} /> Work
            </button>
          </div>
          <div className="topbar-actions">
            <button className={`topbar-files ${inspectorOpen && inspectorView === "files" ? "active" : ""}`} type="button" disabled={!activeProjectId} onClick={openFiles}><FolderOpen size={15} /> Files</button>
            <span className="privacy-pill"><ShieldCheck size={14} /> {state.settings?.routing?.localOnly ? "로컬 전용" : ({ auto: "자동 라우팅", "local-first": "로컬 우선", fast: "빠른 응답", deep: "심층 처리" }[state.settings?.routing?.profile ?? "auto"])}</span>
            <button className="icon-button" onClick={toggleInspector} aria-label="실행 패널 전환">
              {inspectorOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
            </button>
          </div>
        </header>

        <div className="conversation-area" tabIndex={0} aria-label="대화 내용">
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
                  <span>{activeThread?.temporary ? "TEMPORARY CHAT" : activeThread?.mode === "work" ? "WORK" : "CHAT"}</span>
                  <h1>{activeThread?.title}</h1>
                </div>
                {activeThread?.temporary ? <button className="temporary-close" type="button" onClick={() => void closeTemporaryThread()}>임시 대화 종료</button> : activeThread && <div className="project-menu-anchor"><button className="icon-button" type="button" aria-label="대화 메뉴" aria-haspopup="menu" aria-expanded={threadMenuId === `header:${activeThread.id}`} onClick={() => setThreadMenuId((current) => current === `header:${activeThread.id}` ? undefined : `header:${activeThread.id}`)}><MoreHorizontal size={18} /></button>{threadMenuId === `header:${activeThread.id}` && <ThreadMenu thread={activeThread} projects={activeProjects} close={() => setThreadMenuId(undefined)} updateThread={quickUpdateThread} exportData={downloadExport} rename={() => openThreadRename(activeThread)} move={() => openThreadMove(activeThread)} remove={() => { setDeletingThread(activeThread); setThreadMenuId(undefined); }} />}</div>}
              </div>
              {messages.map((message) => (
                <article key={message.id} className={`message ${message.role}`}>
                  <div className="message-avatar">{message.role === "assistant" ? <Bot size={17} /> : "L"}</div>
                  <div className="message-body">
                    <div className="message-meta">
                      <strong>{message.role === "assistant" ? "Ari" : "나"}</strong>
                      <time>{formatTime(message.createdAt)}</time>
                      {(message.provider || message.model) && <span title="실제 요청 처리 모델">{[message.provider, message.model].filter(Boolean).join(" / ")}</span>}
                      {metadataText(message, "reasoningEffort") && <span title="적용된 추론 강도">추론 {reasoningEffortLabels[metadataText(message, "reasoningEffort") as ReasoningEffort] ?? metadataText(message, "reasoningEffort")}</span>}
                    </div>
                    {message.status === "pending" || message.status === "streaming" ? (
                      <div className="thinking"><span /><span /><span /> Ari가 생각하고 있습니다 <time>{elapsedLabel(metadataText(message, "startedAt") ?? message.createdAt, clock)}</time></div>
                    ) : <div className={`message-content ${message.status === "failed" ? "failed" : ""}`}>{message.status === "failed" ? message.error || message.content : message.content || message.error}</div>}
                  </div>
                </article>
              ))}
              {mode === "work" && activeRun && <WorkRunCard run={activeRun} onApprove={approveRun} onRevise={() => { setWorkFeedbackMode("revise"); setWorkFeedback(""); }} onReject={() => { setWorkFeedbackMode("reject"); setWorkFeedback(""); }} onCancel={cancelRun} busy={sending} />}
              {sending && mode === "chat" && !hasPendingChat && (
                <article className="message assistant pending-message">
                  <div className="message-avatar"><Bot size={17} /></div>
                  <div className="message-body"><div className="thinking"><span /><span /><span /> Ari가 생각하고 있습니다 <time>{elapsedLabel(sendingStartedAt, clock)}</time></div></div>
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
              disabled={loading || !activeProjectId}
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
                      <p className="popover-note">장치·OS·CPU·메모리·GPU·디스크·네트워크·런타임은 서버에서 읽을 수 있습니다. 자격 증명과 개인 파일 내용은 권한과 무관하게 보호됩니다.</p>
                    </div>
                  )}
                </div>
                <div className="composer-popover-anchor">
                  <button
                    type="button"
                    className="composer-pill model-pill"
                    onClick={() => { setModelsOpen((open) => !open); setPermissionsOpen(false); setModelProviderId(selectedProvider?.id ?? state.modelCatalog[0]?.id); }}
                    aria-expanded={modelsOpen}
                    aria-haspopup="menu"
                    title={selectedProvider && selectedModel ? `${resolvedModelSelection?.source === "agent" ? "Main Agent 기본 모델 · " : resolvedModelSelection?.source === "demo" ? "데모 · 실제 모델 호출 없음 · " : ""}${selectedProvider.label} / ${selectedModel.id}` : "등록된 모델을 선택하세요"}
                  ><Bot size={15} /><span>{selectedModel ? `${resolvedModelSelection?.source === "agent" ? "Agent 기본 · " : resolvedModelSelection?.source === "demo" ? "데모 · " : ""}${selectedModel.label}` : "모델 선택 필요"}{selectedReasoningOptions.length > 0 ? ` · ${reasoningEffortLabels[selectedReasoningEffort]}` : ""}</span><ChevronDown size={14} /></button>
                  {modelsOpen && (
                    <div className="composer-popover model-popover" role="menu" aria-label="모델 설정">
                      <div className="popover-title"><span>등록된 모델 공급자</span><small>{selectedProvider ? `${selectedProvider.label}${resolvedModelSelection?.source === "agent" ? " · Agent 기본" : ""}` : `${state.modelCatalog.length}개 등록`}</small></div>
                      {state.modelCatalog.length > 0 ? <div className="model-options">
                        {state.modelCatalog.map((provider) => {
                          const compatible = selectableProviders.find((item) => item.id === provider.id)?.models.length ?? 0;
                          const status = provider.source === "demo"
                            ? "데모 응답 · 실제 모델 호출 없음"
                            : compatible === provider.models.length
                              ? `${provider.models.length}개 등록 모델 · 선택 가능`
                              : compatible > 0
                                ? `${compatible}/${provider.models.length}개 현재 선택 가능`
                                : `등록됨 · 현재 정책에서 선택 불가`;
                          return <button key={provider.id} type="button" className={`provider-choice ${provider.id === visibleModelProviderId ? "selected" : ""}`} onMouseEnter={() => setModelProviderId(provider.id)} onFocus={() => setModelProviderId(provider.id)} onClick={() => setModelProviderId(provider.id)}><span><strong>{provider.label}</strong><small>{status}</small></span><ChevronRight size={16} /></button>;
                        })}
                      </div> : <div className="model-unavailable" role="status">
                        <p>등록되어 있고 연결 점검을 통과한 모델이 없습니다. 설정에서 모델 공급자를 연결하고 사용할 모델을 활성화하세요.</p>
                        <button type="button" onClick={() => {
                          setModelsOpen(false);
                          setSettingsOpen(true);
                        }}>모델 공급자 설정 열기</button>
                      </div>}
                      {catalogBlockedByContext && <div className="model-unavailable" role="status">
                        <p>{`등록된 모델이 현재 ${mode === "work" ? "Work 실행 조건" : "Chat 실행 조건"} 또는 프로젝트 민감도(${activeSensitivity}) 정책을 충족하지 않습니다.`}</p>
                        <button type="button" onClick={() => {
                          setModelsOpen(false);
                          if (activeProject) openProjectSettings(activeProject);
                        }}>프로젝트 정책 확인</button>
                      </div>}
                      {visibleModelProviderId && (() => {
                        const provider = state.modelCatalog.find((item) => item.id === visibleModelProviderId);
                        if (!provider) return null;
                        const compatibleCount = selectableProviders.find((item) => item.id === provider.id)?.models.length ?? 0;
                        return <div className="model-submenu">
                          <div>
                            <strong>{provider.label}</strong>
                            <small>{provider.source === "demo" ? "실제 모델을 호출하지 않습니다" : `${provider.models.length}개 등록 · ${compatibleCount}개 현재 선택 가능`}</small>
                          </div>
                          {provider.models.map((model) => {
                            const unavailableReason = catalogModelUnavailableReason(provider, model, mode, activeSensitivity);
                            const selected = provider.id === selectedProvider?.id && model.id === selectedModel?.id;
                            return <button
                              key={model.id}
                              type="button"
                              disabled={Boolean(unavailableReason)}
                              className={selected ? "selected" : ""}
                              title={unavailableReason ?? model.id}
                              onClick={() => void setModelSelection(provider.id, model.id)}
                            >
                              <span className="model-item-copy">
                                <strong>{model.label}</strong>
                                <small>{unavailableReason ?? (provider.source === "demo"
                                  ? "데모 응답 · 실제 모델 호출 없음"
                                  : "선택 가능 · 실제 응답은 호출 시 확인")}</small>
                              </span>
                              {selected && <Check size={16} />}
                            </button>;
                          })}
                        </div>;
                      })()}
                      <div className="reasoning-options" aria-label="추론 강도">
                        <div className="popover-static-row"><span>추론 강도</span><small>{selectedModel ? selectedReasoningOptions.length ? reasoningEffortLabels[selectedReasoningEffort] : "이 모델은 별도 설정 없음" : "모델을 먼저 선택하세요"}</small></div>
                        {selectedReasoningOptions.length > 0 && <div className="reasoning-choice-list" role="group" aria-label="추론 강도 선택">
                          {(["auto", ...selectedReasoningOptions] as ReasoningEffort[]).map((effort) => <button key={effort} type="button" className={selectedReasoningEffort === effort ? "selected" : ""} onClick={() => selectedProvider && selectedModel && void setModelSelection(selectedProvider.id, selectedModel.id, effort)}>{reasoningEffortLabels[effort]}{selectedReasoningEffort === effort && <Check size={14} />}</button>)}
                        </div>}
                      </div>
                      <div className="popover-static-row"><span>속도</span><small>Provider 기본값 사용</small></div>
                      {selectableProviders[0]?.models[0] ? <button type="button" className="popover-reset" onClick={() => void restoreAgentDefaultModel()}>Main Agent/자동 기본값 사용</button> : <button type="button" className="popover-reset" onClick={() => { setModelsOpen(false); setSettingsOpen(true); }}>모델 공급자 설정 열기</button>}
                    </div>
                  )}
                </div>
                {mode === "work" && <span className="work-hint"><Waypoints size={14} /> 계획 승인 후 실행</span>}
              </div>
              <button className="send-button" type="submit" disabled={loading || !activeProjectId || !composer.trim() || sending || (!hasModelSelection && !(mode === "chat" && requestsSystemInfo(composer.trim())))} aria-label={sending ? "응답 생성 중" : hasModelSelection ? "메시지 보내기" : "모델을 선택한 뒤 메시지 보내기"}>
                {sending ? <LoaderCircle className="spin" size={17} /> : <ArrowUp size={18} />}
              </button>
            </div>
          </form>
          <p className="composer-note">{selectableProviders.length === 0 ? (catalogBlockedByContext ? `현재 ${mode === "work" ? "Work" : "Chat"}와 프로젝트 민감도(${activeSensitivity})에 허용된 등록 모델이 없습니다.` : "설정에서 사용 가능한 모델 공급자를 등록해야 대화를 시작할 수 있습니다.") : !hasModelSelection ? "등록된 공급자와 모델을 선택하세요." : resolvedModelSelection?.source === "demo" ? "데모 응답입니다. 실제 모델은 호출되지 않습니다." : resolvedModelSelection?.source === "agent" ? "Main Agent 설정의 기본 모델이 적용되었습니다. Ari는 실수할 수 있습니다." : "Ari는 실수할 수 있습니다. 외부 쓰기 도구는 현재 비활성화되어 있습니다."}</p>
        </div>
      </section>

      <aside className="inspector">
        {inspectorView === "files" ? <WorkspaceFilesPanel key={`${activeProjectId ?? "none"}:${workspaceRevision}`} projectId={activeProjectId} onClose={() => setInspectorOpen(false)} /> : <>
        <div className="inspector-header"><div><Activity size={17} /><strong>실행 상태</strong></div><button className="icon-button" onClick={() => setInspectorOpen(false)} aria-label="실행 패널 닫기"><X size={17} /></button></div>
        <div className="inspector-scroll">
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
            <div><dt>입력 토큰</dt><dd>{hasMeasuredUsage ? (state.usage?.inputTokens ?? 0).toLocaleString() : "측정 불가"}</dd></div>
            <div><dt>출력 토큰</dt><dd>{hasMeasuredUsage ? (state.usage?.outputTokens ?? 0).toLocaleString() : "측정 불가"}</dd></div>
            <div><dt>전체 토큰</dt><dd>{hasMeasuredUsage ? (state.usage?.totalTokens ?? 0).toLocaleString() : "측정 불가"}</dd></div>
            <div><dt>API 비용</dt><dd>{hasMeasuredCost ? `$${(state.usage?.estimatedCostUsd ?? 0).toFixed(3)}` : "측정 불가"}</dd></div>
            <div><dt>측정 출처</dt><dd>{state.usage?.sources?.filter((source) => source !== "unavailable").join(", ") || "unavailable"}</dd></div>
          </dl>
          {(state.usage?.byProvider?.length ?? 0) > 0 && (
            <div className="usage-breakdown">
              <span>Provider별 사용량</span>
              {state.usage?.byProvider?.map((entry) => (
                <div className="usage-provider-row" key={entry.provider}>
                  <div><strong>{entry.provider}</strong><small>{entry.requests.toLocaleString()}회</small></div>
                  <span>{(entry.measuredRequests ?? 0) > 0 ? `${entry.totalTokens.toLocaleString()} tokens` : "측정 불가"}</span>
                  <b>{(entry.costMeasuredRequests ?? 0) > 0 ? `$${entry.estimatedCostUsd.toFixed(3)}` : "측정 불가"}</b>
                </div>
              ))}
            </div>
          )}
        </div>
        </div>
        </>}
      </aside>

      {sidebarOpen && <button className="mobile-panel-backdrop" type="button" aria-label="사이드바 닫기" onClick={() => setSidebarOpen(false)} />}
      {inspectorOpen && !sidebarOpen && <button className="mobile-panel-backdrop" type="button" aria-label={inspectorView === "files" ? "파일 패널 닫기" : "실행 패널 닫기"} onClick={() => setInspectorOpen(false)} />}

      {projectDialog && (
        <AccessibleDialog title="새 프로젝트" onClose={() => setProjectDialog(false)}>
          <form onSubmit={createProject}>
            <div className="modal-icon"><Folder size={21} /></div>
            <h2>새 프로젝트</h2>
            <p>관련 대화, 업무, 지침과 파일을 한곳에 모읍니다.</p>
            <label>프로젝트 이름<input autoFocus value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="예: 2026 사업계획" /></label>
            <div className="modal-actions"><button type="button" onClick={() => setProjectDialog(false)}>취소</button><button className="primary" type="submit">프로젝트 만들기</button></div>
          </form>
        </AccessibleDialog>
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

      {editingProject && (
        <AccessibleDialog title="프로젝트 설정" onClose={() => setEditingProject(undefined)} className="project-settings-dialog">
          <form onSubmit={saveProjectSettings}>
            <div className="modal-icon"><Settings2 size={21} /></div>
            <h2>프로젝트 설정</h2>
            <p>프로젝트의 기본 정보와 Agent가 따를 지침을 관리합니다.</p>
            <label>프로젝트 이름<input autoFocus value={renameValue} onChange={(event) => setRenameValue(event.target.value)} maxLength={80} required /></label>
            <label>설명<textarea value={projectDescription} onChange={(event) => setProjectDescription(event.target.value)} rows={3} maxLength={500} placeholder="프로젝트의 목적과 범위" /></label>
            <label>프로젝트 지침<textarea value={projectInstructions} onChange={(event) => setProjectInstructions(event.target.value)} rows={7} maxLength={10000} placeholder="이 프로젝트에서 Ari와 하위 Agent가 항상 따라야 할 지침" /></label>
            <label>데이터 민감도<select value={projectSensitivity} onChange={(event) => setProjectSensitivity(event.target.value as typeof projectSensitivity)}><option value="public">공개</option><option value="internal">내부</option><option value="confidential">기밀</option></select></label>
            <ProjectWorkspaceSettings projectId={editingProject.id} onChanged={() => setWorkspaceRevision((value) => value + 1)} />
            <div className="modal-actions"><button type="button" onClick={() => setEditingProject(undefined)}>취소</button><button className="primary" type="submit">저장</button></div>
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

      {renamingThread && (
        <AccessibleDialog title="대화 이름 변경" onClose={() => setRenamingThread(undefined)}>
          <form onSubmit={renameThreadSubmit}>
            <div className="modal-icon"><Pencil size={21} /></div>
            <h2>대화 이름 변경</h2>
            <p>메시지와 Work 기록은 그대로 유지됩니다.</p>
            <label>대화 이름<input autoFocus value={threadRenameValue} onChange={(event) => setThreadRenameValue(event.target.value)} maxLength={120} /></label>
            <div className="modal-actions"><button type="button" onClick={() => setRenamingThread(undefined)}>취소</button><button className="primary" type="submit">저장</button></div>
          </form>
        </AccessibleDialog>
      )}

      {movingThread && (
        <AccessibleDialog title="대화 이동" onClose={() => setMovingThread(undefined)}>
          <form onSubmit={moveThreadSubmit}>
            <div className="modal-icon"><Folder size={21} /></div>
            <h2>다른 프로젝트로 이동</h2>
            <p>실행 중인 Work가 있으면 서버가 이동을 거절합니다.</p>
            <label>대상 프로젝트<select autoFocus value={movingThreadProjectId} onChange={(event) => setMovingThreadProjectId(event.target.value)}>{activeProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
            <div className="modal-actions"><button type="button" onClick={() => setMovingThread(undefined)}>취소</button><button className="primary" type="submit">이동</button></div>
          </form>
        </AccessibleDialog>
      )}

      {deletingThread && (
        <AccessibleDialog title="대화 삭제 확인" onClose={() => setDeletingThread(undefined)}>
          <div className="modal-icon"><Trash2 size={21} /></div>
          <h2>대화를 삭제할까요?</h2>
          <p>메시지, Work, Task와 Event가 함께 삭제됩니다. 집계 사용량은 식별자를 제거한 뒤 유지되며 실행 중인 Work가 있으면 삭제되지 않습니다.</p>
          <div className="modal-actions"><button type="button" onClick={() => setDeletingThread(undefined)}>취소</button><button className="danger-button" type="button" onClick={() => void deleteThread()}>삭제</button></div>
        </AccessibleDialog>
      )}

      {searchOpen && (
        <AccessibleDialog title="대화 검색" onClose={() => setSearchOpen(false)} className="search-modal">
          <div className="search-input-row">
            <Search size={19} />
            <input
              autoFocus
              aria-label="검색어"
              placeholder="대화 제목과 메시지 본문 검색"
              value={searchQuery}
              onChange={(event) => {
                setSearchQuery(event.target.value);
                setSearchResults([]);
                setSearchIndex(0);
                if (!event.target.value.trim()) setSearching(false);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setSearchIndex((index) => Math.min(index + 1, displayedSearchResults.length - 1));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setSearchIndex((index) => Math.max(index - 1, 0));
                } else if (event.key === "Enter" && displayedSearchResults[searchIndex]) {
                  event.preventDefault();
                  selectThread(displayedSearchResults[searchIndex].thread);
                  setSearchOpen(false);
                }
              }}
            />
            {searching && <LoaderCircle className="spin" size={17} />}
            <button className="search-close" type="button" onClick={() => setSearchOpen(false)} aria-label="검색 닫기" title="닫기 (Esc)"><X size={18} /></button>
          </div>
          <div className="search-filters">
            <label>프로젝트<select value={searchProjectId} onChange={(event) => setSearchProjectId(event.target.value)}><option value="all">전체</option>{activeProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
            <label>상태<select value={searchStatus} onChange={(event) => setSearchStatus(event.target.value as typeof searchStatus)}><option value="active">활성</option><option value="archived">보관됨</option><option value="all">전체</option></select></label>
            <label>모드<select value={searchMode} onChange={(event) => setSearchMode(event.target.value as typeof searchMode)}><option value="all">전체</option><option value="chat">Chat</option><option value="work">Work</option></select></label>
          </div>
          <div className="search-results" role="listbox" aria-label="검색 결과">
            <p>{searchQuery.trim() ? `${displayedSearchResults.length}개 결과` : "최근 대화"}</p>
            {displayedSearchResults.map((result, index) => <button key={result.thread.id} role="option" aria-selected={index === searchIndex} className={index === searchIndex ? "selected" : ""} onMouseEnter={() => setSearchIndex(index)} onClick={() => { selectThread(result.thread); setSearchOpen(false); }}><MessageSquareText size={15} /><span><strong>{result.thread.title}</strong><small>{result.snippet}</small></span></button>)}
            {!searching && displayedSearchResults.length === 0 && <p className="empty-list">검색 결과가 없습니다.</p>}
          </div>
        </AccessibleDialog>
      )}
      {workFeedbackMode && (
        <AccessibleDialog title={workFeedbackMode === "revise" ? "계획 수정 요청" : "계획 거절"} onClose={() => setWorkFeedbackMode(undefined)}>
          <form onSubmit={submitPlanFeedback}>
            <div className="modal-icon">{workFeedbackMode === "revise" ? <Pencil size={21} /> : <XCircle size={21} />}</div>
            <h2>{workFeedbackMode === "revise" ? "계획을 어떻게 바꿀까요?" : "이 계획을 거절할까요?"}</h2>
            <p>{workFeedbackMode === "revise" ? "기존 계획은 보존되며 새 revision이 준비된 뒤 다시 승인을 기다립니다." : "거절 사유를 감사 이벤트로 남기고 이 Work를 취소합니다."}</p>
            <label>피드백<textarea autoFocus value={workFeedback} onChange={(event) => setWorkFeedback(event.target.value)} maxLength={4000} rows={5} required /></label>
            <div className="modal-actions"><button type="button" onClick={() => setWorkFeedbackMode(undefined)}>닫기</button><button className={workFeedbackMode === "reject" ? "danger-button" : "primary"} type="submit" disabled={sending || !workFeedback.trim()}>{workFeedbackMode === "revise" ? "수정 요청" : "계획 거절"}</button></div>
          </form>
        </AccessibleDialog>
      )}
      {pendingSystemApproval && (
        <AccessibleDialog title="PC 정보 조회 승인" onClose={() => setPendingSystemApproval(false)}>
          <div className="modal-icon"><ShieldCheck size={21} /></div>
          <h2>PC 정보 조회를 허용할까요?</h2>
          <p>서버가 내 PC에서 장치, OS, CPU, 메모리, GPU, 디스크, 네트워크 주소, 가동 시간과 Ari 런타임 정보를 읽습니다. 일반 파일 내용, 환경 변수 값, 브라우저 데이터와 자격 증명은 읽지 않습니다.</p>
          <div className="modal-actions">
            <button type="button" onClick={() => setPendingSystemApproval(false)}>거절</button>
            <button className="primary" type="button" onClick={() => { setPendingSystemApproval(false); void sendMessage(undefined, "system.info"); }}>허용하고 실행</button>
          </div>
        </AccessibleDialog>
      )}
      {settingsOpen && (
        <AccessibleDialog title="Ari 설정" onClose={closeSettings} className="settings-dialog">
          <button className="settings-dialog-close" type="button" onClick={closeSettings} aria-label="설정 닫기"><X size={19} /></button>
          <SettingsApp embedded onSaved={() => void loadState(true)} onDirtyChange={setSettingsDirty} />
        </AccessibleDialog>
      )}
    </main>
  );
}

function catalogModelSupports(
  model: SelectableModelCatalogEntry["models"][number],
  mode: "chat" | "work",
) {
  // The fallback keeps the UI safe during a rolling restart with an older
  // bootstrap payload; old catalog entries were Chat-only by contract.
  return (model.modes ?? ["chat"]).includes(mode);
}

function catalogAllowsSensitivity(
  maximum: SelectableModelCatalogEntry["maxSensitivity"] | undefined,
  requested: "public" | "internal" | "confidential",
) {
  const rank = { public: 0, internal: 1, confidential: 2 } as const;
  return rank[requested] <= rank[maximum ?? "confidential"];
}

function catalogModelUnavailableReason(
  provider: SelectableModelCatalogEntry,
  model: SelectableModelCatalogEntry["models"][number],
  mode: "chat" | "work",
  sensitivity: "public" | "internal" | "confidential",
) {
  if (!catalogModelSupports(model, mode)) {
    return mode === "work"
      ? "Work에 필요한 기획·리서치·분석·검증·종합 역할을 모두 지원하지 않습니다."
      : "현재 Chat 모드를 지원하지 않는 모델입니다.";
  }
  if (!catalogAllowsSensitivity(provider.maxSensitivity, sensitivity)) {
    const labels = {
      public: "공개(public)",
      internal: "내부(internal)",
      confidential: "기밀(confidential)",
    } as const;
    return `프로젝트는 ${labels[sensitivity]} 데이터지만 이 공급자는 ${labels[provider.maxSensitivity]} 데이터까지만 허용됩니다.`;
  }
  return undefined;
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

function ThreadMenu({
  thread,
  projects,
  close,
  updateThread,
  exportData,
  rename,
  move,
  remove,
}: {
  thread: ThreadView;
  projects: ProjectView[];
  close: () => void;
  updateThread: (threadId: string, body: Record<string, unknown>) => Promise<void>;
  exportData: (scope: "thread", id: string, format: "json" | "markdown") => Promise<void>;
  rename: () => void;
  move: () => void;
  remove: () => void;
}) {
  return (
    <div className="project-menu thread-menu" role="menu" aria-label={`${thread.title} 대화 설정`} onKeyDown={(event) => handleMenuKeys(event, close)}>
      <button autoFocus type="button" role="menuitem" onClick={() => { void updateThread(thread.id, { pinned: !thread.pinnedAt }); close(); }}><Pin size={16} />{thread.pinnedAt ? "고정 해제" : "대화 고정"}</button>
      <button type="button" role="menuitem" onClick={rename}><Pencil size={16} />대화 이름 변경</button>
      <button type="button" role="menuitem" disabled={projects.length < 2} title={projects.length < 2 ? "이동할 다른 활성 프로젝트가 없습니다." : undefined} onClick={move}><Folder size={16} />다른 프로젝트로 이동</button>
      <button type="button" role="menuitem" onClick={() => { void updateThread(thread.id, { archived: thread.status !== "archived" }); close(); }}><Archive size={16} />{thread.status === "archived" ? "대화 복원" : "대화 보관"}</button>
      <button type="button" role="menuitem" onClick={() => { void exportData("thread", thread.id, "json"); close(); }}><FileText size={16} />JSON 내보내기</button>
      <button type="button" role="menuitem" onClick={() => { void exportData("thread", thread.id, "markdown"); close(); }}><FileText size={16} />Markdown 내보내기</button>
      <button type="button" role="menuitem" className="danger" onClick={remove}><Trash2 size={16} />대화 삭제</button>
    </div>
  );
}

function WorkRunCard({
  run,
  onApprove,
  onRevise,
  onReject,
  onCancel,
  busy,
}: {
  run: RunView;
  onApprove: () => void;
  onRevise: () => void;
  onReject: () => void;
  onCancel: () => void;
  busy: boolean;
}) {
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
          <div className="approval-actions">
            <button type="button" className="secondary" onClick={onRevise} disabled={busy}><Pencil size={15} />수정 요청</button>
            <button type="button" className="secondary danger-text" onClick={onReject} disabled={busy}><X size={15} />거절</button>
            <button type="button" onClick={onApprove} disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />} 승인하고 실행</button>
          </div>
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
