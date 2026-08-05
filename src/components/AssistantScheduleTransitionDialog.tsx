"use client";

import {
  Archive,
  CalendarClock,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  X,
} from "lucide-react";

import type { PublicAssistantSchedule } from "@/server/assistant-schedules/public";
import { AccessibleDialog } from "./AccessibleDialog";
import { assistantScheduleTriggerLabel } from "./assistant-schedule-state";

export type AssistantScheduleTransitionKind =
  | "activate"
  | "pause"
  | "archive"
  | "restore";

const copy = {
  activate: {
    title: "예약 업무 활성화",
    heading: "이 예약 업무를 활성화할까요?",
    confirm: "예약 업무 활성화",
    detail: "서버가 다음 미래 실행 시각을 계산한 뒤에만 활성 상태가 됩니다.",
    Icon: Play,
  },
  pause: {
    title: "예약 업무 일시정지",
    heading: "이 예약 업무를 일시정지할까요?",
    confirm: "예약 업무 일시정지",
    detail: "다음 실행은 제거되지만 이미 전달되었거나 실행 중인 Work는 취소되지 않습니다.",
    Icon: Pause,
  },
  archive: {
    title: "예약 업무 보관",
    heading: "이 예약 업무를 보관할까요?",
    confirm: "예약 업무 보관",
    detail: "일정과 이력은 비파괴적으로 보존됩니다. 복원하기 전까지 실행되지 않습니다.",
    Icon: Archive,
  },
  restore: {
    title: "예약 업무 복원",
    heading: "이 예약 업무를 복원할까요?",
    confirm: "일시정지 상태로 복원",
    detail: "보관 이력을 유지한 채 현재 일정으로 되돌립니다. 복원 직후에는 일시정지 상태이며 자동 실행되지 않습니다.",
    Icon: RotateCcw,
  },
} satisfies Record<AssistantScheduleTransitionKind, {
  title: string;
  heading: string;
  confirm: string;
  detail: string;
  Icon: typeof CalendarClock;
}>;

export function AssistantScheduleTransitionDialog({
  kind,
  schedule,
  locale,
  timeZone,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  kind: AssistantScheduleTransitionKind;
  schedule: PublicAssistantSchedule;
  locale: string;
  timeZone?: string;
  busy: boolean;
  error?: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const current = copy[kind];
  const Icon = current.Icon;
  return (
    <AccessibleDialog
      title={current.title}
      onClose={() => { if (!busy) onClose(); }}
      className="schedule-transition-dialog"
    >
      <button
        type="button"
        className="schedule-dialog-close icon-button"
        onClick={onClose}
        disabled={busy}
        aria-label={`${current.title} 창 닫기`}
      >
        <X size={18} />
      </button>
      <div className={`schedule-transition-icon ${kind}`}>
        <Icon aria-hidden="true" size={22} />
      </div>
      <h2>{current.heading}</h2>
      <p>{current.detail}</p>
      <dl className="schedule-transition-summary">
        <div><dt>예약 업무</dt><dd>{schedule.displayName}</dd></div>
        <div><dt>일정</dt><dd>{assistantScheduleTriggerLabel(schedule.trigger, locale, timeZone)}</dd></div>
        <div><dt>현재 version</dt><dd>{schedule.version}</dd></div>
      </dl>
      {kind === "activate" && (
        <div className="schedule-transition-note" role="note">
          <CalendarClock aria-hidden="true" size={16} />
          <span>저장된 실행 구성은 자동으로 다른 Agent나 모델로 바뀌지 않습니다. 실제 다음 실행 시각은 활성화 응답에서 확인합니다.</span>
        </div>
      )}
      {kind === "restore" && (
        <div className="schedule-transition-note" role="note">
          <CalendarClock aria-hidden="true" size={16} />
          <span>복원할 때 다음 실행 시각을 계산하거나 Work를 큐에 넣지 않습니다. 실행 구성을 확인한 뒤 별도로 활성화하세요.</span>
        </div>
      )}
      {error && <div className="schedule-editor-alert" role="alert">{error}</div>}
      <div className="modal-actions schedule-transition-actions">
        <button type="button" onClick={onClose} disabled={busy}>취소</button>
        <button
          type="button"
          className={kind === "archive" ? "danger-button" : "primary"}
          onClick={onConfirm}
          disabled={busy}
        >
          {busy && <LoaderCircle aria-hidden="true" className="spin" size={14} />}
          {busy ? "처리 중…" : current.confirm}
        </button>
      </div>
    </AccessibleDialog>
  );
}
