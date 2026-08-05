export class RequestJsonError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "RequestJsonError";
  }
}

export async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });
  const body = await response.json().catch(() => ({})) as unknown;
  if (!response.ok) {
    const errorBody = body && typeof body === "object"
      ? body as { error?: unknown; message?: unknown; code?: unknown }
      : {};
    const message = typeof errorBody.error === "string"
      ? errorBody.error
      : typeof errorBody.message === "string"
        ? errorBody.message
        : `HTTP ${response.status}`;
    throw new RequestJsonError(
      message,
      response.status,
      typeof errorBody.code === "string" ? errorBody.code : undefined,
    );
  }
  return body as T;
}

export async function requestProjectWorkspaceInventory<T>(projectId: string) {
  const result = await requestJson<{ workspaces: T[] }>(
    `/api/workspaces?projectId=${encodeURIComponent(projectId)}`,
    { cache: "no-store" },
  );
  return result.workspaces;
}

export type LifecycleMutationIntent = {
  method: "PATCH" | "DELETE" | "POST";
  url: string;
  expectedUpdatedAt: string;
  body?: Record<string, unknown>;
};

export async function requestLifecycleMutation<T>(
  ledger: LifecycleMutationLedger,
  intent: LifecycleMutationIntent,
) {
  const operation = ledger.begin(intent);
  try {
    const result = await requestJson<T>(intent.url, {
      method: intent.method,
      body: JSON.stringify({
        ...(intent.body ?? {}),
        expectedUpdatedAt: operation.expectedUpdatedAt,
        operationId: operation.operationId,
      }),
    });
    ledger.settle(operation.key);
    return result;
  } catch (error) {
    ledger.settle(operation.key, error);
    throw error;
  }
}

/**
 * Keeps an idempotency operation ID and its original CAS timestamp only while
 * the outcome is ambiguous. A background state refresh must not turn an exact
 * retry into a new lifecycle operation.
 * The key is transient browser memory and is never persisted or sent.
 */
export class LifecycleMutationLedger {
  private readonly operations = new Map<string, {
    operationId: string;
    expectedUpdatedAt: string;
  }>();

  constructor(private readonly createOperationId = browserOperationId) {}

  begin(intent: LifecycleMutationIntent) {
    const key = lifecycleMutationIntentKey(intent);
    const operation = this.operations.get(key) ?? {
      operationId: this.createOperationId(),
      expectedUpdatedAt: intent.expectedUpdatedAt,
    };
    this.operations.set(key, operation);
    return { key, ...operation };
  }

  settle(key: string, error?: unknown) {
    if (error === undefined || isClearClientFailure(error)) {
      this.operations.delete(key);
    }
  }
}

export function isLifecycleConflict(error: unknown): error is RequestJsonError {
  return error instanceof RequestJsonError && error.status === 409;
}

export function lifecycleConflictGuidance(error: RequestJsonError) {
  if (/active or paused assistant schedules/iu.test(error.message)) {
    return "활성 또는 일시중지된 Schedule이 이 항목을 사용 중입니다. 해당 Schedule을 보관한 뒤 최신 상태에서 다시 시도하세요.";
  }
  if (/queued or running assistant schedule work/iu.test(error.message)) {
    return "예약 작업이 대기 중이거나 실행 중입니다. 작업이 끝나거나 취소된 뒤 최신 상태에서 다시 시도하세요.";
  }
  return "다른 작업이 먼저 반영되어 현재 정보가 오래되었습니다. 입력 내용은 유지했습니다. 최신 상태를 다시 불러온 뒤 내용을 확인하고 다시 시도하세요.";
}

function isClearClientFailure(error: unknown) {
  return error instanceof RequestJsonError &&
    error.status >= 400 &&
    error.status < 500;
}

function lifecycleMutationIntentKey(intent: LifecycleMutationIntent) {
  return JSON.stringify({
    method: intent.method,
    url: intent.url,
    body: stableValue(intent.body ?? {}),
  });
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, stableValue(child)]),
  );
}

function browserOperationId() {
  if (!globalThis.crypto?.randomUUID) {
    throw new Error("이 브라우저에서는 안전한 작업 ID를 만들 수 없습니다.");
  }
  return globalThis.crypto.randomUUID();
}
