"use client";

import {
  AlertTriangle,
  CalendarClock,
  LoaderCircle,
  LockKeyhole,
  X,
} from "lucide-react";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import type { PublicAssistantScheduleDetail } from "@/server/assistant-schedules/public";
import { AccessibleDialog } from "./AccessibleDialog";
import {
  assistantScheduleDraftFingerprint,
  assistantScheduleInstructionBytes,
  assistantSchedulePreviewFields,
  assistantScheduleSubmissionFields,
  assistantScheduleTriggerFingerprint,
  createAssistantScheduleDraft,
  isAssistantSchedulePreviewCurrent,
  parseAssistantSchedulePreviewResponse,
  validateAssistantScheduleDraft,
  validateAssistantScheduleTriggerDraft,
  type AssistantScheduleDraft,
  type AssistantScheduleDraftErrors,
  type AssistantScheduleEditorMode,
  type AssistantScheduleEditorSubmission,
  type AssistantSchedulePreviewRequestIdentity,
  type AssistantScheduleSpecialistRole,
  type AssistantScheduleTriggerPreview,
} from "./assistant-schedule-editor";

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
const weekdays = [
  [1, "월"], [2, "화"], [3, "수"], [4, "목"],
  [5, "금"], [6, "토"], [7, "일"],
] as const;
const specialistRoles: Array<{
  id: AssistantScheduleSpecialistRole;
  label: string;
  description: string;
}> = [
  { id: "researcher", label: "Research", description: "공식 출처 조사와 근거 정리" },
  { id: "coder", label: "Coder", description: "승인된 workspace의 구현 작업" },
  { id: "tester", label: "Test", description: "테스트 계획과 제공된 실행 증거 검증" },
  { id: "architect", label: "Architecture", description: "구조·경계·확장성과 운영 위험 검토" },
  { id: "usage-monitor", label: "Usage", description: "프로젝트 모델 사용량과 측정 불가 항목 분석" },
  { id: "deployer", label: "Deployment readiness", description: "배포 조건·health check·rollback 증거 검토" },
  { id: "analyst", label: "Analyst", description: "자료 분석과 결과 구조화" },
];
const SCHEDULE_PREVIEW_TIMEOUT_MS = 15_000;

