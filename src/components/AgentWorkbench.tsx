"use client";

import {
  Bot,
  CalendarClock,
  Columns2,
  FileText,
  FolderOpen,
  Gauge,
  Globe2,
  GitBranch,
  GitPullRequest,
  Inbox,
  LayoutDashboard,
  Maximize2,
  Minimize2,
  PanelTop,
  RotateCcw,
  Rows2,
  SquareTerminal,
  X,
} from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

export type WorkbenchSurfaceKind =
  | "run"
  | "agents"
  | "files"
  | "terminal"
  | "inbox"
  | "schedules"
  | "review"
  | "repositories"
  | "usage"
  | "browser";

type WorkbenchTab = {
  id: string;
  kind: WorkbenchSurfaceKind;
  title: string;
};

type WorkbenchPane = {
  type: "pane";
  id: string;
  tabs: WorkbenchTab[];
  activeTabId: string;
};

type WorkbenchSplit = {
  type: "split";
  id: string;
  orientation: "horizontal" | "vertical";
  ratio: number;
  first: WorkbenchNode;
  second: WorkbenchNode;
};

type WorkbenchNode = WorkbenchPane | WorkbenchSplit;

const surfaceMeta: Record<
  WorkbenchSurfaceKind,
  {
    title: string;
    ariaLabel: string;
    icon: typeof LayoutDashboard;
    shortcut: string;
  }
> = {
  run: { title: "Run", ariaLabel: "IDE 실행 화면", icon: LayoutDashboard, shortcut: "Alt+1" },
  agents: { title: "Agents", ariaLabel: "IDE 에이전트 화면", icon: Bot, shortcut: "Alt+2" },
  files: { title: "Files", ariaLabel: "IDE 파일 화면", icon: FolderOpen, shortcut: "Alt+3" },
  terminal: { title: "Terminal", ariaLabel: "IDE 터미널 화면", icon: SquareTerminal, shortcut: "Alt+4" },
  inbox: { title: "Inbox", ariaLabel: "IDE 받은 요청 화면", icon: Inbox, shortcut: "Alt+5" },
  schedules: {
    title: "Schedules",
    ariaLabel: "IDE 예약 업무 화면",
    icon: CalendarClock,
    shortcut: "Alt+0",
  },
  review: { title: "Review", ariaLabel: "IDE 검토 화면", icon: GitPullRequest, shortcut: "Alt+6" },
  repositories: {
    title: "Repositories",
    ariaLabel: "IDE 저장소 화면",
    icon: GitBranch,
    shortcut: "Alt+7",
  },
  usage: { title: "Usage", ariaLabel: "IDE 사용량 화면", icon: Gauge, shortcut: "Alt+8" },
  browser: { title: "Browser", ariaLabel: "IDE Managed Browser 화면", icon: Globe2, shortcut: "Alt+9" },
};

