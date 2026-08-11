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
  Pencil,
  Pause,
  Play,
  Plus,
  RotateCcw,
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
  PublicAssistantScheduleDetail,
  PublicAssistantScheduleHistoryEntry,
} from "@/server/assistant-schedules/public";
import { AssistantScheduleEditorDialog } from "./AssistantScheduleEditorDialog";
import type { AssistantScheduleEditorSubmission } from "./assistant-schedule-editor";
import {
  AssistantScheduleTransitionDialog,
  type AssistantScheduleTransitionKind,
} from "./AssistantScheduleTransitionDialog";
import {
  assistantScheduleHistoryPresentation,
  assistantScheduleOutcomeLabel,
  assistantScheduleScopeStates,
  assistantScheduleStateLabel,
  assistantScheduleTriggerLabel,
  mergeAssistantSchedulePage,
  reconcileAssistantScheduleSelection,
  type AssistantScheduleScope,
} from "./assistant-schedule-state";

type ProjectOption = {
  id: string;
  name: string;
  status: "active" | "archived";
  sensitivity?: "public" | "internal" | "confidential";
};
type ThreadOption = {
  id: string;
  projectId: string;
  title: string;
  mode: "chat" | "work";
  status: "active" | "archived";
};
type DetailTab = "overview" | "history";
type EditorState =
  | { mode: "create" }
  | { mode: "edit"; schedule: PublicAssistantScheduleDetail };