export function AssistantScheduleEditorDialog({
  mode,
  schedule,
  projects,
  threads,
  activeProjectId,
  appTimeZone,
  onSubmit,
  onConflict,
  onClose,
}: {
  mode: AssistantScheduleEditorMode;
  schedule?: PublicAssistantScheduleDetail;
  projects: ProjectOption[];
  threads: ThreadOption[];
  activeProjectId?: string;
  appTimeZone?: string;
  onSubmit: (input: AssistantScheduleEditorSubmission) => Promise<void>;
  onConflict: () => Promise<void>;
  onClose: () => void;
}) {
  const creatableProjects = projects.filter((project) =>
    project.status === "active"
  );
  const [initialDraft] = useState<AssistantScheduleDraft>(() =>
    createAssistantScheduleDraft({
      mode,
      schedule,
      activeProjectId,
      firstProjectId: creatableProjects[0]?.id,
      appTimeZone,
    })
  );
  const [draft, setDraft] = useState<AssistantScheduleDraft>(initialDraft);
  const [baseline] = useState(() =>
    assistantScheduleDraftFingerprint(initialDraft)
  );
  const [errors, setErrors] = useState(
    {} as ReturnType<typeof validateAssistantScheduleDraft>,
  );
  const [serverError, setServerError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<AssistantScheduleTriggerPreview>();
  const [previewError, setPreviewError] = useState<string>();
  const [conflicted, setConflicted] = useState(false);
  const [discardConfirm, setDiscardConfirm] = useState(false);
  const pendingOperation = useRef<{
    fingerprint: string;
    operationId: string;
  } | undefined>(undefined);
  const previewGeneration = useRef(0);
  const previewAbort = useRef<AbortController | undefined>(undefined);
  const latestTriggerFingerprint = useRef(
    assistantScheduleTriggerFingerprint(initialDraft),
  );
  const domId = useId().replaceAll(":", "");
  const dirty = assistantScheduleDraftFingerprint(draft) !== baseline;
  const instructionBytes = assistantScheduleInstructionBytes(draft.instruction);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  useEffect(() => () => {
    previewGeneration.current += 1;
    previewAbort.current?.abort();
  }, []);

  const availableThreads = useMemo(() => threads.filter((thread) =>
    mode === "edit"
      ? thread.id === draft.threadId
      : thread.projectId === draft.projectId &&
        thread.mode === "work" &&
        thread.status === "active"
  ), [draft.projectId, draft.threadId, mode, threads]);

  function invalidatePreview(triggerFingerprint: string) {
    previewGeneration.current += 1;
    latestTriggerFingerprint.current = triggerFingerprint;
    previewAbort.current?.abort();
    previewAbort.current = undefined;
    setPreviewing(false);
    setPreview(undefined);
    setPreviewError(undefined);
  }

  function requestClose() {
    if (saving) return;
    invalidatePreview(assistantScheduleTriggerFingerprint(draft));
    if (dirty) {
      setDiscardConfirm(true);
      return;
    }
    onClose();
  }

  function update(next: Partial<AssistantScheduleDraft>) {
    const nextDraft = { ...draft, ...next };
    invalidatePreview(assistantScheduleTriggerFingerprint(nextDraft));
    setServerError(undefined);
    setErrors({});
    setDraft(nextDraft);
  }

  function toggleDay(day: number) {
    update({
      daysOfWeek: draft.daysOfWeek.includes(day)
        ? draft.daysOfWeek.filter((value) => value !== day)
        : [...draft.daysOfWeek, day].sort((left, right) => left - right),
    });
  }

  function toggleRole(role: AssistantScheduleSpecialistRole) {
    update({
      specialistRoles: draft.specialistRoles.includes(role)
        ? draft.specialistRoles.filter((value) => value !== role)
        : [...draft.specialistRoles, role],
    });
  }

  function toggleCompositionRebind() {
    update(draft.rebindComposition
      ? {
          rebindComposition: false,
          specialistRoles: initialDraft.specialistRoles,
        }
      : { rebindComposition: true });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving || conflicted) return;
    const nextErrors = validateAssistantScheduleDraft(draft, mode);
    setErrors(nextErrors);
    const firstError = Object.keys(nextErrors)[0];
    if (firstError) {
      queueMicrotask(() => document.getElementById(
        `${domId}-schedule-${firstError}`,
      )?.focus());
      return;
    }

    invalidatePreview(assistantScheduleTriggerFingerprint(draft));

    const fingerprint = assistantScheduleDraftFingerprint(draft);
    if (pendingOperation.current?.fingerprint !== fingerprint) {
      pendingOperation.current = {
        fingerprint,
        operationId: crypto.randomUUID(),
      };
    }
    setSaving(true);
    setServerError(undefined);
    try {
      await onSubmit(assistantScheduleSubmissionFields(
        draft,
        mode,
        pendingOperation.current,
        schedule?.version,
      ));
    } catch (error) {
      const status = error && typeof error === "object" && "status" in error
        ? Number(error.status)
        : undefined;
      if (status === 409) {
        setConflicted(true);
        await onConflict();
        setServerError(
          "서버에서 이 예약 업무가 변경되었습니다. 초안은 유지했지만 자동으로 덮어쓰지 않았습니다. 최신 상태를 확인한 뒤 편집기를 다시 열어 주세요.",
        );
      } else {
        setServerError(messageFromError(error));
      }
    } finally {
      setSaving(false);
    }
  }

  async function previewTrigger() {
    if (saving || previewing) return;
    const triggerErrors = validateAssistantScheduleTriggerDraft(draft);
    setErrors((current) => mergeTriggerErrors(current, triggerErrors));
    const firstError = triggerErrorField(triggerErrors);
    if (firstError) {
      setPreview(undefined);
      setPreviewError("일정 입력을 확인한 뒤 다시 요청하세요.");
      queueMicrotask(() => document.getElementById(
        `${domId}-schedule-${firstError}`,
      )?.focus());
      return;
    }

    const identity: AssistantSchedulePreviewRequestIdentity = {
      generation: previewGeneration.current + 1,
      triggerFingerprint: assistantScheduleTriggerFingerprint(draft),
    };
    previewGeneration.current = identity.generation;
    latestTriggerFingerprint.current = identity.triggerFingerprint;
    const controller = new AbortController();
    previewAbort.current = controller;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, SCHEDULE_PREVIEW_TIMEOUT_MS);
    setPreviewing(true);
    setPreview(undefined);
    setPreviewError(undefined);
    try {
      const response = await fetch("/api/assistant/schedules/preview", {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(assistantSchedulePreviewFields(draft)),
        signal: controller.signal,
      });
      const body = await readJson(response);
      if (!isCurrentPreview(
        identity,
        previewGeneration.current,
        latestTriggerFingerprint.current,
      )) return;
      if (!response.ok) {
        throw new Error(apiErrorMessage(body));
      }
      const result = parseAssistantSchedulePreviewResponse(body);
      setPreview(result);
      if (draft.triggerKind === "once" && !result.nextRunAt) {
        setErrors((current) => ({
          ...current,
          onceAt: "Host 기준으로 이미 지난 한 번 실행 일정입니다. 미래 시각을 입력하세요.",
        }));
      }
    } catch (error) {
      if (!isCurrentPreview(
        identity,
        previewGeneration.current,
        latestTriggerFingerprint.current,
      )) return;
      setPreview(undefined);
      setPreviewError(
        timedOut
          ? "서버 응답 시간이 초과되었습니다. 잠시 후 다시 시도하세요."
          : error instanceof Error
          ? error.message
          : "서버에서 다음 실행 시각을 확인하지 못했습니다.",
      );
    } finally {
      clearTimeout(timeout);
      if (previewAbort.current === controller) {
        previewAbort.current = undefined;
      }
      if (isCurrentPreview(
        identity,
        previewGeneration.current,
        latestTriggerFingerprint.current,
      )) setPreviewing(false);
    }
  }

  if (discardConfirm) {
    return (
      <AccessibleDialog
        title="예약 업무 변경 취소"
        onClose={() => setDiscardConfirm(false)}
        className="schedule-discard-dialog"
      >
        <div className="schedule-transition-icon pause">
          <AlertTriangle aria-hidden="true" size={22} />
        </div>
        <h2>저장하지 않은 변경을 버릴까요?</h2>
        <p>입력한 예약 업무 내용은 복구할 수 없습니다.</p>
        <div className="modal-actions">
          <button type="button" autoFocus onClick={() => setDiscardConfirm(false)}>
            계속 편집
          </button>
          <button type="button" className="danger-button" onClick={onClose}>
            변경 버리기
          </button>
        </div>
      </AccessibleDialog>
    );
  }

  return (
    <AccessibleDialog
      title={mode === "create" ? "새 예약 업무" : "예약 업무 수정"}
      onClose={requestClose}
      className="schedule-editor-dialog"
    >
      <form
        onSubmit={(event) => void submit(event)}
        noValidate
        aria-busy={saving || previewing}
      >
        <header className="schedule-editor-header">
          <div>
            <CalendarClock aria-hidden="true" size={19} />
            <span>
              <strong>{mode === "create" ? "새 예약 업무" : "예약 업무 수정"}</strong>
              <small>{mode === "create"
                ? "저장 후 일시정지 상태에서 검토합니다."
                : "수정해도 일정은 일시정지 상태를 유지합니다."}</small>
            </span>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={requestClose}
            disabled={saving}
            aria-label="예약 업무 편집기 닫기"
          >
            <X size={18} />
          </button>
        </header>

        <div className="schedule-editor-scroll">
          {serverError && (
            <div className="schedule-editor-alert" role="alert">
              <AlertTriangle aria-hidden="true" size={18} />
              <span><strong>{conflicted ? "변경 충돌" : "저장하지 못했습니다"}</strong>{serverError}</span>
            </div>
          )}

          <fieldset className="schedule-editor-section">
            <legend>업무</legend>
            <p>실행할 Work와 결과를 기록할 위치를 정합니다.</p>
            <label htmlFor={`${domId}-schedule-displayName`}>
              <span>이름</span>
              <input
                id={`${domId}-schedule-displayName`}
                autoFocus
                value={draft.displayName}
                maxLength={160}
                aria-invalid={Boolean(errors.displayName)}
                aria-describedby={errors.displayName
                  ? `${domId}-schedule-displayName-error`
                  : undefined}
                onChange={(event) => update({ displayName: event.target.value })}
                placeholder="예: 매일 Cesium 릴리스 조사"
              />
              {errors.displayName && <small id={`${domId}-schedule-displayName-error`} className="field-error">{errors.displayName}</small>}
            </label>

            <div className="schedule-editor-grid">
              <label htmlFor={`${domId}-schedule-projectId`}>
                <span id={`${domId}-schedule-projectId-label`}>프로젝트</span>
                <select
                  id={`${domId}-schedule-projectId`}
                  aria-labelledby={`${domId}-schedule-projectId-label`}
                  value={draft.projectId}
                  disabled={mode === "edit"}
                  aria-invalid={Boolean(errors.projectId)}
                  aria-describedby={errors.projectId
                    ? `${domId}-schedule-projectId-error`
                    : undefined}
                  onChange={(event) => update({
                    projectId: event.target.value,
                    threadId: "",
                  })}
                >
                  <option value="">프로젝트 선택</option>
                  {(mode === "create"
                    ? creatableProjects
                    : projects.filter((project) => project.id === draft.projectId)
                  ).map((project) => (
                    <option key={project.id} value={project.id}>{project.name}</option>
                  ))}
                </select>
                {errors.projectId && <small id={`${domId}-schedule-projectId-error`} className="field-error">{errors.projectId}</small>}
              </label>
              <label htmlFor={`${domId}-schedule-threadId`}>
                <span id={`${domId}-schedule-threadId-label`}>대화</span>
                <select
                  id={`${domId}-schedule-threadId`}
                  aria-labelledby={`${domId}-schedule-threadId-label`}
                  value={draft.threadId}
                  disabled={mode === "edit"}
                  aria-invalid={Boolean(errors.threadId)}
                  aria-describedby={errors.threadId
                    ? `${domId}-schedule-threadId-error`
                    : undefined}
                  onChange={(event) => update({ threadId: event.target.value })}
                >
                  <option value="">Work 대화 선택</option>
                  {availableThreads.map((thread) => (
                    <option key={thread.id} value={thread.id}>{thread.title}</option>
                  ))}
                </select>
                {mode === "create" && availableThreads.length === 0 && (
                  <small>선택한 프로젝트에 활성 Work 대화가 없습니다. 프로젝트에서 Work 새 대화를 먼저 만드세요.</small>
                )}
                {errors.threadId && <small id={`${domId}-schedule-threadId-error`} className="field-error">{errors.threadId}</small>}
              </label>
            </div>
            {mode === "edit" && (
              <p className="schedule-editor-hint">
                프로젝트와 대화는 기존 실행 이력의 연결을 보존하기 위해 변경할 수 없습니다.
              </p>
            )}

            <label htmlFor={`${domId}-schedule-instruction`}>
              <span>{mode === "create" ? "Work 지시" : "Work 지시 교체"}</span>
              <textarea
                id={`${domId}-schedule-instruction`}
                value={draft.instruction}
                rows={6}
                aria-invalid={Boolean(errors.instruction)}
                aria-describedby={`${domId}-schedule-instruction-help${
                  errors.instruction ? ` ${domId}-schedule-instruction-error` : ""
                }`}
                onChange={(event) => update({ instruction: event.target.value })}
                placeholder={mode === "create"
                  ? "Ari와 Agent들이 수행할 업무와 원하는 결과를 설명하세요."
                  : "비워 두면 기존 지시를 유지합니다. 새 지시로 교체할 때만 입력하세요."}
              />
              <small id={`${domId}-schedule-instruction-help`}>
                {mode === "edit"
                  ? "기존 지시는 보안상 다시 표시하지 않습니다. "
                  : ""}
                UTF-8 {instructionBytes.toLocaleString()} / 1,048,576 bytes
              </small>
              {errors.instruction && <small id={`${domId}-schedule-instruction-error`} className="field-error">{errors.instruction}</small>}
            </label>
          </fieldset>

          <fieldset className="schedule-editor-section">
            <legend>일정</legend>
            <p>반복 일정은 지정한 IANA 시간대를 유지합니다.</p>
            <label htmlFor={`${domId}-schedule-triggerKind`}>
              <span>반복</span>
              <select
                id={`${domId}-schedule-triggerKind`}
                value={draft.triggerKind}
                onChange={(event) => update({
                  triggerKind: event.target.value as AssistantScheduleDraft["triggerKind"],
                })}
              >
                <option value="once">한 번</option>
                <option value="daily">매일</option>
                <option value="weekly">매주</option>
              </select>
            </label>

            {draft.triggerKind === "once" ? (
              <label htmlFor={`${domId}-schedule-onceAt`}>
                <span>실행 시각</span>
                <input
                  id={`${domId}-schedule-onceAt`}
                  type="datetime-local"
                  value={draft.onceAt}
                  aria-invalid={Boolean(errors.onceAt)}
                  aria-describedby={`${domId}-schedule-onceAt-help${
                    errors.onceAt ? ` ${domId}-schedule-onceAt-error` : ""
                  }`}
                  onChange={(event) => update({ onceAt: event.target.value })}
                />
                <small id={`${domId}-schedule-onceAt-help`}>이 브라우저의 지역 시간으로 입력하며 서버에는 절대 시각으로 저장합니다.</small>
                {errors.onceAt && <small id={`${domId}-schedule-onceAt-error`} className="field-error">{errors.onceAt}</small>}
              </label>
            ) : (
              <div className="schedule-editor-grid">
                <label htmlFor={`${domId}-schedule-localTime`}>
                  <span>실행 시간</span>
                  <input
                    id={`${domId}-schedule-localTime`}
                    type="time"
                    value={draft.localTime}
                    aria-invalid={Boolean(errors.localTime)}
                    aria-describedby={errors.localTime
                      ? `${domId}-schedule-localTime-error`
                      : undefined}
                    onChange={(event) => update({ localTime: event.target.value })}
                  />
                  {errors.localTime && <small id={`${domId}-schedule-localTime-error`} className="field-error">{errors.localTime}</small>}
                </label>
                <label htmlFor={`${domId}-schedule-timeZone`}>
                  <span>시간대</span>
                  <input
                    id={`${domId}-schedule-timeZone`}
                    value={draft.timeZone}
                    aria-invalid={Boolean(errors.timeZone)}
                    aria-describedby={errors.timeZone
                      ? `${domId}-schedule-timeZone-error`
                      : undefined}
                    placeholder="Asia/Seoul"
                    onChange={(event) => update({ timeZone: event.target.value })}
                  />
                  {errors.timeZone && <small id={`${domId}-schedule-timeZone-error`} className="field-error">{errors.timeZone}</small>}
                </label>
              </div>
            )}

            {draft.triggerKind === "weekly" && (
              <div
                id={`${domId}-schedule-daysOfWeek`}
                className="schedule-weekdays"
                role="group"
                aria-label="실행 요일"
                aria-describedby={errors.daysOfWeek
                  ? `${domId}-schedule-daysOfWeek-error`
                  : undefined}
                tabIndex={-1}
              >
                <span>실행 요일</span>
                <div>
                  {weekdays.map(([day, label]) => (
                    <button
                      key={day}
                      type="button"
                      aria-pressed={draft.daysOfWeek.includes(day)}
                      onClick={() => toggleDay(day)}
                    >{label}</button>
                  ))}
                </div>
                {errors.daysOfWeek && <small id={`${domId}-schedule-daysOfWeek-error`} className="field-error">{errors.daysOfWeek}</small>}
              </div>
            )}

            {draft.triggerKind !== "once" && (
              <p className="schedule-editor-policy-note">
                DST로 존재하지 않는 지역 시각은 건너뛰고, 두 번 발생하는 시각은 앞선 시각 한 번만 실행합니다.
              </p>
            )}

            <div className="schedule-trigger-preview">
              <div>
                <strong>다음 실행 미리보기</strong>
                <small>저장하지 않고 현재 일정만 Host에서 계산합니다.</small>
              </div>
              <button
                type="button"
                onClick={() => void previewTrigger()}
                disabled={saving || previewing}
                aria-busy={previewing}
                aria-controls={`${domId}-schedule-trigger-preview-result`}
              >
                {previewing && (
                  <LoaderCircle aria-hidden="true" className="spin" size={14} />
                )}
                {previewing ? "Host 계산 중…" : "서버에서 다음 실행 확인"}
              </button>
              <div
                id={`${domId}-schedule-trigger-preview-result`}
                className={`schedule-trigger-preview-result${previewError ? " error" : ""}`}
                role="status"
                aria-live="polite"
                aria-atomic="true"
                aria-busy={previewing}
              >
                {previewing ? (
                  <span>Host가 다음 실행 시각을 계산하고 있습니다.</span>
                ) : previewError ? (
                  <span>{previewError} 저장 상태에는 영향을 주지 않았습니다.</span>
                ) : preview ? (
                  <>
                    <span>Host 확인 시각 <strong>{formatHostDateTime(preview.evaluatedAt)}</strong></span>
                    <span>{preview.nextRunAt
                      ? <>다음 실행 예상 <strong>{formatHostDateTime(preview.nextRunAt)}</strong></>
                      : draft.triggerKind === "once"
                        ? <><strong>다음 실행 없음</strong> — 한 번 실행 시각이 Host 기준으로 지났습니다.</>
                        : <><strong>다음 실행 없음</strong> — Host가 이 반복 일정의 다음 시각을 계산하지 못했습니다.</>}</span>
                    <small>예상 시각이며, 활성화할 때 Host가 현재 시각을 기준으로 다시 계산합니다.</small>
                  </>
                ) : (
                  <span>아직 서버에서 확인하지 않았습니다.</span>
                )}
              </div>
            </div>

            <label htmlFor={`${domId}-schedule-misfirePolicy`}>
              <span>PC가 꺼져 있었을 때</span>
              <select
                id={`${domId}-schedule-misfirePolicy`}
                value={draft.misfirePolicy}
                onChange={(event) => update({
                  misfirePolicy: event.target.value as AssistantScheduleDraft["misfirePolicy"],
                })}
              >
                <option value="skip">지난 실행은 건너뛰기</option>
                <option value="run-once">복구 후 한 번만 실행</option>
              </select>
            </label>
          </fieldset>

          <fieldset className="schedule-editor-section">
            <legend>Agent 구성</legend>
            {mode === "create" ? (
              <>
                <p>등록·검증된 Main/Verifier와 함께 사용할 전문 역할을 선택합니다. 서버가 저장 시점의 실행 구성을 고정합니다.</p>
                <div
                  id={`${domId}-schedule-specialistRoles`}
                  className="schedule-role-options"
                  role="group"
                  aria-label="전문 Agent 역할"
                  aria-describedby={errors.specialistRoles
                    ? `${domId}-schedule-specialistRoles-error`
                    : undefined}
                  tabIndex={-1}
                >
                  {specialistRoles.map((role) => (
                    <label key={role.id}>
                      <input
                        type="checkbox"
                        checked={draft.specialistRoles.includes(role.id)}
                        onChange={() => toggleRole(role.id)}
                      />
                      <span><strong>{role.label}</strong><small>{role.description}</small></span>
                    </label>
                  ))}
                </div>
                {errors.specialistRoles && <small id={`${domId}-schedule-specialistRoles-error`} className="field-error">{errors.specialistRoles}</small>}
              </>
            ) : (
              <>
                <div className="schedule-editor-locked">
                  <LockKeyhole aria-hidden="true" size={18} />
                  <div>
                    <strong>{draft.rebindComposition
                      ? "새 실행 구성을 선택하고 있습니다"
                      : "저장된 실행 구성을 유지합니다"}</strong>
                    <small>{draft.rebindComposition
                      ? "저장하기 전까지 기존 고정 구성은 변경되지 않습니다."
                      : "일정이나 지시를 수정해도 Agent와 모델 구성은 자동으로 바뀌지 않습니다."}</small>
                    {schedule && <EditorCompositionSummary schedule={schedule} />}
                    <button
                      type="button"
                      className="schedule-rebind-toggle"
                      aria-pressed={draft.rebindComposition}
                      aria-label="새 구성으로 다시 고정"
                      aria-describedby={draft.rebindComposition
                        ? `${domId}-schedule-rebind-warning`
                        : undefined}
                      onClick={toggleCompositionRebind}
                      disabled={saving || conflicted}
                    >
                      {draft.rebindComposition
                        ? "구성 재고정 선택됨 · 다시 눌러 해제"
                        : "새 구성으로 다시 고정"}
                    </button>
                  </div>
                </div>
                {draft.rebindComposition && (
                  <div
                    id={`${domId}-schedule-rebind-panel`}
                    className="schedule-rebind-panel"
                  >
                    <div
                      id={`${domId}-schedule-rebind-warning`}
                      className="schedule-rebind-warning"
                      role="note"
                    >
                      <AlertTriangle aria-hidden="true" size={17} />
                      <p>
                        <strong>저장하면 현재 구성을 교체합니다</strong>
                        <span>현재 등록·평가 완료된 Agent와 모델 revision으로 다시 고정합니다. 기존 예약 실행 이력은 유지됩니다.</span>
                      </p>
                    </div>
                    <p>새 구성에 포함할 전문 Agent 역할을 선택하세요. Main과 품질 점검 Agent는 서버가 함께 고정합니다.</p>
                    <div
                      id={`${domId}-schedule-specialistRoles`}
                      className="schedule-role-options"
                      role="group"
                      aria-label="재고정할 전문 Agent 역할"
                      aria-describedby={errors.specialistRoles
                        ? `${domId}-schedule-specialistRoles-error`
                        : undefined}
                      tabIndex={-1}
                    >
                      {specialistRoles.map((role) => (
                        <label key={role.id}>
                          <input
                            type="checkbox"
                            checked={draft.specialistRoles.includes(role.id)}
                            onChange={() => toggleRole(role.id)}
                          />
                          <span><strong>{role.label}</strong><small>{role.description}</small></span>
                        </label>
                      ))}
                    </div>
                    {errors.specialistRoles && (
                      <small
                        id={`${domId}-schedule-specialistRoles-error`}
                        className="field-error"
                      >{errors.specialistRoles}</small>
                    )}
                  </div>
                )}
              </>
            )}
          </fieldset>
        </div>

        <footer className="schedule-editor-footer">
          <span role="status" aria-live="polite">
            {conflicted
              ? "최신 상태를 다시 확인해야 합니다."
              : dirty ? "저장하지 않은 변경이 있습니다." : "변경사항 없음"}
          </span>
          <div>
            <button type="button" onClick={requestClose} disabled={saving}>취소</button>
            <button
              type="submit"
              className="primary"
              disabled={saving || conflicted || !dirty}
              aria-describedby={draft.rebindComposition
                ? `${domId}-schedule-rebind-warning`
                : undefined}
            >
              {saving && <LoaderCircle aria-hidden="true" className="spin" size={14} />}
              {saving
                ? "저장 중…"
                : mode === "create"
                  ? "일시정지 상태로 저장"
                  : draft.rebindComposition
                    ? "변경 및 구성 재고정"
                    : "변경사항 저장"}
            </button>
          </div>
        </footer>
      </form>
    </AccessibleDialog>
  );
}

