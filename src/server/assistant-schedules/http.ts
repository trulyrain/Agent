import { apiError } from "@/server/http";

export function assistantScheduleApiError(error: unknown) {
  const response = apiError(error);
  response.headers.set("cache-control", "no-store");
  return response;
}
