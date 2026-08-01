"use client";

import {
  ArrowLeft,
  Check,
  ChevronRight,
  CircleAlert,
  Fingerprint,
  Inbox,
  KeyRound,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import styles from "./remote.module.css";

const CREDENTIAL_KEY = "ari.remote-credential.v1";

type CredentialReference = {
  schemaVersion: 1;
  deviceId: string;
  credentialId: string;
};

type Clarification = {
  gateId: string;
  requestHash: string;
  question: string;
  state: "open" | "answering";
  version: number;
  createdAt: string;
};

type RemoteRun = {
  runId: string;
  projectId: string;
  threadId: string;
  objective: string;
  status: string;
  approvalPending: boolean;
  planSummary?: string;
  clarification?: Clarification;
  updatedAt: string;
  plan?: {
    summary: string;
    tasks: Array<{ id: string; title: string; description: string; role: string }>;
  };
  tasks?: Array<{ taskId: string; title: string; description: string; role: string; status: string; attempt: number }>;
  events?: Array<{ eventId: string; type: string; label?: string; message?: string; createdAt: string }>;
};

type Artifact = {
  taskId: string;
  attemptId: string;
  commitSha: string;
  artifactId: string;
  relativePath: string;
  contentSha256: string;
  byteCount: number;
  mediaType: string;
};

type RemoteDiff = {
  attemptId: string;
  fileCount: number;
  additions: number;
  deletions: number;
  truncated: boolean;
  diffSha256: string;
  files: Array<{ relativePath: string; additions: number; deletions: number; binary: boolean }>;
};

export function RemotePwaApp() {
  const [credential, setCredential] = useState<CredentialReference>();
  const [authenticated, setAuthenticated] = useState(false);
  const [runs, setRuns] = useState<RemoteRun[]>([]);
  const [selected, setSelected] = useState<RemoteRun>();
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [diffs, setDiffs] = useState<Record<string, RemoteDiff>>({});
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState<string>();
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string>();
  const [pairingInvitation, setPairingInvitation] = useState<string>();
  const [transport, setTransport] = useState<"loopback" | "remote">();
  const selectedRunIdRef = useRef<string | undefined>(undefined);

  const inspectSession = useCallback(async () => {
    try {
      await requestJson("/api/remote/session");
      setAuthenticated(true);
      return true;
    } catch {
      setAuthenticated(false);
      return false;
    }
  }, []);

  const loadInbox = useCallback(async () => {
    const body = await requestJson<{
      remoteInbox: { questions: RemoteRun[]; approvals: RemoteRun[] };
    }>("/api/remote/inbox");
    const items = [...body.remoteInbox.questions, ...body.remoteInbox.approvals]
      .filter((run, index, all) => all.findIndex((item) => item.runId === run.runId) === index)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    setRuns(items);
  }, []);

  const openRun = useCallback(async (runId: string) => {
    setBusy("detail");
    setError(undefined);
    try {
      const [detail, manifest] = await Promise.all([
        requestJson<{ remoteRun: RemoteRun }>(`/api/remote/runs/${encodeURIComponent(runId)}`),
        requestJson<{ remoteArtifacts: { artifacts: Artifact[] } }>(
          `/api/remote/runs/${encodeURIComponent(runId)}/artifacts`,
        ),
      ]);
      setSelected(detail.remoteRun);
      setArtifacts(manifest.remoteArtifacts.artifacts);
      setDiffs({});
      setAnswer("");
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusy(undefined);
    }
  }, []);

  useEffect(() => {
    const hostname = location.hostname.toLowerCase();
    queueMicrotask(() => setTransport(
      hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1"
        ? "loopback"
        : "remote",
    ));
    const invitation = new URLSearchParams(location.hash.slice(1)).get("pair");
    if (invitation) {
      queueMicrotask(() => setPairingInvitation(invitation));
      history.replaceState(null, "", `${location.pathname}${location.search}`);
    }
    try {
      const raw = localStorage.getItem(CREDENTIAL_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as CredentialReference;
        if (parsed.schemaVersion === 1 && parsed.deviceId && parsed.credentialId) {
          queueMicrotask(() => setCredential(parsed));
        }
      }
    } catch {
      localStorage.removeItem(CREDENTIAL_KEY);
    }
    queueMicrotask(() => void inspectSession());
    if ("serviceWorker" in navigator) {
      void navigator.serviceWorker.register("/ari-sw.js", { scope: "/remote" });
    }
  }, [inspectSession]);

  useEffect(() => {
    selectedRunIdRef.current = selected?.runId;
  }, [selected?.runId]);

  useEffect(() => {
    if (!authenticated) return;
    queueMicrotask(() => {
      void loadInbox().catch((nextError) => setError(errorText(nextError)));
    });
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${protocol}//${location.host}/api/remote/realtime`);
    socket.addEventListener("open", () => setConnected(true));
    socket.addEventListener("message", (event) => {
      try {
        const value = JSON.parse(String(event.data));
        if (value.type === "invalidate") {
          void loadInbox();
          if (selectedRunIdRef.current) void openRun(selectedRunIdRef.current);
        }
      } catch {
        socket.close(1002, "invalid message");
      }
    });
    socket.addEventListener("close", (event) => {
      setConnected(false);
      if (event.code === 4001) {
        setAuthenticated(false);
        setError(
          `세션이 만료되었거나 이 장치의 권한이 폐기되었습니다. ` +
            `(WebSocket 4001 · ${new Date().toLocaleTimeString()})`,
        );
      }
    });
    return () => socket.close(1000, "view closed");
  }, [authenticated, loadInbox, openRun]);

  async function pair() {
    if (!window.PublicKeyCredential || !navigator.credentials) {
      setError("이 브라우저는 Passkey를 지원하지 않습니다.");
      return;
    }
    setBusy("pair");
    setError(undefined);
    try {
      const options = await requestJson<any>("/api/remote-access/pairing/options", {
        method: "POST",
        body: JSON.stringify({
          displayName: deviceName(),
          platform: platform(),
          ...(pairingInvitation ? { invitationToken: pairingInvitation } : {}),
        }),
      });
      const created = await navigator.credentials.create({
        publicKey: {
          ...options.pairing.publicKey,
          challenge: decode(options.pairing.publicKey.challenge),
          user: { ...options.pairing.publicKey.user, id: decode(options.pairing.publicKey.user.id) },
        },
      });
      if (!(created instanceof PublicKeyCredential) || !(created.response instanceof AuthenticatorAttestationResponse)) {
        throw new Error("Passkey 등록 응답이 올바르지 않습니다.");
      }
      const credentialId = encode(created.rawId);
      const complete = await requestJson<any>("/api/remote-access/pairing/complete", {
        method: "POST",
        body: JSON.stringify({
          challengeId: options.pairing.challengeId,
          pairingSecret: options.pairing.pairingSecret,
          credentialId,
          clientDataJson: encode(created.response.clientDataJSON),
          authenticatorData: encode(created.response.getAuthenticatorData()),
        }),
      });
      const reference: CredentialReference = {
        schemaVersion: 1,
        deviceId: complete.pairing.device.id,
        credentialId,
      };
      localStorage.setItem(CREDENTIAL_KEY, JSON.stringify(reference));
      setCredential(reference);
      setPairingInvitation(undefined);
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusy(undefined);
    }
  }

  async function authenticate() {
    if (!credential) return;
    setBusy("auth");
    setError(undefined);
    try {
      const options = await requestJson<any>("/api/remote/auth/options", {
        method: "POST",
        body: JSON.stringify({ deviceId: credential.deviceId }),
      });
      const assertion = await navigator.credentials.get({
        publicKey: {
          ...options.authentication.publicKey,
          challenge: decode(options.authentication.publicKey.challenge),
          allowCredentials: [{ type: "public-key", id: decode(credential.credentialId) }],
        },
      });
      if (!(assertion instanceof PublicKeyCredential) || !(assertion.response instanceof AuthenticatorAssertionResponse)) {
        throw new Error("Passkey 인증 응답이 올바르지 않습니다.");
      }
      await requestJson("/api/remote/auth/verify", {
        method: "POST",
        body: JSON.stringify({
          challengeId: options.authentication.challengeId,
          credentialId: encode(assertion.rawId),
          clientDataJson: encode(assertion.response.clientDataJSON),
          authenticatorData: encode(assertion.response.authenticatorData),
          signature: encode(assertion.response.signature),
        }),
      });
      await inspectSession();
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusy(undefined);
    }
  }

  async function answerQuestion() {
    if (!selected?.clarification || !answer.trim()) return;
    setBusy("answer");
    try {
      await remoteMutation(`/api/remote/runs/${selected.runId}/clarification`, {
        gateId: selected.clarification.gateId,
        requestHash: selected.clarification.requestHash,
        expectedVersion: selected.clarification.version,
        answer: answer.trim(),
        confirmation: "respond-to-work-clarification",
      });
      await loadInbox();
      await openRun(selected.runId);
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusy(undefined);
    }
  }

  async function approve(approved: boolean) {
    if (!selected) return;
    setBusy("approval");
    try {
      await remoteMutation(`/api/remote/runs/${selected.runId}/approval`, {
        approved,
        confirmation: "resolve-r1-work-plan",
      });
      setSelected(undefined);
      await loadInbox();
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusy(undefined);
    }
  }

  async function loadDiff(attemptId: string) {
    if (!selected) return;
    setBusy(`diff:${attemptId}`);
    try {
      const result = await requestJson<{ remoteDiff: RemoteDiff }>(
        `/api/remote/runs/${encodeURIComponent(selected.runId)}/diff?attemptId=${encodeURIComponent(attemptId)}`,
      );
      setDiffs((current) => ({ ...current, [attemptId]: result.remoteDiff }));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusy(undefined);
    }
  }

  if (!authenticated) {
    return (
      <main className={styles.authShell}>
        <section className={styles.authCard}>
          <span className={styles.mark}><Smartphone /></span>
          <p className={styles.eyebrow}>ARI REMOTE</p>
          <h1>내 Agent 업무를<br />안전하게 이어보세요</h1>
          <p className={styles.lead}>Passkey로 본인 장치를 확인한 뒤 질문, 실행 계획, 검증 결과만 최소 범위로 표시합니다.</p>
          {error && <div className={styles.error}><CircleAlert />{error}</div>}
          {credential ? (
            <button className={styles.primary} onClick={() => void authenticate()} disabled={Boolean(busy)}>
              {busy === "auth" ? <LoaderCircle className={styles.spin} /> : <Fingerprint />}
              Passkey로 로그인
            </button>
          ) : (
            <button className={styles.primary} onClick={() => void pair()} disabled={Boolean(busy)}>
              {busy === "pair" ? <LoaderCircle className={styles.spin} /> : <KeyRound />}
              이 장치 연결
            </button>
          )}
          <small><ShieldCheck /> {remoteBoundaryLabel(transport)}</small>
        </section>
      </main>
    );
  }

  if (selected) {
    return (
      <main className={styles.shell}>
        <header className={styles.header}>
          <button aria-label="Inbox로 돌아가기" onClick={() => setSelected(undefined)}><ArrowLeft /></button>
          <div><span>WORK DETAIL</span><strong>{selected.objective}</strong></div>
          <Connection connected={connected} />
        </header>
        <div className={styles.detail}>
          <section className={styles.summaryCard}>
            <span className={styles.status}>{statusLabel(selected.status)}</span>
            <h1>{selected.objective}</h1>
            {selected.planSummary && <p>{selected.planSummary}</p>}
          </section>
          {selected.clarification?.state === "open" && (
            <section className={styles.actionCard}>
              <span>답변 필요</span><h2>{selected.clarification.question}</h2>
              <textarea value={answer} onChange={(event) => setAnswer(event.target.value)} maxLength={4_000} rows={4} placeholder="업무 범위나 기준을 입력하세요" />
              <button className={styles.primary} onClick={() => void answerQuestion()} disabled={!answer.trim() || Boolean(busy)}>
                {busy === "answer" ? <LoaderCircle className={styles.spin} /> : <Check />}답변하고 계속
              </button>
            </section>
          )}
          {selected.approvalPending && (
            <section className={styles.actionCard}>
              <span>승인 필요</span><h2>이 계획으로 Agent 업무를 실행할까요?</h2>
              <div className={styles.actions}>
                <button onClick={() => void approve(false)} disabled={Boolean(busy)}>거절</button>
                <button className={styles.primary} onClick={() => void approve(true)} disabled={Boolean(busy)}>
                  {busy === "approval" ? <LoaderCircle className={styles.spin} /> : <Check />}승인하고 실행
                </button>
              </div>
            </section>
          )}
          {selected.tasks && selected.tasks.length > 0 && <section className={styles.listCard}><h2>Agent 작업</h2>{selected.tasks.map((task) => <div className={styles.task} key={task.taskId}><span className={styles.dot} data-status={task.status} /><div><strong>{task.title}</strong><small>{task.role} · {statusLabel(task.status)}</small></div></div>)}</section>}
          {artifacts.length > 0 && <section className={styles.listCard}><h2>검증된 산출물</h2>{artifacts.map((artifact, index) => {
            const firstAttemptArtifact = artifacts.findIndex((item) => item.attemptId === artifact.attemptId) === index;
            const diff = diffs[artifact.attemptId];
            return <div className={styles.artifact} key={artifact.artifactId}><div><strong>{artifact.relativePath}</strong><small>{formatBytes(artifact.byteCount)} · {artifact.contentSha256.slice(0, 12)}…</small>{firstAttemptArtifact && !diff && <button type="button" onClick={() => void loadDiff(artifact.attemptId)} disabled={Boolean(busy)}>{busy === `diff:${artifact.attemptId}` ? "확인 중…" : "변경 요약 보기"}</button>}{firstAttemptArtifact && diff && <div className={styles.diff}><b>+{diff.additions} −{diff.deletions} · {diff.fileCount} files</b>{diff.files.slice(0, 20).map((file) => <span key={file.relativePath}>{file.relativePath}<em>+{file.additions} −{file.deletions}</em></span>)}{diff.truncated && <small>표시 한도에 따라 일부만 보입니다.</small>}</div>}</div></div>;
          })}</section>}
        </div>
      </main>
    );
  }

  return (
    <main className={styles.shell}>
      <header className={styles.header}>
        <span className={styles.logo}>A</span>
        <div><span>ARI REMOTE</span><strong>Inbox</strong></div>
        <Connection connected={connected} />
      </header>
      <section className={styles.inboxHero}>
        <div><Inbox /><span>{runs.length}</span></div><h1>확인이 필요한 업무</h1><p>질문과 승인 요청을 안전한 최소 정보로 표시합니다.</p>
        <button aria-label="Inbox 새로고침" onClick={() => void loadInbox()}><RefreshCw /></button>
      </section>
      {error && <div className={styles.error}><CircleAlert />{error}</div>}
      <div className={styles.runList}>
        {runs.map((run) => <button key={run.runId} onClick={() => void openRun(run.runId)} disabled={busy === "detail"}><span className={styles.runKind}>{run.clarification ? "답변 필요" : "승인 필요"}</span><strong>{run.objective}</strong><small>{run.clarification?.question ?? run.planSummary ?? "실행 계획을 확인하세요"}</small><ChevronRight /></button>)}
        {runs.length === 0 && <div className={styles.empty}><Check /><strong>확인할 업무가 없습니다</strong><p>새 요청은 실시간으로 여기에 나타납니다.</p></div>}
      </div>
    </main>
  );
}

function Connection({ connected }: { connected: boolean }) {
  return <span className={`${styles.connection} ${connected ? styles.online : ""}`}>{connected ? <Wifi /> : <WifiOff />}{connected ? "실시간" : "재연결 중"}</span>;
}

function remoteBoundaryLabel(transport: "loopback" | "remote" | undefined) {
  if (transport === "loopback") return "원격 bind는 보안 canary 승인 전까지 비활성입니다.";
  if (transport === "remote") return "사설 TLS canary와 Passkey 경계로 보호됩니다.";
  return "Passkey와 최소 권한 원격 경계로 보호됩니다.";
}

async function requestJson<T = unknown>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, cache: "no-store", headers: { "content-type": "application/json", ...init?.headers } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : `HTTP ${response.status}`);
  return body as T;
}

