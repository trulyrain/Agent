import { apiError } from "@/server/http";
import { z } from "zod";

const MAX_NOTIFICATION_REQUEST_BYTES = 16 * 1024;

export function assistantNotificationApiError(error: unknown) {
  const response = apiError(error);
  response.headers.set("cache-control", "no-store");
  return response;
}

export async function parseAssistantNotificationJson(request: Request) {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (
    !contentType.startsWith("application/json") ||
    (Number.isFinite(declaredLength) &&
      declaredLength > MAX_NOTIFICATION_REQUEST_BYTES)
  ) {
    throw invalidJsonRequest();
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_NOTIFICATION_REQUEST_BYTES) {
    throw invalidJsonRequest();
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw invalidJsonRequest();
  }
}

function invalidJsonRequest() {
  return new z.ZodError([{
    code: "custom",
    path: ["body"],
    message: "요청 본문은 16 KiB 이하의 올바른 JSON이어야 합니다.",
  }]);
}
