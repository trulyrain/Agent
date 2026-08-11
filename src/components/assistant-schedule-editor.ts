import type {
  PublicAssistantSchedule,
  PublicAssistantScheduleDetail,
} from "@/server/assistant-schedules/public";

export type AssistantScheduleEditorMode = "create" | "edit";
export type AssistantScheduleTriggerKind = "once" | "daily" | "weekly";
export type AssistantScheduleSpecialistRole =
  | "researcher"
  | "coder"
  | "tester"
  | "architect"
  | "usage-monitor"
  | "deployer"
  | "analyst";

const SPECIALIST_ROLE_ORDER: AssistantScheduleSpecialistRole[] = [
  "researcher",
  "coder",
  "tester",
  "architect",
  "usage-monitor",
  "deployer",
  "analyst",
];

export type AssistantScheduleDraft = {
  displayName: string;
  projectId: string;
  threadId: string;
  instruction: string;
  triggerKind: AssistantScheduleTriggerKind;
  onceAt: string;
  localTime: string;
  timeZone: string;
  daysOfWeek: number[];
  misfirePolicy: "skip" | "run-once";
  specialistRoles: AssistantScheduleSpecialistRole[];
  rebindComposition: boolean;
};

export type AssistantScheduleDraftErrors = Partial<Record<
  | "displayName"
  | "projectId"
  | "threadId"
  | "instruction"
  | "onceAt"
  | "localTime"
  | "timeZone"
  | "daysOfWeek"
  | "specialistRoles",
  string
>>;

export type AssistantScheduleTriggerDraftErrors = Pick<
  AssistantScheduleDraftErrors,
  "onceAt" | "localTime" | "timeZone" | "daysOfWeek"
>;

export type AssistantSchedulePreviewRequestIdentity = {
  generation: number;
  triggerFingerprint: string;
};

export type AssistantSchedulePreviewInput = {
  trigger: PublicAssistantSchedule["trigger"];
};

export type AssistantScheduleTriggerPreview = {
  schemaVersion: 1;
  evaluatedAt: string;
  nextRunAt?: string;
};

export type AssistantScheduleEditorSubmission = {
  operationId: string;
  expectedVersion?: number;
  displayName: string;
  projectId?: string;
  threadId?: string;
  instruction?: string;
  trigger: PublicAssistantSchedule["trigger"];
  misfirePolicy: "skip" | "run-once";
  specialistRoles?: AssistantScheduleSpecialistRole[];
  bindingUpdate?: {
    mode: "refresh";
    specialistRoles: AssistantScheduleSpecialistRole[];
  };
};

export function createAssistantScheduleDraft(options: {
  mode: AssistantScheduleEditorMode;
  schedule?: PublicAssistantScheduleDetail;
  activeProjectId?: string;
  firstProjectId?: string;
  appTimeZone?: string;
  now?: Date;
}): AssistantScheduleDraft {
  const { schedule } = options;
  const now = options.now ?? new Date();
  const nextHour = new Date(now.getTime() + 60 * 60 * 1_000);
  nextHour.setSeconds(0, 0);
  const trigger = schedule?.trigger;
  return {
    displayName: schedule?.displayName ?? "",
    projectId: schedule?.projectId ?? options.activeProjectId ??
      options.firstProjectId ?? "",
    threadId: schedule?.threadId ?? "",
    instruction: "",
    triggerKind: trigger?.kind ?? "once",
    onceAt: trigger?.kind === "once"
      ? dateTimeLocalValue(new Date(trigger.at))
      : dateTimeLocalValue(nextHour),
    localTime: trigger && trigger.kind !== "once"
      ? trigger.localTime
      : "09:00",
    timeZone: trigger && trigger.kind !== "once"
      ? trigger.timeZone
      : options.appTimeZone ?? resolvedBrowserTimeZone(),
    daysOfWeek: trigger?.kind === "weekly"
      ? [...trigger.daysOfWeek]
      : [1],
    misfirePolicy: schedule?.misfirePolicy ?? "skip",
    specialistRoles: initialSpecialistRoles(schedule),
    rebindComposition: false,
  };
}

