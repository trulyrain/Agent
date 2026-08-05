"use client";

import {
  Archive,
  ArrowLeft,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  Clock3,
  History,
  LoaderCircle,
  Pause,
  RotateCw,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import type {
  PublicAssistantSchedule,
  PublicAssistantScheduleHistoryEntry,
} from "@/server/assistant-schedules/public";
import {
  assistantScheduleHistoryLabel,
  assistantScheduleOutcomeLabel,
  assistantScheduleScopeStates,
  assistantScheduleStateLabel,
  assistantScheduleTriggerLabel,
  mergeAssistantSchedulePage,
  reconcileAssistantScheduleSelection,
  type AssistantScheduleScope,
} from "./assistant-schedule-state";

type ProjectOption = { id: string; name: string };
type ThreadOption = { id: string; title: string };
type DetailTab = "overview" | "history";

export function AssistantSchedulesPanel({
  projects,
  threads,
  activeProjectId,
  locale = "ko-KR",
  timeZone,
  onClose,
}: {
  projects: ProjectOption[];
  threads: ThreadOption[];
  activeProjectId?: string;
  locale?: string;
  timeZone?: string;
  onClose: () => void;
}) {
  const [projectFilter, setProjectFilter] = useState(
    activeProjectId ?? "all",
  );
  const [scope, setScope] = useState<AssistantScheduleScope>("current");
  const [schedules, setSchedules] = useState<PublicAssistantSchedule[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [selectedScheduleId, setSelectedScheduleId] = useState<string>();
  const [detail, setDetail] = useState<PublicAssistantSchedule>();
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const [historyEntries, setHistoryEntries] = useState<
    PublicAssistantScheduleHistoryEntry[]
  >([]);
  const [historyCursor, setHistoryCursor] = useState<string>();
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [listLoading, setListLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [listError, setListError] = useState<string>();
  const [detailError, setDetailError] = useState<string>();
  const [historyError, setHistoryError] = useState<string>();
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [compact, setCompact] = useState(false);
  const initialProjectFilter = useRef(projectFilter);
  const schedulesRef = useRef<PublicAssistantSchedule[]>([]);
  const selectedScheduleIdRef = useRef<string | undefined>(undefined);
  const mobileDetailOpenRef = useRef(false);
  const listGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const historyGeneration = useRef(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const overviewTabButton = useRef<HTMLButtonElement>(null);
  const historyTabButton = useRef<HTMLButtonElement>(null);
  const domId = useId().replaceAll(":", "");
  const overviewTabId = `${domId}-schedule-overview-tab`;
  const overviewPanelId = `${domId}-schedule-overview-panel`;
  const historyTabId = `${domId}-schedule-history-tab`;
  const historyPanelId = `${domId}-schedule-history-panel`;

  const beginDetailLoad = useCallback((
    scheduleId: string | undefined,
    openMobile: boolean,
  ) => {
    selectedScheduleIdRef.current = scheduleId;
    mobileDetailOpenRef.current = openMobile;
    setSelectedScheduleId(scheduleId);
    setMobileDetailOpen(openMobile);
    setDetail(undefined);
    setDetailError(undefined);
    setDetailTab("overview");
    setHistoryEntries([]);
    setHistoryCursor(undefined);
    setHistoryLoaded(false);
    setHistoryLoading(false);
    setHistoryError(undefined);
    historyGeneration.current += 1;

    const generation = ++detailGeneration.current;
    if (!scheduleId) {
      setDetailLoading(false);
      return;
    }

    setDetailLoading(true);
    void requestJson<{ schedule: PublicAssistantSchedule }>(
      `/api/assistant/schedules/${encodeURIComponent(scheduleId)}`,
    ).then((result) => {
      if (
        generation === detailGeneration.current &&
        scheduleId === selectedScheduleIdRef.current
      ) {
        setDetail(result.schedule);
      }
    }).catch((error) => {
      if (
        generation === detailGeneration.current &&
        scheduleId === selectedScheduleIdRef.current
      ) {
        setDetailError(messageFromError(error));
      }
    }).finally(() => {
      if (generation === detailGeneration.current) setDetailLoading(false);
    });
  }, []);

  const loadSchedules = useCallback((
    requestedProject: string,
    requestedScope: AssistantScheduleScope,
    append = false,
    cursor?: string,
  ) => {
    const generation = ++listGeneration.current;
    const params = new URLSearchParams({ limit: "25" });
    if (requestedProject !== "all") {
      params.set("projectId", requestedProject);
    }
    for (const state of assistantScheduleScopeStates[requestedScope]) {
      params.append("state", state);
    }
    if (cursor) params.set("cursor", cursor);
    void requestJson<{
        schedules: PublicAssistantSchedule[];
        nextCursor?: string;
      }>(`/api/assistant/schedules?${params.toString()}`).then((result) => {
      if (generation !== listGeneration.current) return;
      const nextSchedules = append
        ? mergeAssistantSchedulePage(schedulesRef.current, result.schedules)
        : result.schedules;
      schedulesRef.current = nextSchedules;
      setSchedules(nextSchedules);
      setNextCursor(result.nextCursor);
      if (!append) {
        const nextSelection = reconcileAssistantScheduleSelection(
          selectedScheduleIdRef.current,
          nextSchedules,
        );
        const preserveMobileDetail = Boolean(
          mobileDetailOpenRef.current &&
          nextSelection === selectedScheduleIdRef.current,
        );
        beginDetailLoad(nextSelection, preserveMobileDetail);
      }
    }).catch((error) => {
      if (generation !== listGeneration.current) return;
      setListError(messageFromError(error));
    }).finally(() => {
      if (generation === listGeneration.current) setListLoading(false);
    });
  }, [beginDetailLoad]);

  useEffect(() => {
    loadSchedules(initialProjectFilter.current, "current");
    return () => {
      listGeneration.current += 1;
      detailGeneration.current += 1;
      historyGeneration.current += 1;
    };
  }, [loadSchedules]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCompact(entry.contentRect.width <= 560);
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, []);

  const loadHistory = useCallback(async (
    append = false,
    cursor?: string,
  ) => {
    const scheduleId = selectedScheduleIdRef.current;
    if (!scheduleId) return;
    const generation = ++historyGeneration.current;
    setHistoryLoading(true);
    setHistoryError(undefined);
    try {
      const params = new URLSearchParams({ limit: "25" });
      if (cursor) params.set("cursor", cursor);
      const result = await requestJson<{
        entries: PublicAssistantScheduleHistoryEntry[];
        nextCursor?: string;
      }>(
        `/api/assistant/schedules/${encodeURIComponent(scheduleId)}/history?${params.toString()}`,
      );
      if (
        generation !== historyGeneration.current ||
        scheduleId !== selectedScheduleIdRef.current
      ) {
        return;
      }
      setHistoryEntries((current) =>
        append ? mergeHistory(current, result.entries) : result.entries
      );
      setHistoryCursor(result.nextCursor);
      setHistoryLoaded(true);
    } catch (error) {
      if (
        generation === historyGeneration.current &&
        scheduleId === selectedScheduleIdRef.current
      ) {
        setHistoryError(messageFromError(error));
      }
    } finally {
      if (generation === historyGeneration.current) setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (
      mobileDetailOpen &&
      compact
    ) {
      detailHeading.current?.focus();
    }
  }, [compact, mobileDetailOpen, selectedScheduleId]);

  function selectSchedule(scheduleId: string) {
    beginDetailLoad(scheduleId, true);
  }

  function returnToList() {
    mobileDetailOpenRef.current = false;
    setMobileDetailOpen(false);
    const scheduleId = selectedScheduleId;
    queueMicrotask(() => {
      if (!scheduleId) return;
      panelRef.current?.querySelector<HTMLElement>(
        `[data-schedule-id="${CSS.escape(scheduleId)}"]`,
      )?.focus();
    });
  }

  function replaceList(
    nextProject: string,
    nextScope: AssistantScheduleScope,
  ) {
    listGeneration.current += 1;
    schedulesRef.current = [];
    setSchedules([]);
    setNextCursor(undefined);
    setListError(undefined);
    setListLoading(true);
    beginDetailLoad(undefined, false);
    loadSchedules(nextProject, nextScope);
  }

  function refreshList() {
    setListError(undefined);
    setListLoading(true);
    loadSchedules(projectFilter, scope);
  }

  function showDetailTab(tab: DetailTab) {
    setDetailTab(tab);
    if (tab === "history" && !historyLoaded && !historyLoading) {
      void loadHistory();
    }
  }

  const selectedSummary = schedules.find(
    (schedule) => schedule.scheduleId === selectedScheduleId,
  );
  const displayedDetail = detail ?? selectedSummary;

  return (
    <div
      ref={panelRef}
      className={`schedule-panel ${mobileDetailOpen ? "show-detail" : ""}`}
      aria-busy={listLoading || detailLoading || historyLoading}
    >
      <div className="inspector-header schedule-header">
        <div>
          <CalendarClock size={17} />
          <span>
            <strong>Schedules</strong>
            <small>예약 업무 · 읽기 전용</small>
          </span>
        </div>
        <div>
          <button
            className="icon-button"
            type="button"
            onClick={refreshList}
            aria-label="예약 업무 새로고침"
          >
            <RotateCw size={15} />
          </button>
          <button
            className="icon-button"
            type="button"
            onClick={onClose}
            aria-label="Schedules 닫기"
          >
            <X size={17} />
          </button>
        </div>
      </div>

      <div className="schedule-readonly-note" role="note">
        <ShieldCheck size={14} />
        <span>
          Host에 이미 저장된 일정과 상태 이력만 표시합니다. 생성·수정·실행 제어는
          다음 단계에서 안전한 승인 경계와 함께 제공됩니다.
        </span>
      </div>

      <div className="schedule-toolbar" aria-label="예약 업무 필터">
        <label>
          <span>프로젝트</span>
          <select
            value={projectFilter}
            onChange={(event) => {
              const nextProject = event.target.value;
              setProjectFilter(nextProject);
              replaceList(nextProject, scope);
            }}
          >
            <option value="all">모든 프로젝트</option>
            {projects.map((project) => (
              <option value={project.id} key={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>상태</span>
          <select
            value={scope}
            onChange={(event) => {
              const nextScope = event.target.value as AssistantScheduleScope;
              setScope(nextScope);
              replaceList(projectFilter, nextScope);
            }}
          >
            <option value="current">현재 일정</option>
            <option value="archived">보관</option>
            <option value="all">전체</option>
          </select>
        </label>
      </div>

      <div className="schedule-layout">
        <section className="schedule-master" aria-label="예약 업무 목록">
          {listError && (
            <div className="schedule-error" role="alert">
              <XCircle size={17} />
              <span><strong>예약 업무를 불러오지 못했습니다</strong>{listError}</span>
              <button type="button" onClick={refreshList}>
                다시 시도
              </button>
            </div>
          )}
          {listLoading && schedules.length === 0 && (
            <div className="schedule-loading" role="status">
              <LoaderCircle className="spin" size={18} /> 예약 업무를 불러오는 중…
            </div>
          )}
          {!listLoading && !listError && schedules.length === 0 && (
            <div className="schedule-empty" role="status">
              <CalendarClock size={25} />
              <strong>표시할 예약 업무가 없습니다</strong>
              <p>현재 화면은 Host에 이미 존재하는 일정만 읽습니다.</p>
            </div>
          )}
          <ul className="schedule-list">
            {schedules.map((schedule) => (
              <li key={schedule.scheduleId}>
                <button
                  type="button"
                  data-schedule-id={schedule.scheduleId}
                  aria-current={
                    selectedScheduleId === schedule.scheduleId
                      ? "true"
                      : undefined
                  }
                  onClick={() => selectSchedule(schedule.scheduleId)}
                >
                  <span className={`schedule-state ${schedule.state}`}>
                    <ScheduleStateIcon state={schedule.state} />
                    {assistantScheduleStateLabel(schedule.state)}
                  </span>
                  <strong>{schedule.displayName}</strong>
                  <small>{assistantScheduleTriggerLabel(
                    schedule.trigger,
                    locale,
                    timeZone,
                  )}</small>
                  <span className="schedule-next">
                    <Clock3 size={11} />
                    {schedule.nextRunAt
                      ? `다음 ${formatDateTime(schedule.nextRunAt, locale, timeZone)}`
                      : "다음 실행 없음"}
                  </span>
                  <ChevronRight size={14} />
                </button>
              </li>
            ))}
          </ul>
          {nextCursor && (
            <button
              className="schedule-load-more"
              type="button"
              onClick={() => {
                setListError(undefined);
                setListLoading(true);
                loadSchedules(projectFilter, scope, true, nextCursor);
              }}
              disabled={listLoading}
            >
              {listLoading ? <LoaderCircle className="spin" size={13} /> : null}
              {listLoading ? "불러오는 중…" : "이전 일정 더 보기"}
            </button>
          )}
        </section>

        <section className="schedule-detail" aria-label="예약 업무 상세">
          {displayedDetail ? (
            <>
              <header className="schedule-detail-heading">
                <button
                  className="schedule-back"
                  type="button"
                  onClick={returnToList}
                >
                  <ArrowLeft size={14} /> 예약 업무로 돌아가기
                </button>
                <div>
                  <span className={`schedule-state ${displayedDetail.state}`}>
                    <ScheduleStateIcon state={displayedDetail.state} />
                    {assistantScheduleStateLabel(displayedDetail.state)}
                  </span>
                  <small>version {displayedDetail.version}</small>
                </div>
                <h2 ref={detailHeading} tabIndex={-1}>
                  {displayedDetail.displayName}
                </h2>
                <p>{assistantScheduleTriggerLabel(
                  displayedDetail.trigger,
                  locale,
                  timeZone,
                )}</p>
              </header>

              <div className="schedule-detail-tabs" role="tablist" aria-label="예약 업무 상세 보기">
                <button
                  ref={overviewTabButton}
                  id={overviewTabId}
                  type="button"
                  role="tab"
                  aria-selected={detailTab === "overview"}
                  aria-controls={overviewPanelId}
                  tabIndex={detailTab === "overview" ? 0 : -1}
                  onClick={() => showDetailTab("overview")}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowRight") {
                      event.preventDefault();
                      showDetailTab("history");
                      historyTabButton.current?.focus();
                    }
                  }}
                >
                  개요
                </button>
                <button
                  ref={historyTabButton}
                  id={historyTabId}
                  type="button"
                  role="tab"
                  aria-selected={detailTab === "history"}
                  aria-controls={historyPanelId}
                  tabIndex={detailTab === "history" ? 0 : -1}
                  onClick={() => showDetailTab("history")}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowLeft") {
                      event.preventDefault();
                      showDetailTab("overview");
                      overviewTabButton.current?.focus();
                    }
                  }}
                >
                  이력
                </button>
              </div>

              <div
                id={overviewPanelId}
                className="schedule-detail-scroll"
                role="tabpanel"
                aria-labelledby={overviewTabId}
                hidden={detailTab !== "overview"}
              >
                {detailLoading && (
                  <div className="schedule-loading" role="status">
                    <LoaderCircle className="spin" size={17} /> 최신 상태 확인 중…
                  </div>
                )}
                {detailError && (
                  <div className="schedule-error" role="alert">
                    <XCircle size={16} />
                    <span><strong>상세 상태를 확인하지 못했습니다</strong>{detailError}</span>
                  </div>
                )}
                <dl className="schedule-facts">
                  <Fact label="프로젝트" value={projectName(displayedDetail.projectId, projects)} />
                  <Fact
                    label="대화"
                    value={displayedDetail.threadId
                      ? threadName(displayedDetail.threadId, threads)
                      : "새 Work 대화로 실행"}
                  />
                  <Fact
                    label="다음 실행"
                    value={formatOptionalDateTime(
                      displayedDetail.nextRunAt,
                      locale,
                      timeZone,
                    )}
                  />
                  <Fact
                    label="최근 예정 시각"
                    value={formatOptionalDateTime(
                      displayedDetail.lastScheduledFor,
                      locale,
                      timeZone,
                    )}
                  />
                  <Fact
                    label="최근 전달 시각"
                    value={formatOptionalDateTime(
                      displayedDetail.lastDispatchedAt,
                      locale,
                      timeZone,
                    )}
                  />
                  <Fact
                    label="마지막 결과"
                    value={assistantScheduleOutcomeLabel(
                      displayedDetail.lastOutcome,
                    )}
                  />
                  <Fact
                    label="지연 정책"
                    value={displayedDetail.misfirePolicy === "run-once"
                      ? "복구 후 한 번 실행"
                      : "유예 시간 뒤 건너뜀"}
                  />
                  <Fact label="중복 정책" value="이전 실행 중이면 건너뜀" />
                  <Fact
                    label="실행 구성"
                    value={displayedDetail.compositionStatus === "captured"
                      ? "고정된 실행 구성 있음"
                      : "구성 누락 · 활성화 불가"}
                  />
                  <Fact
                    label="최근 변경"
                    value={formatDateTime(
                      displayedDetail.updatedAt,
                      locale,
                      timeZone,
                    )}
                  />
                </dl>
                <p className="schedule-run-note">
                  <ShieldCheck size={14} />
                  “실행 요청 전달”은 Work 완료를 뜻하지 않습니다. 실제 성공·실패와
                  산출물은 Inbox와 해당 Run에서 확인하세요.
                </p>
              </div>

              <div
                id={historyPanelId}
                className="schedule-detail-scroll"
                role="tabpanel"
                aria-labelledby={historyTabId}
                hidden={detailTab !== "history"}
              >
                {historyError && (
                  <div className="schedule-error" role="alert">
                    <XCircle size={16} />
                    <span><strong>상태 이력을 불러오지 못했습니다</strong>{historyError}</span>
                    <button type="button" onClick={() => void loadHistory()}>
                      다시 시도
                    </button>
                  </div>
                )}
                {historyLoading && historyEntries.length === 0 && (
                  <div className="schedule-loading" role="status">
                    <LoaderCircle className="spin" size={17} /> 상태 이력을 불러오는 중…
                  </div>
                )}
                {!historyLoading && historyLoaded && historyEntries.length === 0 && (
                  <div className="schedule-empty" role="status">
                    <History size={23} />
                    <strong>기록된 상태 이력이 없습니다</strong>
                  </div>
                )}
                <ol className="schedule-history-list">
                  {historyEntries.map((entry) => (
                    <li key={`${entry.scheduleVersion}:${entry.action}`}>
                      <span><History size={13} /></span>
                      <div>
                        <strong>{assistantScheduleHistoryLabel(entry.action)}</strong>
                        <small>
                          version {entry.scheduleVersion}
                          {entry.scheduledFor
                            ? ` · 예정 ${formatDateTime(entry.scheduledFor, locale, timeZone)}`
                            : ""}
                        </small>
                      </div>
                      <time dateTime={entry.occurredAt}>
                        {formatDateTime(entry.occurredAt, locale, timeZone)}
                      </time>
                    </li>
                  ))}
                </ol>
                {historyCursor && (
                  <button
                    className="schedule-load-more"
                    type="button"
                    onClick={() => void loadHistory(true, historyCursor)}
                    disabled={historyLoading}
                  >
                    {historyLoading
                      ? <LoaderCircle className="spin" size={13} />
                      : null}
                    {historyLoading ? "불러오는 중…" : "이전 이력 더 보기"}
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className="schedule-empty" role="status">
              <CalendarClock size={25} />
              <strong>일정을 선택하세요</strong>
              <p>목록에서 일정의 다음 실행과 상태 이력을 확인할 수 있습니다.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}

function ScheduleStateIcon({
  state,
}: {
  state: PublicAssistantSchedule["state"];
}) {
  if (state === "active") return <CheckCircle2 size={12} />;
  if (state === "paused") return <Pause size={12} />;
  if (state === "archived") return <Archive size={12} />;
  return <CalendarClock size={12} />;
}

function mergeHistory(
  current: PublicAssistantScheduleHistoryEntry[],
  incoming: PublicAssistantScheduleHistoryEntry[],
) {
  const versions = new Set(current.map((entry) => entry.scheduleVersion));
  return [
    ...current,
    ...incoming.filter((entry) => !versions.has(entry.scheduleVersion)),
  ];
}

function projectName(projectId: string, projects: ProjectOption[]) {
  return projects.find((project) => project.id === projectId)?.name ??
    "연결된 프로젝트를 찾을 수 없음";
}

function threadName(threadId: string, threads: ThreadOption[]) {
  return threads.find((thread) => thread.id === threadId)?.title ??
    "연결된 대화를 찾을 수 없음";
}

function formatOptionalDateTime(
  value: string | undefined,
  locale: string,
  timeZone?: string,
) {
  return value ? formatDateTime(value, locale, timeZone) : "기록 없음";
}

function formatDateTime(value: string, locale: string, timeZone?: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "시간 정보 없음";
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat("ko-KR", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  }
}

async function requestJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  const body = await response.json().catch(() => ({})) as {
    error?: unknown;
  } & Partial<T>;
  if (!response.ok) {
    throw new Error(
      typeof body.error === "string"
        ? body.error
        : "예약 업무 요청을 완료하지 못했습니다.",
    );
  }
  return body as T;
}

function messageFromError(error: unknown) {
  return error instanceof Error
    ? error.message
    : "예약 업무 요청을 완료하지 못했습니다.";
}
