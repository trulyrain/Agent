import type {
  PublicAssistantSchedule,
  PublicAssistantScheduleHistoryEntry,
} from "@/server/assistant-schedules/public";

export type AssistantScheduleScope = "current" | "archived" | "all";

export const assistantScheduleScopeStates = {
  current: ["paused", "active", "completed"],
  archived: ["archived"],
  all: ["paused", "active", "completed", "archived"],
} as const;

export function mergeAssistantSchedulePage(
  current: PublicAssistantSchedule[],
  incoming: PublicAssistantSchedule[],
) {
  const merged = [...current];
  const positions = new Map(merged.map((schedule, index) => [
    schedule.scheduleId,
    index,
  ]));
  for (const schedule of incoming) {
    const index = positions.get(schedule.scheduleId);
    if (index === undefined) {
      positions.set(schedule.scheduleId, merged.length);
      merged.push(schedule);
    } else {
      merged[index] = schedule;
    }
  }
  return merged;
}

export function reconcileAssistantScheduleSelection(
  currentScheduleId: string | undefined,
  schedules: PublicAssistantSchedule[],
) {
  return schedules.some((schedule) => schedule.scheduleId === currentScheduleId)
    ? currentScheduleId
    : schedules[0]?.scheduleId;
}

export function assistantScheduleStateLabel(
  state: PublicAssistantSchedule["state"],
) {
  return {
    paused: "일시정지",
    active: "활성",
    completed: "일정 종료",
    archived: "보관",
  }[state];
}

export function assistantScheduleOutcomeLabel(
  outcome: PublicAssistantSchedule["lastOutcome"],
) {
  if (!outcome) return "아직 평가되지 않음";
  return {
    dispatched: "실행 요청 전달",
    "misfire-skipped": "지연되어 건너뜀",
    "overlap-skipped": "이전 실행 중이라 건너뜀",
    "scope-blocked": "실행 범위 검증으로 일시정지",
  }[outcome];
}

export function assistantScheduleHistoryLabel(
  action: PublicAssistantScheduleHistoryEntry["action"],
) {
  return {
    created: "일정 생성",
    updated: "일정 수정",
    activated: "일정 활성화",
    paused: "일정 일시정지",
    archived: "일정 보관",
    restored: "보관에서 복원",
    dispatched: "실행 요청 전달",
    "misfire-skipped": "지연되어 건너뜀",
    "overlap-skipped": "이전 실행 중이라 건너뜀",
    "scope-blocked": "실행 범위 검증으로 일시정지",
  }[action];
}

export type AssistantScheduleHistoryPresentation = {
  label: string;
  details: string[];
  icon: "history" | "initial" | "resume" | "pause" | "archive" |
    "restore" | "dispatch" | "blocked";
};

export function assistantScheduleHistoryPresentation(
  entry: PublicAssistantScheduleHistoryEntry,
  locale = "ko-KR",
  timeZone?: string,
): AssistantScheduleHistoryPresentation {
  if (entry.action === "activated" && "activation" in entry) {
    const activation = entry.activation;
    if (activation.kind === "initial") {
      return {
        label: "처음 활성화",
        icon: "initial",
        details: [
          `활성화 ${activation.activationOrdinal}회차 · 버전 ${activation.startedFromVersion} 설정에서 시작`,
          activationResultDetail(entry, locale, timeZone),
        ],
      };
    }
    if (activation.kind === "archive-restore") {
      return {
        label: "보관 복원 후 활성화",
        icon: "restore",
        details: [
          `보관 버전 ${activation.archiveVersion} · ${formatDateTime(activation.archivedAt, locale, timeZone)}`,
          `복원 버전 ${activation.restoreVersion} · ${formatDateTime(activation.restoredAt, locale, timeZone)}`,
          `활성화 ${activation.activationOrdinal}회차 · 버전 ${activation.activatedFromVersion} 설정에서 활성화 · 기존 실행 이력 유지`,
          activationResultDetail(entry, locale, timeZone),
        ],
      };
    }
    const pauseCause = activation.pauseCause === "manual"
      ? "직접 일시정지"
      : "실행 범위 검증으로 일시정지";
    return {
      label: "일정 재개",
      icon: "resume",
      details: [
        `${pauseCause} · 버전 ${activation.pauseVersion} · ${formatDateTime(activation.pausedAt, locale, timeZone)}`,
        `활성화 ${activation.activationOrdinal}회차 · 버전 ${activation.resumedFromVersion} 설정에서 재개 · 기존 실행 이력 유지`,
        activationResultDetail(entry, locale, timeZone),
      ],
    };
  }

  if (entry.action === "restored") {
    return {
      label: "보관에서 복원",
      icon: "restore",
      details: [
        `버전 ${entry.scheduleVersion} · 일시정지 상태로 복원`,
        "자동 실행 없음 · 실행하려면 별도 활성화",
      ],
    };
  }

  return {
    label: assistantScheduleHistoryLabel(entry.action),
    icon: historyIcon(entry.action),
    details: genericHistoryDetails(entry, locale, timeZone),
  };
}

function activationResultDetail(
  entry: PublicAssistantScheduleHistoryEntry,
  locale: string,
  timeZone?: string,
) {
  return `결과 버전 ${entry.scheduleVersion}${entry.nextRunAt
    ? ` · 다음 실행 ${formatDateTime(entry.nextRunAt, locale, timeZone)}`
    : " · 다음 실행 시각 없음"}`;
}

function genericHistoryDetails(
  entry: PublicAssistantScheduleHistoryEntry,
  locale: string,
  timeZone?: string,
) {
  const details = [`버전 ${entry.scheduleVersion}`];
  if (entry.scheduledFor) {
    details.push(`예정 ${formatDateTime(entry.scheduledFor, locale, timeZone)}`);
  }
  if (entry.nextRunAt) {
    details.push(`다음 실행 ${formatDateTime(entry.nextRunAt, locale, timeZone)}`);
  }
  return details;
}

function historyIcon(
  action: PublicAssistantScheduleHistoryEntry["action"],
): AssistantScheduleHistoryPresentation["icon"] {
  if (action === "paused") return "pause";
  if (action === "archived") return "archive";
  if (action === "restored") return "restore";
  if (action === "dispatched") return "dispatch";
  if (action === "scope-blocked") return "blocked";
  return "history";
}

export function assistantScheduleTriggerLabel(
  trigger: PublicAssistantSchedule["trigger"],
  locale = "ko-KR",
  timeZone?: string,
) {
  if (trigger.kind === "once") {
    return `한 번 · ${formatDateTime(trigger.at, locale, timeZone)}`;
  }
  if (trigger.kind === "daily") {
    return `매일 ${trigger.localTime} · ${trigger.timeZone}`;
  }
  const weekdays = ["월", "화", "수", "목", "금", "토", "일"];
  const days = trigger.daysOfWeek
    .map((day) => weekdays[day - 1] ?? String(day))
    .join("·");
  return `매주 ${days} ${trigger.localTime} · ${trigger.timeZone}`;
}

function formatDateTime(value: string, locale: string, timeZone?: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "시간 정보 없음";
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
  } catch {
    return value;
  }
}