export function validateAssistantScheduleDraft(
  draft: AssistantScheduleDraft,
  mode: AssistantScheduleEditorMode,
): AssistantScheduleDraftErrors {
  const errors: AssistantScheduleDraftErrors = {};
  if (!draft.displayName.trim()) {
    errors.displayName = "예약 업무 이름을 입력하세요.";
  } else if (draft.displayName.trim().length > 160) {
    errors.displayName = "예약 업무 이름은 160자 이하여야 합니다.";
  }
  if (!draft.projectId) errors.projectId = "프로젝트를 선택하세요.";
  if (mode === "create" && !draft.threadId) {
    errors.threadId = "예약 업무 이력을 기록할 Work 대화를 선택하세요.";
  }

  const instructionBytes = new TextEncoder().encode(
    draft.instruction,
  ).byteLength;
  if (mode === "create" && draft.instruction.trim().length === 0) {
    errors.instruction = "실행할 Work 지시를 입력하세요.";
  } else if (instructionBytes > 1_048_576) {
    errors.instruction = "Work 지시는 UTF-8 기준 1 MiB 이하여야 합니다.";
  }

  Object.assign(errors, validateAssistantScheduleTriggerDraft(draft));
  if (
    (mode === "create" || draft.rebindComposition) &&
    draft.specialistRoles.length === 0
  ) {
    errors.specialistRoles = "전문 Agent 역할을 하나 이상 선택하세요.";
  }
  return errors;
}

export function validateAssistantScheduleTriggerDraft(
  draft: AssistantScheduleDraft,
): AssistantScheduleTriggerDraftErrors {
  const errors: AssistantScheduleTriggerDraftErrors = {};
  if (draft.triggerKind === "once") {
    const at = new Date(draft.onceAt);
    if (!draft.onceAt || Number.isNaN(at.getTime())) {
      errors.onceAt = "올바른 실행 날짜와 시간을 입력하세요.";
    }
  } else {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(draft.localTime)) {
      errors.localTime = "올바른 실행 시간을 입력하세요.";
    }
    if (!isIanaTimeZone(draft.timeZone)) {
      errors.timeZone = "IANA 형식의 올바른 시간대를 입력하세요. 예: Asia/Seoul";
    }
    if (draft.triggerKind === "weekly" && draft.daysOfWeek.length === 0) {
      errors.daysOfWeek = "실행할 요일을 하나 이상 선택하세요.";
    }
  }
  return errors;
}

export function assistantScheduleTriggerFingerprint(
  draft: AssistantScheduleDraft,
) {
  if (draft.triggerKind === "once") {
    return JSON.stringify({ kind: "once", onceAt: draft.onceAt });
  }
  if (draft.triggerKind === "daily") {
    return JSON.stringify({
      kind: "daily",
      localTime: draft.localTime,
      timeZone: draft.timeZone.trim(),
    });
  }
  return JSON.stringify({
    kind: "weekly",
    localTime: draft.localTime,
    timeZone: draft.timeZone.trim(),
    daysOfWeek: [...draft.daysOfWeek].sort((left, right) => left - right),
  });
}

export function assistantSchedulePreviewFields(
  draft: AssistantScheduleDraft,
): AssistantSchedulePreviewInput {
  return { trigger: assistantScheduleDraftTrigger(draft) };
}

export function parseAssistantSchedulePreviewResponse(
  body: unknown,
): AssistantScheduleTriggerPreview {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalidAssistantSchedulePreviewResponse();
  }
  const value = body as Record<string, unknown>;
  const keys = Object.keys(value).sort();
  const expectedKeys = value.nextRunAt === undefined
    ? ["evaluatedAt", "schemaVersion"]
    : ["evaluatedAt", "nextRunAt", "schemaVersion"];
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index]) ||
    value.schemaVersion !== 1 ||
    !isCanonicalHostTimestamp(value.evaluatedAt) ||
    (value.nextRunAt !== undefined &&
      (!isCanonicalHostTimestamp(value.nextRunAt) ||
        Date.parse(value.nextRunAt) <= Date.parse(value.evaluatedAt as string)))
  ) {
    throw invalidAssistantSchedulePreviewResponse();
  }
  return {
    schemaVersion: 1,
    evaluatedAt: value.evaluatedAt,
    ...(typeof value.nextRunAt === "string"
      ? { nextRunAt: value.nextRunAt }
      : {}),
  };
}