function EditorCompositionSummary({
  schedule,
}: {
  schedule: PublicAssistantScheduleDetail;
}) {
  const summary = schedule.compositionSummary;
  if (schedule.compositionSummaryStatus === "available" && summary) {
    return (
      <div className="schedule-editor-composition" aria-label="저장된 고정 Agent 구성">
        <p>
          <span>{editorRoutingPolicyLabel(summary.routingPolicy)}</span>
          <span>{new Intl.DateTimeFormat(undefined, {
            dateStyle: "medium",
            timeStyle: "short",
          }).format(new Date(summary.capturedAt))} 고정</span>
        </p>
        <ol className="schedule-composition-list compact">
          {[...summary.assignments]
            .sort((left, right) => editorRoleOrder(left.role) - editorRoleOrder(right.role))
            .map((assignment) => (
              <li key={assignment.role}>
                <strong>{editorRoleLabel(assignment.role)}</strong>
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
                    <dd>{editorReasoningLabel(assignment.reasoningEffort)}</dd>
                  </div>
                </dl>
              </li>
            ))}
        </ol>
      </div>
    );
  }

  return (
    <p className={`schedule-editor-composition-state ${schedule.compositionSummaryStatus}`}>
      {schedule.compositionSummaryStatus === "legacy"
        ? "기존 예약 · 이름 요약 없음"
        : "구성 누락 · 활성화 불가"}
    </p>
  );
}