export function AgentWorkbench({
  scopeKey,
  activeSurface,
  onActiveSurfaceChange,
  onClose,
  renderSurface,
}: {
  scopeKey: string;
  activeSurface: WorkbenchSurfaceKind;
  onActiveSurfaceChange: (surface: WorkbenchSurfaceKind) => void;
  onClose: () => void;
  renderSurface: (
    surface: WorkbenchSurfaceKind,
    instanceId: string,
  ) => ReactNode;
}) {
  const initialLayout = useMemo(
    () => defaultLayout(activeSurface),
    // The persisted scope is hydrated in the effect below. This memo only
    // provides deterministic server/client markup for the first render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [layout, setLayout] = useState<WorkbenchNode>(initialLayout);
  const [activePaneId, setActivePaneId] = useState(
    () => firstPane(initialLayout).id,
  );
  const [maximizedPaneId, setMaximizedPaneId] = useState<string>();
  const [hydratedScope, setHydratedScope] = useState("");
  const layoutRef = useRef(layout);
  const activeSurfaceRef = useRef(activeSurface);
  const storageKey = `ari:workbench-layout:v1:${scopeKey}`;

  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  useEffect(() => {
    activeSurfaceRef.current = activeSurface;
  }, [activeSurface]);

  useEffect(() => {
    const restored = readStoredLayout(storageKey);
    const next = restored ?? defaultLayout(activeSurfaceRef.current);
    setLayout(next);
    setActivePaneId(firstPane(next).id);
    setMaximizedPaneId(undefined);
    setHydratedScope(scopeKey);
  }, [scopeKey, storageKey]);

  useEffect(() => {
    if (hydratedScope !== scopeKey) return;
    localStorage.setItem(storageKey, JSON.stringify(layout));
  }, [hydratedScope, layout, scopeKey, storageKey]);

  const activateSurface = useCallback(
    (kind: WorkbenchSurfaceKind) => {
      setLayout((current) => {
        const existing = findTab(current, kind);
        if (existing) {
          setActivePaneId(existing.paneId);
          return updatePane(current, existing.paneId, (pane) => ({
            ...pane,
            activeTabId: existing.tab.id,
          }));
        }
        const target =
          findPane(current, activePaneId) ?? firstPane(current);
        const tab = createTab(kind);
        setActivePaneId(target.id);
        return updatePane(current, target.id, (pane) => ({
          ...pane,
          tabs: [...pane.tabs, tab],
          activeTabId: tab.id,
        }));
      });
      onActiveSurfaceChange(kind);
    },
    [activePaneId, onActiveSurfaceChange],
  );

  useEffect(() => {
    if (hydratedScope !== scopeKey) return;
    const current = activeTab(layout, activePaneId);
    if (current?.kind === activeSurface) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) activateSurface(activeSurface);
    });
    return () => {
      cancelled = true;
    };
  }, [
    activateSurface,
    activePaneId,
    activeSurface,
    hydratedScope,
    layout,
    scopeKey,
  ]);

  const panes = useMemo(() => collectPanes(layout), [layout]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target)) return;
      if (event.altKey && !event.ctrlKey && !event.metaKey) {
        const index = Number(event.key) - 1;
        const kind = event.key === "0"
          ? "schedules"
          : (
              [
                "run",
                "agents",
                "files",
                "terminal",
                "inbox",
                "review",
                "repositories",
                "usage",
                "browser",
              ] as const
            )[index];
        if (kind) {
          event.preventDefault();
          activateSurface(kind);
          return;
        }
      }
      if (event.key === "F6") {
        event.preventDefault();
        const ordered = collectPanes(layoutRef.current);
        const currentIndex = ordered.findIndex(
          (pane) => pane.id === activePaneId,
        );
        const direction = event.shiftKey ? -1 : 1;
        const next =
          ordered[
            (currentIndex + direction + ordered.length) % ordered.length
          ];
        if (next) {
          setActivePaneId(next.id);
          document
            .querySelector<HTMLElement>(
              `[data-workbench-pane="${CSS.escape(next.id)}"]`,
            )
            ?.focus();
        }
        return;
      }
      if (event.ctrlKey && event.shiftKey && event.key === "\\") {
        event.preventDefault();
        splitPane(activePaneId, "horizontal");
        return;
      }
      if (
        event.ctrlKey &&
        event.shiftKey &&
        (event.key === "_" || event.key === "-")
      ) {
        event.preventDefault();
        splitPane(activePaneId, "vertical");
        return;
      }
      if (
        event.ctrlKey &&
        event.shiftKey &&
        event.key.toLocaleLowerCase() === "w"
      ) {
        const tab = activeTab(layoutRef.current, activePaneId);
        if (tab) {
          event.preventDefault();
          closeTab(activePaneId, tab.id);
        }
        return;
      }
      if (
        event.altKey &&
        event.shiftKey &&
        event.key.toLocaleLowerCase() === "m"
      ) {
        event.preventDefault();
        setMaximizedPaneId((current) =>
          current === activePaneId ? undefined : activePaneId,
        );
        return;
      }
      if (
        event.altKey &&
        event.shiftKey &&
        (event.key === "ArrowRight" || event.key === "ArrowLeft")
      ) {
        const ordered = collectPanes(layoutRef.current);
        if (ordered.length < 2) return;
        const currentIndex = ordered.findIndex(
          (pane) => pane.id === activePaneId,
        );
        const direction = event.key === "ArrowRight" ? 1 : -1;
        const target =
          ordered[
            (currentIndex + direction + ordered.length) % ordered.length
          ];
        const tab = activeTab(layoutRef.current, activePaneId);
        if (target && tab) {
          event.preventDefault();
          moveTab(tab.id, target.id);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // closeTab/moveTab intentionally resolve the current tree through
    // layoutRef; resubscribing for their render identity would duplicate
    // global keyboard handling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activateSurface, activePaneId]);

  function splitPane(
    paneId: string,
    orientation: WorkbenchSplit["orientation"],
  ) {
    setLayout((current) => {
      const pane = findPane(current, paneId);
      if (!pane) return current;
      const currentTab =
        pane.tabs.find((tab) => tab.id === pane.activeTabId) ??
        pane.tabs[0] ??
        createTab("run");
      const duplicate = createTab(currentTab.kind);
      const nextPane: WorkbenchPane = {
        type: "pane",
        id: createId("pane"),
        tabs: [duplicate],
        activeTabId: duplicate.id,
      };
      setActivePaneId(nextPane.id);
      return replaceNode(current, paneId, {
        type: "split",
        id: createId("split"),
        orientation,
        ratio: 0.5,
        first: pane,
        second: nextPane,
      });
    });
  }

  function closeTab(paneId: string, tabId: string) {
    setLayout((current) => {
      const pane = findPane(current, paneId);
      if (!pane) return current;
      if (pane.tabs.length === 1) {
        const collapsed = removePane(current, paneId);
        if (collapsed) {
          const nextPane = firstPane(collapsed);
          setActivePaneId(nextPane.id);
          onActiveSurfaceChange(
            activeTab(collapsed, nextPane.id)?.kind ?? "run",
          );
          return collapsed;
        }
        const fallback = createTab("run");
        onActiveSurfaceChange("run");
        return { ...pane, tabs: [fallback], activeTabId: fallback.id };
      }
      const index = pane.tabs.findIndex((tab) => tab.id === tabId);
      const tabs = pane.tabs.filter((tab) => tab.id !== tabId);
      const activeTabId =
        pane.activeTabId === tabId
          ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? tabs[0]!.id)
          : pane.activeTabId;
      const next = updatePane(current, paneId, (item) => ({
        ...item,
        tabs,
        activeTabId,
      }));
      const nextKind = tabs.find((tab) => tab.id === activeTabId)?.kind;
      if (paneId === activePaneId && nextKind) {
        onActiveSurfaceChange(nextKind);
      }
      return next;
    });
  }

  function selectTab(paneId: string, tab: WorkbenchTab) {
    setActivePaneId(paneId);
    setLayout((current) =>
      updatePane(current, paneId, (pane) => ({
        ...pane,
        activeTabId: tab.id,
      })),
    );
    onActiveSurfaceChange(tab.kind);
  }

  function moveTab(tabId: string, targetPaneId: string) {
    setLayout((current) => {
      const source = findPaneByTab(current, tabId);
      const target = findPane(current, targetPaneId);
      if (!source || !target || source.id === targetPaneId) return current;
      const tab = source.tabs.find((item) => item.id === tabId);
      if (!tab) return current;
      let next = updatePane(current, targetPaneId, (pane) => ({
        ...pane,
        tabs: [...pane.tabs, tab],
        activeTabId: tab.id,
      }));
      if (source.tabs.length === 1) {
        const fallback = createTab("run");
        next = updatePane(next, source.id, (pane) => ({
          ...pane,
          tabs: [fallback],
          activeTabId: fallback.id,
        }));
      } else {
        next = updatePane(next, source.id, (pane) => {
          const tabs = pane.tabs.filter((item) => item.id !== tabId);
          return {
            ...pane,
            tabs,
            activeTabId:
              pane.activeTabId === tabId
                ? (tabs[0]?.id ?? "")
                : pane.activeTabId,
          };
        });
      }
      setActivePaneId(targetPaneId);
      onActiveSurfaceChange(tab.kind);
      return next;
    });
  }

  function mergePane(paneId: string) {
    setLayout((current) => {
      const next = removePane(current, paneId);
      if (!next) return current;
      const pane = firstPane(next);
      setActivePaneId(pane.id);
      onActiveSurfaceChange(activeTab(next, pane.id)?.kind ?? "run");
      return next;
    });
  }

  function resizeSplit(
    splitId: string,
    ratio: number,
  ) {
    setLayout((current) =>
      updateSplit(current, splitId, (split) => ({
        ...split,
        ratio: clampRatio(ratio),
      })),
    );
  }

  function beginResize(
    event: ReactPointerEvent<HTMLDivElement>,
    split: WorkbenchSplit,
  ) {
    event.preventDefault();
    const container = event.currentTarget.parentElement;
    if (!container) return;
    const bounds = container.getBoundingClientRect();
    const move = (moveEvent: PointerEvent) => {
      const raw =
        split.orientation === "horizontal"
          ? (moveEvent.clientX - bounds.left) / bounds.width
          : (moveEvent.clientY - bounds.top) / bounds.height;
      resizeSplit(split.id, raw);
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop, { once: true });
  }

  function resetLayout() {
    const next = defaultLayout(activeSurface);
    localStorage.removeItem(storageKey);
    setLayout(next);
    setActivePaneId(firstPane(next).id);
    setMaximizedPaneId(undefined);
  }

  const displayedLayout = maximizedPaneId
    ? findPane(layout, maximizedPaneId)
    : layout;

  return (
    <div className="agent-workbench">
      <header className="workbench-commandbar">
        <nav aria-label="Workbench 화면">
          {(Object.keys(surfaceMeta) as WorkbenchSurfaceKind[]).map(
            (kind) => {
              const meta = surfaceMeta[kind];
              const Icon = meta.icon;
              return (
                <button
                  className={activeSurface === kind ? "active" : ""}
                  type="button"
                  key={kind}
                  onClick={() => activateSurface(kind)}
                  title={`${meta.title} · ${meta.shortcut}`}
                  aria-label={meta.ariaLabel}
                  aria-current={activeSurface === kind ? "page" : undefined}
                >
                  <Icon size={14} />
                  <span>{meta.title}</span>
                </button>
              );
            },
          )}
        </nav>
        <div className="workbench-command-actions">
          <button
            type="button"
            onClick={() => splitPane(activePaneId, "horizontal")}
            title="활성 화면을 좌우로 분할"
            aria-label="좌우 분할"
          >
            <Columns2 size={14} />
          </button>
          <button
            type="button"
            onClick={() => splitPane(activePaneId, "vertical")}
            title="활성 화면을 상하로 분할"
            aria-label="상하 분할"
          >
            <Rows2 size={14} />
          </button>
          <button
            type="button"
            onClick={resetLayout}
            title="Workbench 기본 배치 복원"
            aria-label="IDE 배치 초기화"
          >
            <RotateCcw size={14} />
          </button>
          <span aria-label={`${panes.length}개 pane`}>
            <PanelTop size={13} /> {panes.length}
          </span>
          <button
            type="button"
            onClick={onClose}
            title="Workbench 닫기"
            aria-label="IDE 패널 닫기"
          >
            <X size={15} />
          </button>
        </div>
      </header>
      <div
        className={`workbench-tree ${maximizedPaneId ? "maximized" : ""}`}
      >
        {displayedLayout &&
          renderNode(displayedLayout, {
            activePaneId,
            maximizedPaneId,
            onActivatePane: setActivePaneId,
            onSelectTab: selectTab,
            onCloseTab: closeTab,
            onMoveTab: moveTab,
            onSplit: splitPane,
            onMerge: mergePane,
            onMaximize: (paneId) =>
              setMaximizedPaneId((current) =>
                current === paneId ? undefined : paneId,
              ),
            onResizeStart: beginResize,
            onResize: resizeSplit,
            renderSurface,
          })}
      </div>
      <span className="sr-only" aria-live="polite">
        {maximizedPaneId
          ? "Workbench pane이 최대화되었습니다."
          : `${panes.length}개 pane이 표시됩니다.`}
      </span>
    </div>
  );
}

