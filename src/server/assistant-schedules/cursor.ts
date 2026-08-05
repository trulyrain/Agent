import { z } from "zod";

const hostCursorSchema = z.string().min(1).max(1024)
  .regex(/^[A-Za-z0-9_-]+$/u);
export const assistantScheduleStateSchema = z.enum([
  "paused",
  "active",
  "completed",
  "archived",
]);
export type AssistantScheduleState = z.infer<
  typeof assistantScheduleStateSchema
>;

const listCursorSchema = z.object({
  v: z.literal(1),
  kind: z.literal("schedule-list"),
  hostCursor: hostCursorSchema,
  projectId: z.string().uuid().nullable(),
  states: z.array(assistantScheduleStateSchema).min(1).max(4),
}).strict();

const historyCursorSchema = z.object({
  v: z.literal(1),
  kind: z.literal("schedule-history"),
  hostCursor: hostCursorSchema,
  scheduleId: z.string().trim().min(2).max(160),
}).strict();

export type AssistantScheduleWebListFilter = {
  projectId?: string;
  states: AssistantScheduleState[];
};

export function encodeAssistantScheduleListWebCursor(
  hostCursor: string,
  filter: AssistantScheduleWebListFilter,
) {
  return encodeCanonical(listCursorSchema.parse({
    v: 1,
    kind: "schedule-list",
    hostCursor,
    projectId: filter.projectId ?? null,
    states: filter.states,
  }));
}

export function decodeAssistantScheduleListWebCursor(
  cursor: string,
  filter: AssistantScheduleWebListFilter,
) {
  try {
    const payload = decodeCanonical(cursor, listCursorSchema);
    if (
      payload.projectId !== (filter.projectId ?? null) ||
      JSON.stringify(payload.states) !== JSON.stringify(filter.states)
    ) {
      throw new Error("filter mismatch");
    }
    return payload.hostCursor;
  } catch {
    throw invalidCursor(
      "예약 업무 커서가 올바르지 않거나 조회 조건과 일치하지 않습니다.",
    );
  }
}

export function encodeAssistantScheduleHistoryWebCursor(
  hostCursor: string,
  scheduleId: string,
) {
  return encodeCanonical(historyCursorSchema.parse({
    v: 1,
    kind: "schedule-history",
    hostCursor,
    scheduleId,
  }));
}

export function decodeAssistantScheduleHistoryWebCursor(
  cursor: string,
  scheduleId: string,
) {
  try {
    const payload = decodeCanonical(cursor, historyCursorSchema);
    if (payload.scheduleId !== scheduleId) throw new Error("path mismatch");
    return payload.hostCursor;
  } catch {
    throw invalidCursor(
      "예약 업무 이력 커서가 올바르지 않거나 일정과 일치하지 않습니다.",
    );
  }
}

function encodeCanonical(value: unknown) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCanonical<T>(cursor: string, schema: z.ZodType<T>) {
  if (cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/u.test(cursor)) {
    throw new Error("invalid encoding");
  }
  const bytes = Buffer.from(cursor, "base64url");
  if (bytes.toString("base64url") !== cursor) {
    throw new Error("non-canonical encoding");
  }
  const value = schema.parse(JSON.parse(bytes.toString("utf8")));
  if (encodeCanonical(value) !== cursor) {
    throw new Error("non-canonical payload");
  }
  return value;
}

function invalidCursor(message: string) {
  return new z.ZodError([{
    code: "custom",
    path: ["cursor"],
    message,
  }]);
}