type TransitionState = {
  kind: AssistantScheduleTransitionKind;
  schedule: PublicAssistantScheduleDetail;
  operationId: string;
};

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
  const [detail, setDetail] = useState<PublicAssistantScheduleDetail>();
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
  const [editor, setEditor] = useState<EditorState>();
  const [transition, setTransition] = useState<TransitionState>();
  const [mutationBusy, setMutationBusy] = useState(false);
  const [mutationError, setMutationError] = useState<string>();
  const [mutationNotice, setMutationNotice] = useState<string>();
  const initialProjectFilter = useRef(projectFilter);
  const schedulesRef = useRef<PublicAssistantSchedule[]>([]);
  const selectedScheduleIdRef = useRef<string | undefined>(undefined);
  const mobileDetailOpenRef = useRef(false);
  const listGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const historyGeneration = useRef(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const newScheduleButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const deferredEditorFocus = useRef<
    { scheduleId?: string } | undefined
  >(undefined);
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
    void requestJson<{ schedule: PublicAssistantScheduleDetail }>(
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

  function scheduleMatchesCurrentList(schedule: PublicAssistantSchedule) {
    const projectMatches = projectFilter === "all" ||
      projectFilter === schedule.projectId;
    const stateMatches = (assistantScheduleScopeStates[scope] as readonly string[])
      .includes(schedule.state);
    return projectMatches && stateMatches;
  }

  function authoritativeScheduleList(schedule: PublicAssistantSchedule) {
    const withoutCurrent = schedulesRef.current.filter(
      (item) => item.scheduleId !== schedule.scheduleId,
    );
    return scheduleMatchesCurrentList(schedule)
      ? [schedule, ...withoutCurrent]
      : withoutCurrent;
  }

  function focusAfterScheduleRemoval(scheduleId?: string) {
    window.requestAnimationFrame(() => {
      if (backButton.current && backButton.current.offsetParent !== null) {
        backButton.current.focus();
        return;
      }
      if (scheduleId) {
        const listItem = panelRef.current?.querySelector<HTMLElement>(
          `[data-schedule-id="${CSS.escape(scheduleId)}"]`,
        );
        if (listItem && listItem.offsetParent !== null) {
          listItem.focus();
          return;
        }
      }
      if (
        newScheduleButton.current &&
        !newScheduleButton.current.disabled &&
        newScheduleButton.current.offsetParent !== null
      ) {
        newScheduleButton.current.focus();
        return;
      }
      closeButton.current?.focus();
    });
  }

  function acceptAuthoritativeSchedule(
    schedule: PublicAssistantSchedule,
    notice: string,
  ) {
    const nextSchedules = authoritativeScheduleList(schedule);
    schedulesRef.current = nextSchedules;
    setSchedules(nextSchedules);
    setMutationNotice(notice);
    setMutationError(undefined);
    setHistoryEntries([]);
    setHistoryCursor(undefined);
    setHistoryLoaded(false);
    historyGeneration.current += 1;

    if (scheduleMatchesCurrentList(schedule)) {
      beginDetailLoad(schedule.scheduleId, true);
      queueMicrotask(() => detailHeading.current?.focus());
      return;
    }

    const nextSelection = reconcileAssistantScheduleSelection(
      selectedScheduleIdRef.current,
      nextSchedules,
    );
    beginDetailLoad(nextSelection, compact && Boolean(nextSelection));
    focusAfterScheduleRemoval(nextSelection);
  }

  function acceptRestoreResponse(schedule: PublicAssistantSchedule) {
    const restoredWithoutRun =
      schedule.state === "paused" && !schedule.nextRunAt;
    const authoritativeScope: AssistantScheduleScope =
      schedule.state === "archived" ? "archived" : "current";
    setScope(authoritativeScope);
    schedulesRef.current = [schedule];
    setSchedules([schedule]);
    setNextCursor(undefined);
    setListError(undefined);
    setMutationNotice(restoredWithoutRun
      ? "예약 업무를 일시정지 상태로 복원했습니다. 자동 실행되지 않으며, 실행하려면 별도로 활성화하세요."
      : "복원은 처리됐지만 이후 상태가 변경되어 최신 상태를 표시합니다. 자동 실행 여부와 다음 실행 시각을 다시 확인하세요.");
    setMutationError(undefined);
    setHistoryEntries([]);
    setHistoryCursor(undefined);
    setHistoryLoaded(false);
    historyGeneration.current += 1;

    beginDetailLoad(schedule.scheduleId, true);
    setListLoading(true);
    loadSchedules(projectFilter, authoritativeScope);
    window.requestAnimationFrame(() => detailHeading.current?.focus());
  }

  async function refreshExactSchedule(
    scheduleId: string,
    options: { deferRemovalFocus?: boolean } = {},
  ) {
    try {
      const result = await requestJson<{ schedule: PublicAssistantScheduleDetail }>(
        `/api/assistant/schedules/${encodeURIComponent(scheduleId)}`,
      );
      const matchesCurrentList = scheduleMatchesCurrentList(result.schedule);
      const next = authoritativeScheduleList(result.schedule);
      schedulesRef.current = next;
      setSchedules(next);
      if (selectedScheduleIdRef.current === scheduleId) {
        if (matchesCurrentList) {
          setDetail(result.schedule);
          setDetailError(undefined);
          setHistoryEntries([]);
          setHistoryCursor(undefined);
          setHistoryLoaded(false);
          historyGeneration.current += 1;
        } else {
          const nextSelection = reconcileAssistantScheduleSelection(
            selectedScheduleIdRef.current,
            next,
          );
          beginDetailLoad(nextSelection, compact && Boolean(nextSelection));
          if (options.deferRemovalFocus) {
            deferredEditorFocus.current = { scheduleId: nextSelection };
          } else {
            focusAfterScheduleRemoval(nextSelection);
          }
        }
      }
    } catch (error) {
      setMutationError(
        `최신 예약 업무를 다시 불러오지 못했습니다. ${messageFromError(error)}`,
      );
    }
  }

  async function submitEditor(input: AssistantScheduleEditorSubmission) {
    const currentEditor = editor;
    if (!currentEditor) return;
    const editing = currentEditor.mode === "edit";
    const url = editing
      ? `/api/assistant/schedules/${encodeURIComponent(currentEditor.schedule.scheduleId)}`
      : "/api/assistant/schedules";
    const result = await requestJson<{ schedule: PublicAssistantSchedule }>(
      url,
      {
        method: editing ? "PATCH" : "POST",
        body: JSON.stringify(input),
      },
    );
    acceptAuthoritativeSchedule(
      result.schedule,
      editing
        ? input.bindingUpdate?.mode === "refresh"
          ? "예약 업무와 현재 Agent·모델 구성을 다시 고정했습니다. 기존 실행 이력은 유지됩니다."
          : "예약 업무 변경사항을 저장했습니다. 저장된 Agent·모델 구성과 일시정지 상태를 유지합니다."
        : "예약 업무를 일시정지 상태로 저장했습니다. 활성화 전까지 실행되지 않습니다.",
    );
    setEditor(undefined);
  }

  function openTransition(
    kind: AssistantScheduleTransitionKind,
    schedule: PublicAssistantScheduleDetail,
  ) {
    setMutationError(undefined);
    setTransition({ kind, schedule, operationId: crypto.randomUUID() });
  }

  async function confirmTransition() {
    const pending = transition;
    if (!pending || mutationBusy) return;
    setMutationBusy(true);
    setMutationError(undefined);
    try {
      const result = await requestJson<{ schedule: PublicAssistantSchedule }>(
        `/api/assistant/schedules/${encodeURIComponent(pending.schedule.scheduleId)}/${pending.kind}`,
        {
          method: "POST",
          body: JSON.stringify({
            operationId: pending.operationId,
            expectedVersion: pending.schedule.version,
          }),
        },
      );
      setTransition(undefined);
      if (pending.kind === "restore") {
        acceptRestoreResponse(result.schedule);
        return;
      }
      acceptAuthoritativeSchedule(
        result.schedule,
        pending.kind === "activate"
          ? "예약 업무를 활성화했습니다. 서버가 계산한 다음 실행 시각을 확인하세요."
          : pending.kind === "pause"
            ? "예약 업무를 일시정지했습니다. 이미 시작된 Work는 취소되지 않습니다."
            : pending.kind === "archive"
              ? "예약 업무를 보관했습니다. 이력은 유지됩니다."
              : "예약 업무 상태를 변경했습니다.",
      );
    } catch (error) {
      if (error instanceof ScheduleRequestError && error.status === 409) {
        setTransition(undefined);
        setMutationError(
          "예약 업무가 다른 실행에서 변경되어 요청을 적용하지 않았습니다. 최신 상태를 다시 불러왔습니다.",
        );
        await refreshExactSchedule(pending.schedule.scheduleId);
      } else {
        setMutationError(messageFromError(error));
      }
    } finally {
      setMutationBusy(false);
    }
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
  const creatableProjects = projects.filter((project) =>
    project.status === "active"
  );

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
            <small>예약 업무 · Host에서 실행</small>
          </span>
        </div>
        <div>
          <button
            ref={newScheduleButton}
            className="schedule-new-button"
            type="button"
            onClick={() => {
              deferredEditorFocus.current = undefined;
              setMutationNotice(undefined);
              setMutationError(undefined);
              setEditor({ mode: "create" });
            }}
            disabled={creatableProjects.length === 0}
            title={creatableProjects.length === 0
              ? "활성 internal 프로젝트가 필요합니다."
              : undefined}
          >
            <Plus size={15} /> 새 예약
          </button>
          <button
            ref={closeButton}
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
          새 예약은 항상 일시정지 상태로 저장됩니다. 실행 구성과 다음 시각을
          확인한 뒤 별도로 활성화하세요.
        </span>
      </div>

      {mutationNotice && (
        <div
          className="schedule-mutation-feedback success"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          <CheckCircle2 size={15} />
          <span>{mutationNotice}</span>
          <button type="button" onClick={() => setMutationNotice(undefined)} aria-label="예약 업무 알림 닫기"><X size={14} /></button>
        </div>
      )}
      {mutationError && !transition && (
        <div className="schedule-mutation-feedback error" role="alert">
          <XCircle size={15} />
          <span>{mutationError}</span>
          <button type="button" onClick={() => setMutationError(undefined)} aria-label="예약 업무 오류 닫기"><X size={14} /></button>
        </div>
      )}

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
              <p>새 예약을 만들면 일시정지 상태로 저장되어 검토 후 활성화할 수 있습니다.</p>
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
                  ref={backButton}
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

              <div className="schedule-action-bar" aria-label="예약 업무 작업">
                {detail?.state === "paused" && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        deferredEditorFocus.current = undefined;
                        setEditor({
                          mode: "edit",
                          schedule: detail,
                        });
                      }}
                    >
                      <Pencil size={14} /> 수정
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={detail.compositionStatus !== "captured"}
                      aria-describedby={detail.compositionStatus !== "captured"
                        ? `${domId}-schedule-activation-reason`
                        : undefined}
                      onClick={() => openTransition("activate", detail)}
                    >
                      <Play size={14} /> 활성화
                    </button>
                    <button
                      type="button"
                      className="schedule-archive-action"
                      onClick={() => openTransition("archive", detail)}
                    >
                      <Archive size={14} /> 보관
                    </button>
                    {detail.compositionStatus !== "captured" && (
                      <small id={`${domId}-schedule-activation-reason`}>
                        실행 구성이 없어 활성화할 수 없습니다. 수정에서 Agent 역할을
                        선택해도 기존 구성은 조용히 대체되지 않습니다.
                      </small>
                    )}
                  </>
                )}
                {detail?.state === "active" && (
                  <>
                    <button
                      type="button"
                      className="primary"
                      onClick={() => openTransition("pause", detail)}
                    >
                      <Pause size={14} /> 일시정지
                    </button>
                    <small>수정과 보관은 일시정지한 뒤 가능합니다.</small>
                  </>
                )}
                {detail?.state === "completed" && (
                  <button
                    type="button"
                    className="schedule-archive-action"
                    onClick={() => openTransition("archive", detail)}
                  >
                    <Archive size={14} /> 보관
                  </button>
                )}
                {detail?.state === "archived" && (
                  <>
                    <button
                      type="button"
                      className="primary"
                      onClick={() => openTransition("restore", detail)}
                    >
                      <RotateCcw size={14} /> 복원
                    </button>
                    <small>복원해도 자동 실행되지 않으며 일시정지 상태로 돌아갑니다.</small>
                  </>
                )}
                {!detail && detailLoading && (
                  <small role="status">최신 상세 상태를 확인한 뒤 작업할 수 있습니다.</small>
                )}
              </div>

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
                    if (event.key === "ArrowRight" || event.key === "End") {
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
                    if (event.key === "ArrowLeft" || event.key === "Home") {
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
                {detail && (
                  <ScheduleCompositionSummary
                    schedule={detail}
                    locale={locale}
                    timeZone={timeZone}
                  />
                )}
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
                <ol
                  className="schedule-history-list"
                  aria-label="예약 업무 상태 이력"
                >
                  {historyEntries.map((entry) => {
                    const presentation = assistantScheduleHistoryPresentation(
                      entry,
                      locale,
                      timeZone,
                    );
                    const occurredAtLabel = formatDateTime(
                      entry.occurredAt,
                      locale,
                      timeZone,
                    );
                    return (
                      <li key={`${entry.scheduleVersion}:${entry.action}`}>
                        <span
                          className={`schedule-history-event-icon ${presentation.icon}`}
                        >
                          <ScheduleHistoryEventIcon kind={presentation.icon} />
                        </span>
                        <div>
                          <strong>{presentation.label}</strong>
                          {presentation.details.map((detail, index) => (
                            <small key={`${index}:${detail}`}>{detail}</small>
                          ))}
                        </div>
                        <time
                          dateTime={entry.occurredAt}
                          aria-label={`${presentation.label} 시각 ${occurredAtLabel}`}
                        >
                          {occurredAtLabel}
                        </time>
                      </li>
                    );
                  })}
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

      {editor && (
        <AssistantScheduleEditorDialog
          mode={editor.mode}
          schedule={editor.mode === "edit" ? editor.schedule : undefined}
          projects={editor.mode === "create" ? creatableProjects : projects}
          threads={threads}
          activeProjectId={creatableProjects.some((project) =>
            project.id === activeProjectId
          ) ? activeProjectId : undefined}
          appTimeZone={timeZone}
          onSubmit={submitEditor}
          onConflict={async () => {
            if (editor.mode === "edit") {
              await refreshExactSchedule(editor.schedule.scheduleId, {
                deferRemovalFocus: true,
              });
            } else {
              refreshList();
            }
          }}
          onClose={() => {
            setEditor(undefined);
            const pendingFocus = deferredEditorFocus.current;
            deferredEditorFocus.current = undefined;
            if (pendingFocus) {
              focusAfterScheduleRemoval(pendingFocus.scheduleId);
            }
          }}
        />
      )}

      {transition && (
        <AssistantScheduleTransitionDialog
          kind={transition.kind}
          schedule={transition.schedule}
          locale={locale}
          timeZone={timeZone}
          busy={mutationBusy}
          error={mutationError}
          onConfirm={() => void confirmTransition()}
          onClose={() => {
            if (!mutationBusy) {
              setTransition(undefined);
              setMutationError(undefined);
            }
          }}
        />
      )}
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}

function ScheduleCompositionSummary({
  schedule,
  locale,
  timeZone,
}: {
  schedule: PublicAssistantScheduleDetail;
  locale?: string;
  timeZone?: string;
}) {
  const summary = schedule.compositionSummary;
  if (schedule.compositionSummaryStatus === "available" && summary) {
    return (
      <section className="schedule-composition" aria-label="고정된 Agent 구성">
        <header>
          <span>
            <strong>고정된 Agent 구성</strong>
            <small>저장 시점의 이름과 revision입니다.</small>
          </span>
          <span className="schedule-composition-status available">고정됨</span>
        </header>
        <div className="schedule-composition-meta">
          <span>고정 시각 {formatDateTime(summary.capturedAt, locale ?? "ko-KR", timeZone)}</span>
          <span>라우팅 {routingPolicyLabel(summary.routingPolicy)}</span>
          {summary.sensitivity && (
            <span>민감도 {sensitivityLabel(summary.sensitivity)}</span>
          )}
        </div>
        <ol className="schedule-composition-list">
          {[...summary.assignments]
            .sort((left, right) => roleOrder(left.role) - roleOrder(right.role))
            .map((assignment) => (
              <li key={assignment.role}>
                <strong>{agentRoleLabel(assignment.role)}</strong>
                <dl>
                  <div>
                    <dt>Agent</dt>
                    <dd>{assignment.agentDisplayName} <small>r{assignment.agentDefinitionRevision}</small></dd>
                  </div>
                  <div>
                    <dt>{assignment.ownerKind === "runtime" ? "Runtime" : "공급자"}</dt>
                    <dd>{assignment.ownerDisplayName} <small>r{assignment.ownerRevision}</small></dd>
                  </div>
                  <div>
                    <dt>모델</dt>
                    <dd>{assignment.modelDisplayName} <small>r{assignment.modelProfileRevision}</small></dd>
                  </div>
                  <div>
                    <dt>추론 강도</dt>
                    <dd>{reasoningEffortLabel(assignment.reasoningEffort)}</dd>
                  </div>
                </dl>
              </li>
            ))}
        </ol>
      </section>
    );
  }

  const legacy = schedule.compositionSummaryStatus === "legacy";
  return (
    <section className={`schedule-composition empty ${legacy ? "legacy" : "missing"}`} aria-label="고정된 Agent 구성">
      <header>
        <span>
          <strong>고정된 Agent 구성</strong>
          <small>{legacy
            ? "기존 예약은 실행 구성 이름을 저장하지 않았습니다."
            : "실행 구성이 없어 활성화할 수 없습니다."}</small>
        </span>
        <span className={`schedule-composition-status ${legacy ? "legacy" : "missing"}`}>
          {legacy ? "기존 예약 · 이름 요약 없음" : "구성 누락"}
        </span>
      </header>
    </section>
  );
}

const scheduleRoleOrder: Record<string, number> = {
  main: 0,
  planner: 10,
  researcher: 20,
  coder: 30,
  tester: 40,
  architect: 50,
  deployer: 60,
  "usage-monitor": 70,
  analyst: 80,
  synthesizer: 90,
  custom: 100,
  verifier: 110,
};

function roleOrder(role: string) {
  return scheduleRoleOrder[role] ?? 100;
}

const scheduleRoleLabels: Record<string, string> = {
  main: "Main",
  planner: "기획",
  researcher: "Research",
  coder: "Code",
  tester: "Test",
  architect: "Architecture",
  deployer: "Deployment",
  "usage-monitor": "Usage monitoring",
  analyst: "Analysis",
  verifier: "품질 점검",
  synthesizer: "Synthesis",
  custom: "Custom",
};

function agentRoleLabel(role: string) {
  return scheduleRoleLabels[role] ?? role;
}

const scheduleReasoningLabels: Record<string, string> = {
  auto: "자동",
  minimal: "최소",
  low: "낮음",
  medium: "보통",
  high: "높음",
  xhigh: "매우 높음",
  max: "최대",
  ultra: "울트라",
};

function reasoningEffortLabel(value: string) {
  return scheduleReasoningLabels[value] ?? value;
}

const scheduleRoutingPolicyLabels: Record<string, string> = {
  economy: "경제성 우선",
  balanced: "균형",
  quality: "품질 우선",
  fast: "속도 우선",
};

function routingPolicyLabel(value: string) {
  return scheduleRoutingPolicyLabels[value] ?? value;
}

function sensitivityLabel(value: "public" | "internal" | "confidential") {
  if (value === "public") return "공개";
  if (value === "confidential") return "기밀";
  return "내부";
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

function ScheduleHistoryEventIcon({
  kind,
}: {
  kind: ReturnType<typeof assistantScheduleHistoryPresentation>["icon"];
}) {
  if (kind === "initial") return <Play aria-hidden="true" size={13} />;
  if (kind === "resume") return <RotateCw aria-hidden="true" size={13} />;
  if (kind === "pause") return <Pause aria-hidden="true" size={13} />;
  if (kind === "archive") return <Archive aria-hidden="true" size={13} />;
  if (kind === "restore") return <RotateCcw aria-hidden="true" size={13} />;
  if (kind === "dispatch") return <ChevronRight aria-hidden="true" size={13} />;
  if (kind === "blocked") return <XCircle aria-hidden="true" size={13} />;
  return <History aria-hidden="true" size={13} />;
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

class ScheduleRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ScheduleRequestError";
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: {
      accept: "application/json",
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  const body = await response.json().catch(() => ({})) as {
    error?: unknown;
  } & Partial<T>;
  if (!response.ok) {
    throw new ScheduleRequestError(
      typeof body.error === "string"
        ? body.error
        : "예약 업무 요청을 완료하지 못했습니다.",
      response.status,
    );
  }
  return body as T;
}

function messageFromError(error: unknown) {
  return error instanceof Error
    ? error.message
    : "예약 업무 요청을 완료하지 못했습니다.";
}