function renderNode(
  node: WorkbenchNode,
  actions: {
    activePaneId: string;
    maximizedPaneId?: string;
    onActivatePane: (paneId: string) => void;
    onSelectTab: (paneId: string, tab: WorkbenchTab) => void;
    onCloseTab: (paneId: string, tabId: string) => void;
    onMoveTab: (tabId: string, targetPaneId: string) => void;
    onSplit: (
      paneId: string,
      orientation: WorkbenchSplit["orientation"],
    ) => void;
    onMerge: (paneId: string) => void;
    onMaximize: (paneId: string) => void;
    onResizeStart: (
      event: ReactPointerEvent<HTMLDivElement>,
      split: WorkbenchSplit,
    ) => void;
    onResize: (splitId: string, ratio: number) => void;
    renderSurface: (
      surface: WorkbenchSurfaceKind,
      instanceId: string,
    ) => ReactNode;
  },
): ReactNode {
  if (node.type === "split") {
    return (
      <div
        className={`workbench-split ${node.orientation}`}
        data-split-id={node.id}
        key={node.id}
      >
        <div style={{ flexBasis: `${node.ratio * 100}%` }}>
          {renderNode(node.first, actions)}
        </div>
        <div
          className="workbench-divider"
          role="separator"
          aria-label={
            node.orientation === "horizontal"
              ? "좌우 pane 크기 조절"
              : "상하 pane 크기 조절"
          }
          aria-orientation={
            node.orientation === "horizontal" ? "vertical" : "horizontal"
          }
          aria-valuemin={20}
          aria-valuemax={80}
          aria-valuenow={Math.round(node.ratio * 100)}
          tabIndex={0}
          onPointerDown={(event) => actions.onResizeStart(event, node)}
          onKeyDown={(event) => {
            const decreasing =
              event.key === "ArrowLeft" || event.key === "ArrowUp";
            const increasing =
              event.key === "ArrowRight" || event.key === "ArrowDown";
            if (!decreasing && !increasing) return;
            event.preventDefault();
            actions.onResize(
              node.id,
              node.ratio + (decreasing ? -0.05 : 0.05),
            );
          }}
        />
        <div style={{ flexBasis: `${(1 - node.ratio) * 100}%` }}>
          {renderNode(node.second, actions)}
        </div>
      </div>
    );
  }

  const active =
    node.tabs.find((tab) => tab.id === node.activeTabId) ?? node.tabs[0];
  const activeTabDomId = active ? workbenchDomId("tab", active.id) : undefined;
  const activePanelDomId = active
    ? workbenchDomId("panel", active.id)
    : undefined;
  return (
    <section
      className={`workbench-pane ${actions.activePaneId === node.id ? "active" : ""}`}
      data-workbench-pane={node.id}
      tabIndex={-1}
      aria-label={`${active?.title ?? "빈"} pane`}
      onFocus={() => actions.onActivatePane(node.id)}
      onPointerDown={() => actions.onActivatePane(node.id)}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        const tabId = event.dataTransfer.getData(
          "application/x-ari-workbench-tab",
        );
        if (tabId) actions.onMoveTab(tabId, node.id);
      }}
    >
      <div className="workbench-tabbar">
        <div className="workbench-tabs" role="tablist" aria-label="열린 화면">
          {node.tabs.map((tab) => {
            const Icon = surfaceMeta[tab.kind].icon;
            const tabDomId = workbenchDomId("tab", tab.id);
            const panelDomId = workbenchDomId("panel", tab.id);
            return (
              <button
                className={`workbench-tab ${tab.id === active?.id ? "active" : ""}`}
                key={tab.id}
                id={tabDomId}
                type="button"
                role="tab"
                aria-controls={panelDomId}
                aria-selected={tab.id === active?.id}
                tabIndex={tab.id === active?.id ? 0 : -1}
                draggable
                onDragStart={(event) =>
                  event.dataTransfer.setData(
                    "application/x-ari-workbench-tab",
                    tab.id,
                  )
                }
                onClick={() => actions.onSelectTab(node.id, tab)}
              >
                <Icon size={13} />
                <span>{tab.title}</span>
              </button>
            );
          })}
        </div>
        <div className="workbench-pane-actions">
          <button
            type="button"
            title="활성 탭 닫기"
            aria-label={`${active?.title ?? "활성"} 탭 닫기`}
            disabled={!active}
            onClick={() => active && actions.onCloseTab(node.id, active.id)}
          >
            <X size={12} />
          </button>
          <button
            type="button"
            title="좌우 분할"
            aria-label="이 pane 좌우 분할"
            onClick={() => actions.onSplit(node.id, "horizontal")}
          >
            <Columns2 size={12} />
          </button>
          <button
            type="button"
            title="상하 분할"
            aria-label="이 pane 상하 분할"
            onClick={() => actions.onSplit(node.id, "vertical")}
          >
            <Rows2 size={12} />
          </button>
          <button
            type="button"
            title={
              actions.maximizedPaneId === node.id
                ? "전체 배치 복원"
                : "pane 최대화"
            }
            aria-label={
              actions.maximizedPaneId === node.id
                ? "pane 최대화 해제"
                : "pane 최대화"
            }
            onClick={() => actions.onMaximize(node.id)}
          >
            {actions.maximizedPaneId === node.id ? (
              <Minimize2 size={12} />
            ) : (
              <Maximize2 size={12} />
            )}
          </button>
          <button
            type="button"
            title="이 pane을 옆 pane과 합치기"
            aria-label="pane 합치기"
            onClick={() => actions.onMerge(node.id)}
          >
            <FileText size={12} />
          </button>
        </div>
      </div>
      <div
        id={activePanelDomId}
        className="workbench-surface"
        role="tabpanel"
        aria-labelledby={activeTabDomId}
      >
        {active
          ? actions.renderSurface(active.kind, active.id)
          : "표시할 화면이 없습니다."}
      </div>
    </section>
  );
}

