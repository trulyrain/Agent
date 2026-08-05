"use client";

/* eslint-disable @next/next/no-img-element -- Protected local preview URLs must not be proxied through the image optimizer. */

import { ChevronDown, ChevronRight, File, FileCode2, FileJson2, FileText, Folder, FolderOpen, Image as ImageIcon, LoaderCircle, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  LifecycleMutationLedger,
  isLifecycleConflict,
  lifecycleConflictGuidance,
  requestLifecycleMutation,
  requestProjectWorkspaceInventory,
  requestJson,
} from "./lifecycle-mutation-client";

type WorkspaceBinding = { id: string; projectId: string; displayName: string; kind: "managed" | "linked-folder"; access: "read" | "write"; status: string };
type PreviewKind = "text" | "markdown" | "json" | "image" | "pdf" | "unsupported";
type TreeEntry = { name: string; path: string; type: "file" | "directory"; symlink: boolean; size?: number; modifiedAt?: string; mime?: string; previewKind?: PreviewKind };
type FileMetadata = { workspaceId: string; name: string; path: string; type: "file" | "directory"; size: number; modifiedAt: string; mime: string; previewKind: PreviewKind; readOnly: true };
type PreviewTab = { key: string; metadata: FileMetadata; content?: string; error?: string; view: "rendered" | "source" };

