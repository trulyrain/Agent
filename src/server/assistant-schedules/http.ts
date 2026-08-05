import { apiError } from "@/server/http";
import { z } from "zod";

const MAX_SCHEDULE_CONTROL_BYTES = 16 * 1024;
const MAX_SCHEDULE_MUTATION_BYTES = 1024 * 1024 + 64 * 1024;

export function assistantScheduleApiError(error: unknown) {
  const response = apiError(error);
  response.headers.set("cache-control", "no-store");
  return response;
}

export async function parseAssistantScheduleControlJson(request: Request) {
  return parseAssistantScheduleJson(request, MAX_SCHEDULE_CONTROL_BYTES);
}

export async function parseAssistantScheduleMutationJson(request: Request) {
  return parseAssistantScheduleJson(request, MAX_SCHEDULE_MUTATION_BYTES);
}

export function assertNoAssistantScheduleQuery(request: Request) {
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].length > 0) {
    throw new z.ZodError([{
      code: "custom",
      path: ["query"],
      message: "예약 업무 변경 요청은 조회 조건을 지원하지 않습니다.",
    }]);
  }
}

async function parseAssistantScheduleJson(request: Request, limit: number) {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  const contentEncoding = request.headers.get("content-encoding");
  const declaredLength = request.headers.get("content-length");
  if (
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/u.test(contentType) ||
    contentEncoding !== null ||
    (declaredLength !== null && !validLength(declaredLength, limit))
  ) {
    throw invalidJsonRequest(limit);
  }
  const bytes = await readBoundedBody(request, limit);
  try {
    if (bytes.byteLength < 1 || bytes.byteLength > limit) {
      throw invalidJsonRequest(limit);
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw invalidJsonRequest(limit);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw invalidJsonRequest(limit);
    }
  } finally {
    bytes.fill(0);
  }
}

async function readBoundedBody(request: Request, limit: number) {
  const reader = request.body?.getReader();
  if (!reader) throw invalidJsonRequest(limit);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) {
        next.value.fill(0);
        await reader.cancel().catch(() => undefined);
        throw invalidJsonRequest(limit);
      }
      chunks.push(next.value);
    }
    if (length < 1) throw invalidJsonRequest(limit);
    const result = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  } finally {
    for (const chunk of chunks) chunk.fill(0);
    reader.releaseLock();
  }
}

function validLength(value: string, limit: number) {
  if (!/^(?:0|[1-9]\d*)$/u.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= limit;
}

function invalidJsonRequest(limit: number) {
  return new z.ZodError([{
    code: "custom",
    path: ["body"],
    message: `요청 본문은 ${limit} bytes 이하의 올바른 UTF-8 JSON이어야 합니다.`,
  }]);
}