function workbenchDomId(prefix: string, value: string) {
  return `workbench-${prefix}-${value.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

function createId(prefix: string) {
  return `${prefix}:${crypto.randomUUID()}`;
}

function createTab(kind: WorkbenchSurfaceKind): WorkbenchTab {
  return {
    id: createId("surface"),
    kind,
    title: surfaceMeta[kind].title,
  };
}

function defaultLayout(kind: WorkbenchSurfaceKind): WorkbenchPane {
  const tab = {
    id: `surface:root:${kind}`,
    kind,
    title: surfaceMeta[kind].title,
  };
  return {
    type: "pane",
    id: "pane:root",
    tabs: [tab],
    activeTabId: tab.id,
  };
}

function findPane(
  node: WorkbenchNode,
  paneId: string,
): WorkbenchPane | undefined {
  if (node.type === "pane") return node.id === paneId ? node : undefined;
  return findPane(node.first, paneId) ?? findPane(node.second, paneId);
}

function firstPane(node: WorkbenchNode): WorkbenchPane {
  return node.type === "pane" ? node : firstPane(node.first);
}

function collectPanes(node: WorkbenchNode): WorkbenchPane[] {
  return node.type === "pane"
    ? [node]
    : [...collectPanes(node.first), ...collectPanes(node.second)];
}

function findTab(
  node: WorkbenchNode,
  kind: WorkbenchSurfaceKind,
): { paneId: string; tab: WorkbenchTab } | undefined {
  for (const pane of collectPanes(node)) {
    const tab = pane.tabs.find((item) => item.kind === kind);
    if (tab) return { paneId: pane.id, tab };
  }
  return undefined;
}

function findPaneByTab(
  node: WorkbenchNode,
  tabId: string,
): WorkbenchPane | undefined {
  return collectPanes(node).find((pane) =>
    pane.tabs.some((tab) => tab.id === tabId),
  );
}

function activeTab(
  node: WorkbenchNode,
  paneId: string,
): WorkbenchTab | undefined {
  const pane = findPane(node, paneId);
  return (
    pane?.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane?.tabs[0]
  );
}

function updatePane(
  node: WorkbenchNode,
  paneId: string,
  update: (pane: WorkbenchPane) => WorkbenchPane,
): WorkbenchNode {
  if (node.type === "pane") return node.id === paneId ? update(node) : node;
  return {
    ...node,
    first: updatePane(node.first, paneId, update),
    second: updatePane(node.second, paneId, update),
  };
}

function updateSplit(
  node: WorkbenchNode,
  splitId: string,
  update: (split: WorkbenchSplit) => WorkbenchSplit,
): WorkbenchNode {
  if (node.type === "pane") return node;
  const next = {
    ...node,
    first: updateSplit(node.first, splitId, update),
    second: updateSplit(node.second, splitId, update),
  };
  return node.id === splitId ? update(next) : next;
}

function replaceNode(
  node: WorkbenchNode,
  targetId: string,
  replacement: WorkbenchNode,
): WorkbenchNode {
  if (node.id === targetId) return replacement;
  if (node.type === "pane") return node;
  return {
    ...node,
    first: replaceNode(node.first, targetId, replacement),
    second: replaceNode(node.second, targetId, replacement),
  };
}

function removePane(
  node: WorkbenchNode,
  paneId: string,
): WorkbenchNode | undefined {
  if (node.type === "pane") return node.id === paneId ? undefined : node;
  const first = removePane(node.first, paneId);
  const second = removePane(node.second, paneId);
  if (!first) return second;
  if (!second) return first;
  return { ...node, first, second };
}

function clampRatio(value: number) {
  return Math.min(0.8, Math.max(0.2, value));
}

function readStoredLayout(key: string): WorkbenchNode | undefined {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    return validNode(parsed) ? parsed : undefined;
  } catch {
    localStorage.removeItem(key);
    return undefined;
  }
}

function validNode(value: unknown, depth = 0): value is WorkbenchNode {
  if (!value || typeof value !== "object" || depth > 6) return false;
  const item = value as Record<string, unknown>;
  if (item.type === "pane") {
    if (
      typeof item.id !== "string" ||
      typeof item.activeTabId !== "string" ||
      !Array.isArray(item.tabs) ||
      item.tabs.length === 0 ||
      item.tabs.length > 12
    ) {
      return false;
    }
    return item.tabs.every((tab) => {
      if (!tab || typeof tab !== "object") return false;
      const candidate = tab as Record<string, unknown>;
      return (
        typeof candidate.id === "string" &&
        typeof candidate.title === "string" &&
        [
          "run",
          "agents",
          "files",
          "terminal",
          "inbox",
          "schedules",
          "review",
          "repositories",
          "usage",
          "browser",
        ].includes(
          String(candidate.kind),
        )
      );
    });
  }
  return (
    item.type === "split" &&
    typeof item.id === "string" &&
    (item.orientation === "horizontal" ||
      item.orientation === "vertical") &&
    typeof item.ratio === "number" &&
    item.ratio >= 0.2 &&
    item.ratio <= 0.8 &&
    validNode(item.first, depth + 1) &&
    validNode(item.second, depth + 1)
  );
}

function isEditableTarget(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT")
  );
}