function fileUrl(workspaceId: string, endpoint: string, relativePath: string) {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/${endpoint}?path=${encodeURIComponent(relativePath)}`;
}

export function WorkspaceFilesPanel({
  projectId,
  projectUpdatedAt,
  lifecycleLedger,
  onProjectUpdated,
  onConflict,
  onClose,
}: {
  projectId?: string;
  projectUpdatedAt?: string;
  lifecycleLedger: LifecycleMutationLedger;
  onProjectUpdated?: (updatedAt: string) => Promise<unknown> | unknown;
  onConflict?: () => Promise<unknown> | unknown;
  onClose: () => void;
}) {
  const [workspaces, setWorkspaces] = useState<WorkspaceBinding[]>([]);
  const [workspace, setWorkspace] = useState<WorkspaceBinding>();
  const [children, setChildren] = useState<Record<string, TreeEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ "": true });
  const [loadingPaths, setLoadingPaths] = useState<Record<string, boolean>>({});
  const [tabs, setTabs] = useState<PreviewTab[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string>();
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<Array<{ path: string; name: string; previewKind: PreviewKind; snippet?: string }>>([]);
  const [message, setMessage] = useState<string>();
  const [initializing, setInitializing] = useState(true);
  const [hydrated, setHydrated] = useState(false);
  const storageKey = projectId ? `ari:workspace-tabs:${projectId}` : "";

  const loadTree = useCallback(async (binding: WorkspaceBinding, relativePath: string) => {
    setLoadingPaths((current) => ({ ...current, [relativePath]: true }));
    try {
      const result = await requestJson<{ entries: TreeEntry[] }>(fileUrl(binding.id, "tree", relativePath), { cache: "no-store" });
      setChildren((current) => ({ ...current, [relativePath]: result.entries }));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "파일 목록을 불러오지 못했습니다.");
    } finally {
      setLoadingPaths((current) => ({ ...current, [relativePath]: false }));
    }
  }, []);

  const loadPreview = useCallback(async (binding: WorkspaceBinding, relativePath: string): Promise<PreviewTab> => {
    const metadata = (await requestJson<{ metadata: FileMetadata }>(fileUrl(binding.id, "files/metadata", relativePath), { cache: "no-store" })).metadata;
    const key = `${binding.id}:${relativePath}`;
    if (metadata.previewKind === "unsupported") return { key, metadata, error: "이 형식은 안전한 미리보기를 지원하지 않습니다.", view: "source" };
    if (metadata.previewKind === "image" || metadata.previewKind === "pdf") return { key, metadata, view: "rendered" };
    try {
      const preview = await requestJson<{ content: string }>(fileUrl(binding.id, "files/preview", relativePath), { cache: "no-store" });
      return { key, metadata, content: preview.content, view: "rendered" };
    } catch (error) {
      return { key, metadata, error: error instanceof Error ? error.message : "미리보기를 불러오지 못했습니다.", view: "source" };
    }
  }, []);

  const refreshEmptyWorkspaceInventory = useCallback(async () => {
    if (!projectId) return;
    const latest = await requestProjectWorkspaceInventory<WorkspaceBinding>(projectId);
    setWorkspaces(latest);
    const selected = latest.find((item) => item.kind === "managed") ?? latest[0];
    setWorkspace(selected);
    if (!selected) return;
    setChildren({});
    setExpanded({ "": true });
    setTabs([]);
    setActiveTabKey(undefined);
    await loadTree(selected, "");
  }, [loadTree, projectId]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setInitializing(true);
      setHydrated(false);
      setWorkspace(undefined);
      setWorkspaces([]);
      setChildren({});
      setTabs([]);
      setActiveTabKey(undefined);
      if (!projectId) setInitializing(false);
    });
    if (!projectId) return () => { cancelled = true; };
    void requestProjectWorkspaceInventory<WorkspaceBinding>(projectId)
      .then(async (workspaces) => {
        if (cancelled) return;
        setWorkspaces(workspaces);
        const stored = sessionStorage.getItem(storageKey);
        let storedState: {
          workspaceId?: string;
          paths?: string[];
          activePath?: string;
        } = {};
        if (stored) {
          try {
            storedState = JSON.parse(stored) as typeof storedState;
          } catch {
            sessionStorage.removeItem(storageKey);
          }
        }
        const selected =
          workspaces.find(
            (item) => item.id === storedState.workspaceId,
          ) ??
          workspaces.find((item) => item.kind === "managed") ??
          workspaces[0];
        setWorkspace(selected);
        if (!selected) return;
        await loadTree(selected, "");
        if (!storedState.paths?.length) return;
        try {
          const restored = await Promise.all(
            storedState.paths
              .slice(0, 8)
              .map((item) => loadPreview(selected, item)),
          );
          if (cancelled) return;
          setTabs(restored);
          const active =
            restored.find(
              (item) =>
                item.metadata.path === storedState.activePath,
            ) ?? restored[0];
          setActiveTabKey(active?.key);
        } catch {
          sessionStorage.removeItem(storageKey);
        }
      })
      .catch((error) => { if (!cancelled) setMessage(error instanceof Error ? error.message : "Workspace를 불러오지 못했습니다."); })
      .finally(() => { if (!cancelled) { setInitializing(false); setHydrated(true); } });
    return () => { cancelled = true; };
  }, [loadPreview, loadTree, projectId, storageKey]);

  useEffect(() => {
    if (!hydrated || !storageKey) return;
    const active = tabs.find((tab) => tab.key === activeTabKey);
    sessionStorage.setItem(storageKey, JSON.stringify({ workspaceId: workspace?.id, paths: tabs.map((tab) => tab.metadata.path), activePath: active?.metadata.path }));
  }, [activeTabKey, hydrated, storageKey, tabs, workspace?.id]);

  async function selectWorkspace(workspaceId: string) {
    const selected = workspaces.find(
      (item) => item.id === workspaceId,
    );
    if (!selected || selected.id === workspace?.id) return;
    setWorkspace(selected);
    setChildren({});
    setExpanded({ "": true });
    setTabs([]);
    setActiveTabKey(undefined);
    setSearchResults([]);
    setMessage(undefined);
    await loadTree(selected, "");
  }

  async function openFile(entry: Pick<TreeEntry, "path">) {
    if (!workspace) return;
    const key = `${workspace.id}:${entry.path}`;
    const existing = tabs.find((tab) => tab.key === key);
    if (existing) { setActiveTabKey(key); return; }
    setMessage(undefined);
    try {
      const next = await loadPreview(workspace, entry.path);
      setTabs((current) => [...current, next]);
      setActiveTabKey(next.key);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "미리보기를 열지 못했습니다.");
    }
  }

  async function toggleFolder(entry: TreeEntry) {
    if (!workspace) return;
    const next = !expanded[entry.path];
    setExpanded((current) => ({ ...current, [entry.path]: next }));
    if (next && !children[entry.path]) await loadTree(workspace, entry.path);
  }

  async function searchFiles() {
    if (!workspace || !searchQuery.trim()) { setSearchResults([]); return; }
    try {
      const result = await requestJson<{ results: typeof searchResults }>(`/api/workspaces/${encodeURIComponent(workspace.id)}/search?q=${encodeURIComponent(searchQuery.trim())}&path=`, { cache: "no-store" });
      setSearchResults(result.results);
      setMessage(result.results.length ? undefined : "검색 결과가 없습니다.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "파일을 검색하지 못했습니다.");
    }
  }

  function closeTab(key: string) {
    setTabs((current) => {
      const index = current.findIndex((tab) => tab.key === key);
      const next = current.filter((tab) => tab.key !== key);
      if (activeTabKey === key) setActiveTabKey(next[Math.min(index, Math.max(0, next.length - 1))]?.key);
      return next;
    });
  }

  function moveTab(fromKey: string, toKey: string) {
    if (fromKey === toKey) return;
    setTabs((current) => {
      const from = current.findIndex((tab) => tab.key === fromKey);
      const to = current.findIndex((tab) => tab.key === toKey);
      if (from < 0 || to < 0) return current;
      const next = [...current];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item!);
      return next;
    });
  }

  const activeTab = tabs.find((tab) => tab.key === activeTabKey);
  return <>
    <div className="inspector-header file-inspector-header"><div><FolderOpen size={17} /><strong>프로젝트 파일</strong></div><button className="icon-button" onClick={onClose} aria-label="파일 패널 닫기"><X size={17} /></button></div>
    <div className="file-panel-body">
      {initializing ? <div className="file-panel-state"><LoaderCircle className="spin" size={20} />Workspace 확인 중</div> : !workspace ? <WorkspaceEmpty projectId={projectId} projectUpdatedAt={projectUpdatedAt} lifecycleLedger={lifecycleLedger} onConflict={async () => { await onConflict?.(); await refreshEmptyWorkspaceInventory(); }} onCreated={async (binding, updatedAt) => { setWorkspace(binding); setWorkspaces([binding]); await onProjectUpdated?.(updatedAt); void loadTree(binding, ""); }} /> : <>
        <section className="file-browser" aria-label="파일 브라우저">
          <div className="file-workspace-label"><div><strong>{workspace.displayName}</strong><span>{workspace.kind === "linked-folder" ? "연결 폴더 · 읽기 전용" : "서버 관리 workspace · 브라우저 읽기 전용"}</span></div><span>{workspace.status}</span>{workspaces.length > 1 && <select aria-label="표시할 workspace" value={workspace.id} onChange={(event) => void selectWorkspace(event.target.value)}>{workspaces.map((item) => <option key={item.id} value={item.id}>{item.kind === "managed" ? "Managed · 산출물" : "Linked · 소스"} — {item.displayName}</option>)}</select>}</div>
          <div className="file-search"><Search size={14} /><input aria-label="Workspace 파일 검색" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void searchFiles(); }} placeholder="파일명 또는 내용 검색" /><button type="button" onClick={() => void searchFiles()}>검색</button></div>
          {searchQuery.trim() && searchResults.length > 0 ? <div className="file-search-results" role="listbox" aria-label="파일 검색 결과">{searchResults.map((result) => <button type="button" role="option" aria-selected={activeTab?.metadata.path === result.path} key={result.path} onClick={() => void openFile(result)}><FileIcon kind={result.previewKind} /><span><strong>{result.name}</strong><small>{result.path}</small>{result.snippet && <small>{result.snippet}</small>}</span></button>)}</div> : <div className="file-tree" role="tree" aria-label={`${workspace.displayName} 파일 트리`}><TreeLevel parent="" nodes={children} expanded={expanded} loading={loadingPaths} activePath={activeTab?.metadata.path} onFolder={toggleFolder} onFile={openFile} /></div>}
          <div className="file-readonly-actions" aria-label="파일 변경 기능"><button type="button" disabled title="파일 쓰기 승인과 복구가 구현되는 AC-03 이후 제공됩니다.">업로드</button><button type="button" disabled title="파일 쓰기 승인과 복구가 구현되는 AC-03 이후 제공됩니다.">이름 변경</button><button type="button" disabled title="파일 쓰기 승인과 복구가 구현되는 AC-03 이후 제공됩니다.">삭제</button></div>
        </section>
        <section className="file-preview" aria-label="파일 미리보기">
          <div className="preview-tabs" aria-label="열린 파일">{tabs.map((tab) => <div className={`preview-tab ${tab.key === activeTabKey ? "active" : ""}`} draggable onDragStart={(event) => event.dataTransfer.setData("text/plain", tab.key)} onDragOver={(event) => event.preventDefault()} onDrop={(event) => moveTab(event.dataTransfer.getData("text/plain"), tab.key)} key={tab.key}><button type="button" aria-pressed={tab.key === activeTabKey} onClick={() => setActiveTabKey(tab.key)}>{tab.metadata.name}</button><button type="button" aria-label={`${tab.metadata.name} 탭 닫기`} onClick={() => closeTab(tab.key)}><X size={12} /></button></div>)}</div>
          {activeTab ? <Preview tab={activeTab} workspaceId={workspace.id} workspaceName={workspace.displayName} onView={(view) => setTabs((current) => current.map((tab) => tab.key === activeTab.key ? { ...tab, view } : tab))} /> : <div className="preview-empty"><FileText size={24} /><strong>파일을 선택하세요</strong><p>지원되는 파일은 이 영역에 탭으로 열립니다.</p></div>}
        </section>
      </>}
      {message && <div className="file-panel-message" role="status">{message}</div>}
    </div>
  </>;
}

export function ProjectWorkspaceSettings({
  projectId,
  projectUpdatedAt,
  lifecycleLedger,
  onChanged,
  onConflict,
}: {
  projectId: string;
  projectUpdatedAt: string;
  lifecycleLedger: LifecycleMutationLedger;
  onChanged?: (updatedAt: string) => Promise<unknown> | unknown;
  onConflict?: () => Promise<unknown> | unknown;
}) {
  const [workspaces, setWorkspaces] = useState<WorkspaceBinding[]>([]);
  const [linkedRoot, setLinkedRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const managed = workspaces.find((item) => item.kind === "managed");
  const linked = workspaces.find((item) => item.kind === "linked-folder");

  async function refreshWorkspaces() {
    const latest = await requestProjectWorkspaceInventory<WorkspaceBinding>(projectId);
    setWorkspaces(latest);
  }

  useEffect(() => {
    void requestProjectWorkspaceInventory<WorkspaceBinding>(projectId)
      .then((latest) => setWorkspaces(latest))
      .catch((error) => setMessage(error instanceof Error ? error.message : "Workspace 상태를 불러오지 못했습니다."));
  }, [projectId]);

  async function bind(kind: "managed" | "linked-folder") {
    setBusy(true);
    try {
      const existing = kind === "managed" ? managed : linked;
      const body = { kind, ...(kind === "linked-folder" ? { linkedRoot: linkedRoot.trim() } : {}), ...(existing ? { replace: true } : {}) };
      const result = await postWorkspaceBinding({
        ledger: lifecycleLedger,
        projectId,
        projectUpdatedAt,
        body,
      });
      setWorkspaces((current) => [
        result.workspace,
        ...current.filter((item) => item.kind !== kind),
      ]);
      setLinkedRoot("");
      setMessage("Workspace 연결을 저장했습니다.");
      await onChanged?.(result.projectUpdatedAt);
    } catch (error) {
      if (isLifecycleConflict(error)) {
        const guidance = lifecycleConflictGuidance(error);
        const refreshes = await Promise.allSettled([
          Promise.resolve(onConflict?.()),
          refreshWorkspaces(),
        ]);
        setMessage(refreshes.some((result) => result.status === "rejected")
          ? `${guidance} Workspace 목록을 다시 불러오지 못했습니다.`
          : guidance);
      } else {
        setMessage(error instanceof Error ? error.message : "Workspace를 연결하지 못했습니다.");
      }
    } finally { setBusy(false); }
  }

  return <fieldset className="project-workspace-settings"><legend>로컬 작업 공간</legend>
    <p>Coder 격리 실행에는 서버 관리 workspace와 소스 저장소 연결 폴더가 모두 필요합니다.</p>
    {managed ? <div className="workspace-binding-summary"><FolderOpen size={17} /><div><strong>{managed.displayName}</strong><span>서버 관리 workspace · 산출물과 worktree</span></div><small>{managed.status}</small></div> : <p>서버 관리 workspace가 없습니다.</p>}
    <button type="button" disabled={busy || Boolean(managed)} onClick={() => void bind("managed")}>{managed ? "서버 관리 workspace 준비됨" : "서버 관리 workspace 만들기"}</button>
    {linked ? <div className="workspace-binding-summary"><FolderOpen size={17} /><div><strong>{linked.displayName}</strong><span>소스 저장소 연결 폴더 · 읽기 전용</span></div><small>{linked.status}</small></div> : <p>소스 저장소 연결 폴더가 없습니다.</p>}
    <label>서버 PC의 로컬 폴더<input value={linkedRoot} onChange={(event) => setLinkedRoot(event.target.value)} placeholder="예: E:\\Work\\project" /></label>
    <button type="button" disabled={busy || !linkedRoot.trim()} onClick={() => void bind("linked-folder")}>{linked ? "소스 저장소 연결 변경" : "읽기 전용으로 연결"}</button>
    <p>절대경로는 서버에서만 검증·저장됩니다. 브라우저에는 경로 원문을 다시 반환하지 않습니다.</p>
    {message && <span role="status">{message}</span>}
  </fieldset>;
}

function WorkspaceEmpty({
  projectId,
  projectUpdatedAt,
  lifecycleLedger,
  onCreated,
  onConflict,
}: {
  projectId?: string;
  projectUpdatedAt?: string;
  lifecycleLedger: LifecycleMutationLedger;
  onCreated: (binding: WorkspaceBinding, projectUpdatedAt: string) => Promise<unknown> | unknown;
  onConflict?: () => Promise<unknown> | unknown;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  async function create() {
    if (!projectId || !projectUpdatedAt) return;
    setBusy(true);
    try {
      const result = await postWorkspaceBinding({
        ledger: lifecycleLedger,
        projectId,
        projectUpdatedAt,
        body: { kind: "managed" },
      });
      await onCreated(result.workspace, result.projectUpdatedAt);
    } catch (error) {
      if (isLifecycleConflict(error)) {
        const guidance = lifecycleConflictGuidance(error);
        try {
          await onConflict?.();
          setMessage(guidance);
        } catch {
          setMessage(`${guidance} Workspace 목록을 다시 불러오지 못했습니다.`);
        }
      } else {
        setMessage(error instanceof Error ? error.message : "Workspace를 만들지 못했습니다.");
      }
    } finally { setBusy(false); }
  }
  return <div className="file-panel-state"><FolderOpen size={28} /><strong>프로젝트 workspace가 없습니다</strong><p>서버 PC에 이 Project 전용 폴더 계층을 만듭니다.</p><button type="button" disabled={!projectId || !projectUpdatedAt || busy} onClick={() => void create()}>{busy ? "만드는 중…" : "관리 workspace 만들기"}</button>{message && <span role="status">{message}</span>}</div>;
}

async function postWorkspaceBinding({
  ledger,
  projectId,
  projectUpdatedAt,
  body,
}: {
  ledger: LifecycleMutationLedger;
  projectId: string;
  projectUpdatedAt: string;
  body: Record<string, unknown>;
}) {
  const url = `/api/projects/${encodeURIComponent(projectId)}/workspace-bindings`;
  return requestLifecycleMutation<{
    workspace: WorkspaceBinding;
    projectUpdatedAt: string;
  }>(ledger, {
    method: "POST",
    url,
    expectedUpdatedAt: projectUpdatedAt,
    body,
  });
}

function TreeLevel({ parent, nodes, expanded, loading, activePath, onFolder, onFile }: { parent: string; nodes: Record<string, TreeEntry[]>; expanded: Record<string, boolean>; loading: Record<string, boolean>; activePath?: string; onFolder: (entry: TreeEntry) => void; onFile: (entry: TreeEntry) => void }) {
  return <div role="group">{loading[parent] && <div className="tree-loading"><LoaderCircle className="spin" size={13} />불러오는 중</div>}{(nodes[parent] ?? []).map((entry) => <div className="tree-entry" key={entry.path}><button type="button" role="treeitem" aria-expanded={entry.type === "directory" ? Boolean(expanded[entry.path]) : undefined} aria-selected={entry.type === "file" && activePath === entry.path} className={entry.type === "file" && activePath === entry.path ? "selected" : ""} onClick={() => entry.type === "directory" ? void onFolder(entry) : void onFile(entry)}>{entry.type === "directory" ? expanded[entry.path] ? <ChevronDown size={14} /> : <ChevronRight size={14} /> : <span className="tree-spacer" />}<FileIcon kind={entry.type === "directory" ? undefined : entry.previewKind} directory={entry.type === "directory"} /><span>{entry.name}</span></button>{entry.type === "directory" && expanded[entry.path] && <div className="tree-children"><TreeLevel parent={entry.path} nodes={nodes} expanded={expanded} loading={loading} activePath={activePath} onFolder={onFolder} onFile={onFile} /></div>}</div>)}</div>;
}

function FileIcon({ kind, directory = false }: { kind?: PreviewKind; directory?: boolean }) {
  if (directory) return <Folder size={14} />;
  if (kind === "json") return <FileJson2 size={14} />;
  if (kind === "image") return <ImageIcon size={14} />;
  if (kind === "text") return <FileCode2 size={14} />;
  return <File size={14} />;
}

function Preview({ tab, workspaceId, workspaceName, onView }: { tab: PreviewTab; workspaceId: string; workspaceName: string; onView: (view: "rendered" | "source") => void }) {
  const metadata = tab.metadata;
  const binaryUrl = fileUrl(workspaceId, "files/preview", metadata.path);
  function download() {
    if (!window.confirm(`${workspaceName}\n${metadata.name} (${formatBytes(metadata.size)})\n이 파일을 다운로드할까요?`)) return;
    const anchor = document.createElement("a");
    anchor.href = fileUrl(workspaceId, "files/download", metadata.path);
    anchor.download = metadata.name;
    anchor.click();
  }
  return <div className="preview-document">
    <header><div><strong>{metadata.name}</strong><span>{formatBytes(metadata.size)} · {metadata.mime}</span></div><div>{(metadata.previewKind === "markdown" || metadata.previewKind === "json") && <><button type="button" className={tab.view === "rendered" ? "active" : ""} onClick={() => onView("rendered")}>{metadata.previewKind === "json" ? "트리" : "미리보기"}</button><button type="button" className={tab.view === "source" ? "active" : ""} onClick={() => onView("source")}>소스</button></>}<button type="button" onClick={download}>다운로드</button></div></header>
    <div className="preview-content">{tab.error ? <div className="preview-error">{tab.error}</div> : metadata.previewKind === "image" ? <img src={binaryUrl} alt={metadata.name} /> : metadata.previewKind === "pdf" ? <iframe src={binaryUrl} title={`${metadata.name} PDF 미리보기`} /> : metadata.previewKind === "markdown" && tab.view === "rendered" ? <MarkdownPreview content={tab.content ?? ""} /> : metadata.previewKind === "json" && tab.view === "rendered" ? <JsonPreview content={tab.content ?? ""} /> : <pre>{tab.content}</pre>}</div>
  </div>;
}

function MarkdownPreview({ content }: { content: string }) {
  return <article className="markdown-preview">{content.split(/\r?\n/).map((line, index) => line.startsWith("### ") ? <h3 key={index}>{line.slice(4)}</h3> : line.startsWith("## ") ? <h2 key={index}>{line.slice(3)}</h2> : line.startsWith("# ") ? <h1 key={index}>{line.slice(2)}</h1> : line.startsWith("- ") ? <li key={index}>{line.slice(2)}</li> : line.startsWith("> ") ? <blockquote key={index}>{line.slice(2)}</blockquote> : <p key={index}>{line || "\u00a0"}</p>)}</article>;
}

function JsonPreview({ content }: { content: string }) {
  const value = useMemo(() => { try { return JSON.parse(content) as unknown; } catch { return undefined; } }, [content]);
  if (value === undefined) return <div className="preview-error">유효한 JSON이 아닙니다.</div>;
  return <div className="json-preview"><JsonNode value={value} label="root" /></div>;
}

function JsonNode({ value, label }: { value: unknown; label: string }) {
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return <details open><summary>{label} {Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`}</summary><div>{entries.map(([key, child]) => <JsonNode key={key} label={key} value={child} />)}</div></details>;
  }
  return <div><strong>{label}:</strong> <span>{JSON.stringify(value)}</span></div>;
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}
