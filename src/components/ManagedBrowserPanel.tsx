"use client";

import { Globe2, Image as ImageIcon, LoaderCircle, RefreshCw, ShieldCheck, Wrench, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import type { ManagedBrowserSession } from "@/agent-host/protocol";

type PublicToolInvocation = {
  invocationId: string;
  version: number;
  toolId: string;
  configurationRevision: number;
  runtimeRevision: number;
  capabilityRegistryRevision: number;
  provenance: { taskId: string; attemptId: string; packageDigestSha256: string };
  operation: string;
  risk: "R0" | "R1" | "R2";
  approvalRequired: boolean;
  approved: boolean;
  state: "awaiting-approval" | "ready" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  resultByteCount?: number;
  resultMediaType?: string;
  usageSource?: "provider_reported" | "estimated" | "unavailable";
  failureCode?: string;
  createdAt: string;
  updatedAt: string;
};

export function ManagedBrowserPanel({ runId, executionLabels = {}, onClose }: { runId?: string; executionLabels?: Record<string, { agent: string; provider: string; model: string }>; onClose: () => void }) {
  const [sessions, setSessions] = useState<ManagedBrowserSession[]>([]);
  const [invocations, setInvocations] = useState<PublicToolInvocation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [results, setResults] = useState<Record<string, { content: string; sha256: string; byteCount: number }>>({});
  const [resultLoading, setResultLoading] = useState<string>();
  const load = useCallback(async () => {
    setLoading(true); setError(undefined);
    try {
      const query = runId ? `?runId=${encodeURIComponent(runId)}` : "";
      const [browserResponse, toolResponse] = await Promise.all([
        fetch(`/api/managed-browser/sessions${query}`, { cache: "no-store" }),
        runId ? fetch(`/api/managed-tools/invocations?runId=${encodeURIComponent(runId)}`, { cache: "no-store" }) : undefined,
      ]);
      const browserBody = await browserResponse.json().catch(() => ({}));
      if (!browserResponse.ok) throw new Error(browserBody.error ?? `HTTP ${browserResponse.status}`);
      const toolBody = toolResponse ? await toolResponse.json().catch(() => ({})) : { invocations: [] };
      if (toolResponse && !toolResponse.ok) throw new Error(toolBody.error ?? `HTTP ${toolResponse.status}`);
      setSessions(browserBody.sessions ?? []);
      setInvocations(toolBody.invocations ?? []);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Browser session을 불러오지 못했습니다."); }
    finally { setLoading(false); }
  }, [runId]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  const loadResult = useCallback(async (invocationId: string) => {
    setResultLoading(invocationId); setError(undefined);
    try {
      const response = await fetch(`/api/managed-tools/invocations/${encodeURIComponent(invocationId)}/result`, { cache: "no-store" });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
      setResults((current) => ({ ...current, [invocationId]: body }));
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Tool 결과를 불러오지 못했습니다."); }
    finally { setResultLoading(undefined); }
  }, []);
  return <section className="managed-browser-panel" aria-label="Managed Tool과 Browser 실행 이력">
    <header className="inspector-header"><div><Globe2 aria-hidden="true" /><span><strong>Tools & Browser</strong><small>Host-owned execution · 안전한 metadata</small></span></div><div><button type="button" onClick={() => void load()} aria-label="Tool 및 Browser 이력 새로고침"><RefreshCw className={loading ? "spin" : undefined} /></button><button type="button" onClick={onClose} aria-label="Tool 및 Browser 화면 닫기"><X /></button></div></header>
    <div className="inspector-scroll">
      {!runId && <div className="workbench-empty"><Globe2 /><strong>활성 Work를 선택하세요</strong><p>Agent가 사용한 Browser session과 capture가 여기에 표시됩니다.</p></div>}
      {runId && loading && <div className="workbench-empty"><LoaderCircle className="spin" /><p>Browser session을 확인하는 중입니다.</p></div>}
      {error && <div className="panel-error" role="alert">{error}</div>}
      {runId && !loading && !error && sessions.length === 0 && invocations.length === 0 && <div className="workbench-empty"><ShieldCheck /><strong>Tool 실행 없음</strong><p>이 Work에서는 managed Tool 또는 Browser가 호출되지 않았습니다.</p></div>}
      {invocations.map((invocation) => <article className="managed-tool-invocation" key={invocation.invocationId}>
        <header><div><Wrench /><span><strong>{invocation.toolId}</strong><small>{invocation.operation} · {invocation.provenance.taskId}</small></span></div><span className={`browser-state ${invocation.state}`}>{toolState(invocation.state)}</span></header>
        <dl><div><dt>Runtime</dt><dd>config {invocation.configurationRevision} · runtime {invocation.runtimeRevision}</dd></div><div><dt>Capability</dt><dd>rev {invocation.capabilityRegistryRevision} · {invocation.risk}</dd></div><div><dt>Approval</dt><dd>{invocation.approvalRequired ? invocation.approved ? "승인됨" : "승인 대기" : "불필요"}</dd></div></dl>
        {executionLabels[invocation.provenance.attemptId] && <p className="managed-tool-owner">{executionLabels[invocation.provenance.attemptId].agent} · {executionLabels[invocation.provenance.attemptId].provider} · {executionLabels[invocation.provenance.attemptId].model}</p>}
        <p>Attempt {invocation.provenance.attemptId} · package {shortHash(invocation.provenance.packageDigestSha256)}</p>
        <small>{invocation.usageSource ? `사용량 ${invocation.usageSource}` : "사용량 정산 대기"}{invocation.failureCode ? ` · ${invocation.failureCode}` : ""}</small>
        {invocation.state === "completed" && !results[invocation.invocationId] && <button className="managed-tool-result-toggle" type="button" disabled={Boolean(resultLoading)} onClick={() => void loadResult(invocation.invocationId)}>{resultLoading === invocation.invocationId ? <LoaderCircle className="spin" /> : null} 결과 보기</button>}
        {results[invocation.invocationId] && <div className="managed-tool-result"><header><strong>검증된 결과</strong><small>{results[invocation.invocationId].byteCount.toLocaleString()} bytes · {shortHash(results[invocation.invocationId].sha256)}</small></header><pre>{results[invocation.invocationId].content}</pre><button type="button" onClick={() => setResults((current) => { const next = { ...current }; delete next[invocation.invocationId]; return next; })}>닫기</button></div>}
      </article>)}
      {sessions.map((session) => <article className="managed-browser-session" key={session.sessionId}>
        <header><div><strong>{session.sessionId}</strong><small>{session.provenance.taskId} · {session.provenance.attemptId}</small></div><span className={`browser-state ${session.state}`}>{browserState(session.state)}</span></header>
        <dl><div><dt>허용 Origin</dt><dd>{session.allowedOrigins.join(", ")}</dd></div><div><dt>Tabs</dt><dd>{session.tabs.length}</dd></div><div><dt>Captures</dt><dd>{session.artifacts.length}</dd></div></dl>
        {session.tabs.map((tab) => <div className="managed-browser-tab" key={tab.tabId}><Globe2 /><span><strong>{tab.origin}</strong><small>path {shortHash(tab.pathHashSha256)} · title {tab.titleHashSha256 ? shortHash(tab.titleHashSha256) : "없음"}</small></span></div>)}
        {session.artifacts.map((artifact) => <div className="managed-browser-artifact" key={artifact.artifactId}><ImageIcon aria-hidden="true" /><span><strong>{artifact.kind}</strong><small>{artifact.mediaType} · {artifact.byteCount.toLocaleString()} bytes · {shortHash(artifact.sha256)}</small></span></div>)}
      </article>)}
    </div>
  </section>;
}

function shortHash(value: string) { return `${value.slice(0, 8)}…${value.slice(-6)}`; }
function browserState(value: ManagedBrowserSession["state"]) { return value === "active" ? "실행 중" : value === "closed" ? "종료" : value === "interrupted" ? "재시작으로 중단" : "실패"; }
function toolState(value: PublicToolInvocation["state"]) { return value === "awaiting-approval" ? "승인 대기" : value === "ready" ? "실행 준비" : value === "running" ? "실행 중" : value === "completed" ? "완료" : value === "cancelled" ? "취소" : value === "interrupted" ? "재시작으로 중단" : "실패"; }