function remoteMutation(url: string, body: unknown) {
  const csrf = document.cookie.split(";").map((item) => item.trim()).find((item) => item.startsWith("ari_remote_csrf="))?.split("=").slice(1).join("=");
  if (!csrf) throw new Error("Passkey 세션을 다시 확인해 주세요.");
  return requestJson(url, { method: "POST", headers: { "x-ari-csrf": decodeURIComponent(csrf) }, body: JSON.stringify(body) });
}

function decode(value: string) { const normalized = value.replace(/-/g, "+").replace(/_/g, "/"); const bytes = Uint8Array.from(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")), (char) => char.charCodeAt(0)); return bytes.buffer; }
function encode(value: ArrayBuffer) { const bytes = new Uint8Array(value); let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte); return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, ""); }
function deviceName() { return `${navigator.platform || "Browser"} · Ari Remote`; }
function platform(): "ios" | "android" | "desktop" | "unknown" { const value = navigator.userAgent.toLowerCase(); return value.includes("android") ? "android" : /iphone|ipad|ipod/u.test(value) ? "ios" : value ? "desktop" : "unknown"; }
function errorText(error: unknown) { return error instanceof Error ? error.message : "요청을 완료하지 못했습니다."; }
function statusLabel(status: string) { return ({ planning: "계획 중", awaiting_approval: "승인 대기", queued: "대기", running: "실행 중", verifying: "검증 중", synthesizing: "정리 중", completed: "완료", failed: "실패", cancelled: "취소", interrupted: "중단", pending: "대기" } as Record<string, string>)[status] ?? status; }
function formatBytes(value: number) { return value < 1024 ? `${value} B` : `${(value / 1024).toFixed(1)} KB`; }
