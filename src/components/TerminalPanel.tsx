"use client";

import {
  LoaderCircle,
  Plus,
  RotateCw,
  Square,
  Terminal as TerminalIcon,
  X,
  Zap,
} from "lucide-react";
import {
  FormEvent,
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  TerminalOutputCursor,
  TerminalOutputFrame,
  TerminalSessionRecord,
} from "@/agent-host/terminal/terminal-protocol";

import { TerminalViewport } from "./TerminalViewport";

export interface TerminalWorkspaceOption {
  id: string;
  revision: number;
  displayName: string;
  projectId: string;
  kind: "managed" | "linked-folder" | "git-worktree";
  access: "read" | "write";
  status: "unknown" | "ready" | "unavailable";
  enabled: boolean;
  managedBy?: string;
}

export interface TerminalCapability {
  protocolVersion: 1;
  status: "ready" | "disabled";
  reasonCode?:
    | "agent_host_not_configured"
    | "agent_host_unavailable"
    | "runtime_not_activated"
    | "process_supervisor_unavailable";
}

interface TerminalPanelProps {
  projectId?: string;
  capability?: TerminalCapability;
  workspaces: TerminalWorkspaceOption[];
  onClose: () => void;
}

interface AttachDelta {
  protocolVersion: 1;
  mode: "delta";
  session: TerminalSessionRecord;
  frames: TerminalOutputFrame[];
  nextCursor: TerminalOutputCursor;
}

interface AttachSnapshotRequired {
  protocolVersion: 1;
  mode: "snapshot-required";
  session: TerminalSessionRecord;
  reason: "stale-cursor" | "generation-changed" | "log-replaced";
  earliestAvailableCursor: TerminalOutputCursor;
  currentCursor: TerminalOutputCursor;
}

type AttachResult = AttachDelta | AttachSnapshotRequired;

const terminalReasonLabels: Record<
  NonNullable<TerminalCapability["reasonCode"]>,
  string
> = {
  agent_host_not_configured:
    "Agent Host가 설정되지 않아 터미널을 사용할 수 없습니다.",
  agent_host_unavailable:
    "Agent Host에 연결할 수 없어 터미널을 사용할 수 없습니다.",
  runtime_not_activated:
    "AC-03B schema v6 터미널 runtime이 아직 활성화되지 않았습니다.",
  process_supervisor_unavailable:
    "승인된 ConPTY process supervisor가 아직 준비되지 않았습니다.",
};

