import { z } from "zod";

import { AssistantScheduleScopeFenceError } from "./assistant-schedules/scope-fence-coordinator";
import { apiError } from "./http";

const MAX_LIFECYCLE_MUTATION_BYTES = 64 * 1024;

export function lifecycleApiError(error: unknown) {
  const response = error instanceof AssistantScheduleScopeFenceError
    ? Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      )
    : apiError(error);
  response.headers.set("cache-control", "no-store");
  return response;
}

export function assertNoLifecycleQuery(request: Request) {
  if ([...new URL(request.url).searchParams.keys()].length > 0) {
    throw invalidRequest("Lifecycle mutation requests do not support query parameters.");
  }
}

export async function parseLifecycleMutationJson(request: Request) {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  const contentEncoding = request.headers.get("content-encoding");
  const declaredLength = request.headers.get("content-length");
  if (
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/u.test(contentType) ||
    contentEncoding !== null ||
    (declaredLength !== null &&
      !validLength(declaredLength, MAX_LIFECYCLE_MUTATION_BYTES))
  ) {
    throw invalidBody();
  }

  const bytes = await readBoundedBody(
    request,
    MAX_LIFECYCLE_MUTATION_BYTES,
  );
  try {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw invalidBody();
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw invalidBody();
    }
  } finally {
    bytes.fill(0);
  }
}

async function readBoundedBody(request: Request, limit: number) {
  const reader = request.body?.getReader();
  if (!reader) throw invalidBody();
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
        throw invalidBody();
      }
      chunks.push(next.value);
    }
    if (length < 1) throw invalidBody();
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

function invalidBody() {
  return invalidRequest(
    `The request body must be valid UTF-8 JSON no larger than ${MAX_LIFECYCLE_MUTATION_BYTES} bytes.`,
  );
}

function invalidRequest(message: string) {
  return new z.ZodError([{
    code: "custom",
    path: ["request"],
    message,
  }]);
}