export function isAssistantSchedulePreviewCurrent(
  request: AssistantSchedulePreviewRequestIdentity,
  current: AssistantSchedulePreviewRequestIdentity,
) {
  return request.generation === current.generation &&
    request.triggerFingerprint === current.triggerFingerprint;
}

function isCanonicalHostTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
}

function invalidAssistantSchedulePreviewResponse() {
  return new Error("서버가 올바르지 않은 미리보기 응답을 반환했습니다.");
}

export function assistantScheduleSubmissionFields(
  draft: AssistantScheduleDraft,
  mode: AssistantScheduleEditorMode,
  operation: { operationId: string },
  expectedVersion?: number,
): AssistantScheduleEditorSubmission {
  const instruction = draft.instruction;
  return {
    ...operation,
    ...(mode === "edit" && expectedVersion !== undefined
      ? { expectedVersion }
      : {}),
    displayName: draft.displayName.trim(),
    ...(mode === "create" ? { projectId: draft.projectId } : {}),
    ...(mode === "create" ? { threadId: draft.threadId } : {}),
    ...(instruction.length > 0 ? { instruction } : {}),
    trigger: assistantScheduleDraftTrigger(draft),
    misfirePolicy: draft.misfirePolicy,
    ...(mode === "create"
      ? { specialistRoles: canonicalSpecialistRoles(draft.specialistRoles) }
      : {}),
    ...(mode === "edit" && draft.rebindComposition
      ? {
          bindingUpdate: {
            mode: "refresh" as const,
            specialistRoles: canonicalSpecialistRoles(draft.specialistRoles),
          },
        }
      : {}),
  };
}

export function assistantScheduleDraftFingerprint(
  draft: AssistantScheduleDraft,
) {
  return JSON.stringify({
    ...draft,
    displayName: draft.displayName.trim(),
    instruction: draft.instruction,
    timeZone: draft.timeZone.trim(),
    daysOfWeek: [...draft.daysOfWeek].sort((left, right) => left - right),
    specialistRoles: canonicalSpecialistRoles(draft.specialistRoles),
  });
}

function initialSpecialistRoles(
  schedule: PublicAssistantScheduleDetail | undefined,
): AssistantScheduleSpecialistRole[] {
  if (
    schedule?.compositionSummaryStatus !== "available" ||
    !schedule.compositionSummary
  ) return ["researcher"];

  const roles = schedule.compositionSummary.assignments.flatMap(
    ({ role }) => isSpecialistRole(role) ? [role] : [],
  );
  return roles.length > 0 ? canonicalSpecialistRoles(roles) : ["researcher"];
}

function canonicalSpecialistRoles(
  roles: AssistantScheduleSpecialistRole[],
) {
  return SPECIALIST_ROLE_ORDER.filter((role) => roles.includes(role));
}

function isSpecialistRole(
  role: string,
): role is AssistantScheduleSpecialistRole {
  return SPECIALIST_ROLE_ORDER.some((candidate) => candidate === role);
}

export function assistantScheduleInstructionBytes(instruction: string) {
  return new TextEncoder().encode(instruction).byteLength;
}

export function assistantScheduleDraftTrigger(
  draft: AssistantScheduleDraft,
): PublicAssistantSchedule["trigger"] {
  if (draft.triggerKind === "once") {
    return { kind: "once", at: new Date(draft.onceAt).toISOString() };
  }
  if (draft.triggerKind === "daily") {
    return {
      kind: "daily",
      localTime: draft.localTime,
      timeZone: draft.timeZone.trim(),
      dstGapPolicy: "skip",
      dstOverlapPolicy: "earlier",
    };
  }
  return {
    kind: "weekly",
    daysOfWeek: [...draft.daysOfWeek].sort((left, right) => left - right),
    localTime: draft.localTime,
    timeZone: draft.timeZone.trim(),
    dstGapPolicy: "skip",
    dstOverlapPolicy: "earlier",
  };
}

function isIanaTimeZone(value: string) {
  if (!value.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value.trim() }).format(0);
    return true;
  } catch {
    return false;
  }
}

function resolvedBrowserTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function dateTimeLocalValue(date: Date) {
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