export function TerminalPanel({
  projectId,
  capability,
  workspaces,
  onClose,
}: TerminalPanelProps) {
  const [sessions, setSessions] = useState<TerminalSessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>();
  const [transcripts, setTranscripts] = useState<Record<string, string>>({});
  const cursorsRef = useRef<
    Record<string, TerminalOutputCursor | undefined>
  >({});
  const [command, setCommand] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const inputSequencesRef = useRef<Record<string, number>>({});

  const ready =
    capability?.status === "ready" && Boolean(projectId);
  const projectWorkspaces = useMemo(
    () =>
      workspaces.filter(
        (workspace) =>
          workspace.projectId === projectId &&
          workspace.enabled &&
          workspace.status === "ready" &&
          workspace.kind === "managed" &&
          workspace.access === "write",
      ),
    [projectId, workspaces],
  );
  const activeSession = sessions.find(
    (session) => session.terminalSessionId === activeSessionId,
  );
  const selectedWorkspaceId = projectWorkspaces.some(
    (workspace) => workspace.id === workspaceId,
  )
    ? workspaceId
    : (projectWorkspaces[0]?.id ?? "");

  const loadSessions = useCallback(async () => {
    if (!ready || !projectId) {
      setSessions([]);
      setActiveSessionId(undefined);
      return;
    }
    setLoading(true);
    setError(undefined);
    try {
      const result = await requestJson<{ sessions: TerminalSessionRecord[] }>(
        `/api/projects/${encodeURIComponent(projectId)}/terminal-sessions`,
      );
      setSessions(result.sessions);
      setActiveSessionId((current) =>
        current &&
        result.sessions.some(
          (session) => session.terminalSessionId === current,
        )
          ? current
          : result.sessions[0]?.terminalSessionId,
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, [projectId, ready]);

  useEffect(() => {
    const timer = setTimeout(() => void loadSessions(), 0);
    return () => clearTimeout(timer);
  }, [loadSessions]);

  useEffect(() => {
    if (!ready || !projectId || !activeSessionId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      try {
        const cursor = cursorsRef.current[activeSessionId];
        const query = new URLSearchParams({
          maxFrames: "100",
          maxBytes: String(256 * 1024),
        });
        if (cursor) {
          query.set("generation", String(cursor.generation));
          query.set("afterSequence", String(cursor.sequence));
        }
        const result = await requestJson<AttachResult>(
          `/api/projects/${encodeURIComponent(projectId)}/terminal-sessions/${encodeURIComponent(activeSessionId)}/attach?${query}`,
        );
        if (disposed) return;
        upsertSession(setSessions, result.session);
        if (result.mode === "snapshot-required") {
          setTranscripts((current) => ({
            ...current,
            [activeSessionId]:
              "[Ari] 출력 기록을 무결성 검증 후 다시 동기화합니다.\n",
          }));
          cursorsRef.current[activeSessionId] = undefined;
        } else {
          const text = decodeFrames(result.frames);
          if (text) {
            setTranscripts((current) => ({
              ...current,
              [activeSessionId]: `${current[activeSessionId] ?? ""}${text}`,
            }));
          }
          cursorsRef.current[activeSessionId] = result.nextCursor;
        }
        setError(undefined);
      } catch (cause) {
        if (!disposed) setError(errorMessage(cause));
      } finally {
        if (!disposed) timer = setTimeout(poll, 1_000);
      }
    };
    void poll();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeSessionId, projectId, ready]);

  const createSession = useCallback(async () => {
    if (!projectId || !selectedWorkspaceId || !ready) return;
    setCreating(true);
    setError(undefined);
    try {
      const terminalSessionId = `terminal:${crypto.randomUUID()}`;
      const result = await requestJson<{
        created: boolean;
        session: TerminalSessionRecord;
      }>(
        `/api/projects/${encodeURIComponent(projectId)}/terminal-sessions`,
        {
          method: "POST",
          body: JSON.stringify({
            terminalSessionId,
            workspaceBindingId: selectedWorkspaceId,
            shellProfileId: "powershell-default",
            relativeCwd: ".",
            dimensions: { columns: 120, rows: 36 },
            idempotencyKey: `terminal-create:${crypto.randomUUID()}`,
          }),
        },
      );
      upsertSession(setSessions, result.session);
      setActiveSessionId(result.session.terminalSessionId);
      setTranscripts((current) => ({
        ...current,
        [result.session.terminalSessionId]: "",
      }));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setCreating(false);
    }
  }, [projectId, ready, selectedWorkspaceId]);

  const submitCommand = async (event: FormEvent) => {
    event.preventDefault();
    const value = command;
    if (
      !projectId ||
      !activeSession ||
      !activeSession.capabilities.canInput ||
      !value
    ) {
      return;
    }
    setSending(true);
    setError(undefined);
    const sequence =
      (inputSequencesRef.current[activeSession.terminalSessionId] ?? 0) + 1;
    inputSequencesRef.current[activeSession.terminalSessionId] = sequence;
    try {
      await requestJson(
        controlUrl(projectId, activeSession.terminalSessionId, "input"),
        {
          method: "POST",
          body: JSON.stringify({
            generation: activeSession.generation,
            inputSequence: sequence,
            idempotencyKey: `terminal-input:${crypto.randomUUID()}`,
            data: `${value}\r\n`,
          }),
        },
      );
      setCommand("");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSending(false);
    }
  };

  const signalInterrupt = async () => {
    if (!projectId || !activeSession?.capabilities.canSignal) return;
    setSending(true);
    try {
      await requestJson(
        controlUrl(projectId, activeSession.terminalSessionId, "signal"),
        {
          method: "POST",
          body: JSON.stringify({
            generation: activeSession.generation,
            signal: "interrupt",
            idempotencyKey: `terminal-signal:${crypto.randomUUID()}`,
          }),
        },
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSending(false);
    }
  };

  const terminate = async () => {
    if (!projectId || !activeSession?.capabilities.canTerminate) return;
    setSending(true);
    try {
      const result = await requestJson<{
        accepted: boolean;
        session: TerminalSessionRecord;
      }>(
        controlUrl(
          projectId,
          activeSession.terminalSessionId,
          "terminate",
        ),
        {
          method: "POST",
          body: JSON.stringify({
            generation: activeSession.generation,
            reason: "user-request",
            idempotencyKey: `terminal-terminate:${crypto.randomUUID()}`,
          }),
        },
      );
      upsertSession(setSessions, result.session);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSending(false);
    }
  };

  const closeTab = (session: TerminalSessionRecord) => {
    if (projectId) {
      void requestJson(
        controlUrl(projectId, session.terminalSessionId, "detach"),
        {
          method: "POST",
          body: JSON.stringify({ generation: session.generation }),
        },
      ).catch(() => undefined);
    }
    setSessions((current) =>
      current.filter(
        (item) => item.terminalSessionId !== session.terminalSessionId,
      ),
    );
    setActiveSessionId((current) =>
      current === session.terminalSessionId
        ? sessions.find(
            (item) => item.terminalSessionId !== session.terminalSessionId,
          )?.terminalSessionId
        : current,
    );
  };

  const disabledReason =
    capability?.status === "disabled" && capability.reasonCode
      ? terminalReasonLabels[capability.reasonCode]
      : "터미널 상태를 확인하고 있습니다.";

  return (
    <div className="terminal-panel">
      <div className="inspector-header terminal-panel-header">
        <div>
          <TerminalIcon size={17} />
          <strong>터미널</strong>
          {capability && (
            <span
              className={`terminal-status ${capability.status}`}
              aria-label={
                capability.status === "ready"
                  ? "터미널 준비됨"
                  : "터미널 비활성"
              }
            />
          )}
        </div>
        <div className="terminal-header-actions">
          <button
            className="icon-button"
            type="button"
            onClick={() => void loadSessions()}
            disabled={!ready || loading}
            aria-label="터미널 목록 새로고침"
          >
            <RotateCw className={loading ? "spin" : ""} size={16} />
          </button>
          <button
            className="icon-button"
            type="button"
            onClick={onClose}
            aria-label="터미널 패널 닫기"
          >
            <X size={17} />
          </button>
        </div>
      </div>

      {!ready ? (
        <div className="terminal-disabled" role="status">
          <div><TerminalIcon size={24} /></div>
          <strong>Host-owned 터미널이 비활성 상태입니다</strong>
          <p>{disabledReason}</p>
          <small>
            Chat과 Work는 계속 사용할 수 있습니다. 승인된 runtime이 준비되기
            전에는 터미널 생성 요청을 보내지 않습니다.
          </small>
        </div>
      ) : (
        <>
          <div className="terminal-create-row">
            <label>
              <span className="sr-only">터미널 workspace</span>
              <select
                value={selectedWorkspaceId}
                onChange={(event) => setWorkspaceId(event.target.value)}
                disabled={creating || projectWorkspaces.length === 0}
              >
                {projectWorkspaces.map((workspace) => (
                  <option value={workspace.id} key={workspace.id}>
                    {workspace.displayName} · {workspace.access === "write" ? "쓰기" : "읽기"}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={() => void createSession()}
              disabled={creating || !selectedWorkspaceId}
              title={
                selectedWorkspaceId
                  ? "새 PowerShell 터미널"
                  : "준비된 프로젝트 workspace가 없습니다"
              }
            >
              {creating ? (
                <LoaderCircle className="spin" size={15} />
              ) : (
                <Plus size={15} />
              )}
              새 터미널
            </button>
          </div>

          <div
            className="terminal-tabs"
            role="tablist"
            aria-label="프로젝트 터미널"
          >
            {sessions.map((session) => (
              <button
                type="button"
                role="tab"
                className={`terminal-tab ${session.terminalSessionId === activeSessionId ? "active" : ""}`}
                key={session.terminalSessionId}
                aria-selected={
                  session.terminalSessionId === activeSessionId
                }
                onClick={() =>
                  setActiveSessionId(session.terminalSessionId)
                }
              >
                <span className={`terminal-tab-state ${session.state}`} />
                <span>
                  {shortTerminalName(session.terminalSessionId)}
                </span>
              </button>
            ))}
          </div>

          {activeSession ? (
            <div className="terminal-console">
              <div className="terminal-console-toolbar">
                <span>
                  {activeSession.shellProfileId} · {activeSession.state}
                </span>
                <div>
                  <button
                    type="button"
                    onClick={() => closeTab(activeSession)}
                    title="활성 터미널 탭 닫기"
                  >
                    <X size={13} /> 탭 닫기
                  </button>
                  <button
                    type="button"
                    onClick={() => void signalInterrupt()}
                    disabled={
                      sending || !activeSession.capabilities.canSignal
                    }
                    title="Interrupt 보내기"
                  >
                    <Zap size={13} /> Ctrl+C
                  </button>
                  <button
                    type="button"
                    onClick={() => void terminate()}
                    disabled={
                      sending || !activeSession.capabilities.canTerminate
                    }
                    title="프로세스 트리 종료"
                  >
                    <Square size={11} fill="currentColor" /> 종료
                  </button>
                </div>
              </div>
              <TerminalViewport
                ariaLabel="터미널 출력"
                text={
                  transcripts[activeSession.terminalSessionId] ||
                  "출력을 기다리고 있습니다…"
                }
              />
              <form className="terminal-input-row" onSubmit={submitCommand}>
                <span aria-hidden="true">&gt;</span>
                <input
                  value={command}
                  onChange={(event) => setCommand(event.target.value)}
                  disabled={
                    sending || !activeSession.capabilities.canInput
                  }
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="터미널 입력"
                  placeholder={
                    activeSession.capabilities.canInput
                      ? "명령 입력"
                      : "종료된 터미널은 입력할 수 없습니다"
                  }
                />
                <button
                  type="submit"
                  disabled={
                    sending ||
                    !command ||
                    !activeSession.capabilities.canInput
                  }
                >
                  {sending ? (
                    <LoaderCircle className="spin" size={14} />
                  ) : (
                    "실행"
                  )}
                </button>
              </form>
            </div>
          ) : (
            <div className="terminal-empty">
              <TerminalIcon size={22} />
              <strong>열린 터미널이 없습니다</strong>
              <p>준비된 workspace를 선택하고 새 터미널을 만드세요.</p>
            </div>
          )}
        </>
      )}
      {error && (
        <div className="terminal-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

function controlUrl(
  projectId: string,
  terminalSessionId: string,
  action: "input" | "signal" | "terminate" | "detach",
) {
  return `/api/projects/${encodeURIComponent(projectId)}/terminal-sessions/${encodeURIComponent(terminalSessionId)}/${action}`;
}

function shortTerminalName(terminalSessionId: string) {
  const suffix = terminalSessionId.split(":").at(-1) ?? terminalSessionId;
  return `터미널 ${suffix.slice(0, 6)}`;
}

function decodeFrames(frames: readonly TerminalOutputFrame[]) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return frames
    .map((frame) => {
      const binary = atob(frame.dataBase64);
      const bytes = Uint8Array.from(binary, (character) =>
        character.charCodeAt(0),
      );
      return decoder.decode(bytes);
    })
    .join("");
}

function upsertSession(
  update: Dispatch<SetStateAction<TerminalSessionRecord[]>>,
  session: TerminalSessionRecord,
) {
  update((current) => {
    const index = current.findIndex(
      (item) => item.terminalSessionId === session.terminalSessionId,
    );
    if (index < 0) return [session, ...current];
    const next = [...current];
    next[index] = session;
    return next;
  });
}

async function requestJson<T = unknown>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
    cache: "no-store",
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      typeof payload.error === "string"
        ? payload.error
        : `HTTP ${response.status}`,
    );
  }
  return payload as T;
}

function errorMessage(cause: unknown) {
  return cause instanceof Error
    ? cause.message
    : "터미널 요청을 완료하지 못했습니다.";
}