const editorRoleRanks: Record<string, number> = {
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

function editorRoleOrder(role: string) {
  return editorRoleRanks[role] ?? 100;
}

const editorRoleLabels: Record<string, string> = {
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

function editorRoleLabel(role: string) {
  return editorRoleLabels[role] ?? role;
}

const editorReasoningLabels: Record<string, string> = {
  auto: "자동",
  minimal: "최소",
  low: "낮음",
  medium: "보통",
  high: "높음",
  xhigh: "매우 높음",
  max: "최대",
  ultra: "울트라",
};

function editorReasoningLabel(value: string) {
  return editorReasoningLabels[value] ?? value;
}

const editorRoutingPolicyLabels: Record<string, string> = {
  economy: "경제성 우선",
  balanced: "균형 라우팅",
  quality: "품질 우선",
  fast: "속도 우선",
};

function editorRoutingPolicyLabel(value: string) {
  return editorRoutingPolicyLabels[value] ?? value;
}

function messageFromError(error: unknown) {
  return error instanceof Error ? error.message : "예약 업무를 저장하지 못했습니다.";
}

const triggerErrorKeys = [
  "onceAt",
  "localTime",
  "timeZone",
  "daysOfWeek",
] as const;

function mergeTriggerErrors(
  current: AssistantScheduleDraftErrors,
  triggerErrors: ReturnType<typeof validateAssistantScheduleTriggerDraft>,
) {
  const next = { ...current };
  for (const key of triggerErrorKeys) delete next[key];
  return { ...next, ...triggerErrors };
}

function triggerErrorField(
  errors: ReturnType<typeof validateAssistantScheduleTriggerDraft>,
) {
  return triggerErrorKeys.find((key) => Boolean(errors[key]));
}

function isCurrentPreview(
  request: AssistantSchedulePreviewRequestIdentity,
  generation: number,
  triggerFingerprint: string,
) {
  return isAssistantSchedulePreviewCurrent(request, {
    generation,
    triggerFingerprint,
  });
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown;
  } catch {
    if (!response.ok) {
      throw new Error("서버에서 다음 실행 시각을 확인하지 못했습니다.");
    }
    throw new Error("서버가 올바르지 않은 미리보기 응답을 반환했습니다.");
  }
}

function apiErrorMessage(body: unknown) {
  if (
    body && typeof body === "object" && "error" in body &&
    typeof body.error === "string" && body.error.trim()
  ) return body.error;
  return "서버에서 다음 실행 시각을 확인하지 못했습니다.";
}

function formatHostDateTime(value: string) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "long",
  }).format(new Date(value));
}
