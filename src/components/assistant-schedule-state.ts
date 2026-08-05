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
    "scope-blocked": "프로젝트 변경으로 일시정지",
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
    dispatched: "실행 요청 전달",
    "misfire-skipped": "지연되어 건너뜀",
    "overlap-skipped": "이전 실행 중이라 건너뜀",
    "scope-blocked": "프로젝트 변경으로 일시정지",
  }[action];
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
