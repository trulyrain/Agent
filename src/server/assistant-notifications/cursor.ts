import { z } from "zod";

const hostCursorSchema = z.string().min(1).max(1024)
  .regex(/^[A-Za-z0-9_-]+$/u);
const stateSchema = z.enum(["unread", "read", "archived"]);
const cursorSchema = z.object({
  v: z.literal(1),
  hostCursor: hostCursorSchema,
  projectId: z.string().uuid().nullable(),
  state: stateSchema.nullable(),
}).strict();

export type AssistantNotificationWebCursorFilter = {
  projectId?: string;
  state?: "unread" | "read" | "archived";
};

export function encodeAssistantNotificationWebCursor(
  hostCursor: string,
  filter: AssistantNotificationWebCursorFilter,
) {
  const payload = cursorSchema.parse({
    v: 1,
    hostCursor,
    projectId: filter.projectId ?? null,
    state: filter.state ?? null,
  });
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeAssistantNotificationWebCursor(
  cursor: string,
  filter: AssistantNotificationWebCursorFilter,
) {
  try {
    if (cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/u.test(cursor)) {
      throw new Error("invalid encoding");
    }
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) {
      throw new Error("non-canonical encoding");
    }
    const payload = cursorSchema.parse(JSON.parse(bytes.toString("utf8")));
    if (
      payload.projectId !== (filter.projectId ?? null) ||
      payload.state !== (filter.state ?? null) ||
      Buffer.from(JSON.stringify(payload), "utf8").toString("base64url") !== cursor
    ) {
      throw new Error("filter mismatch");
    }
    return payload.hostCursor;
  } catch {
    throw new z.ZodError([{
      code: "custom",
      path: ["cursor"],
      message: "알림 커서가 올바르지 않거나 조회 조건과 일치하지 않습니다.",
    }]);
  }
}
