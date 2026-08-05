import { describe, expect, it, vi } from "vitest";

import {
  LifecycleMutationLedger,
  RequestJsonError,
  lifecycleConflictGuidance,
  requestLifecycleMutation,
  requestProjectWorkspaceInventory,
  requestJson,
} from "./lifecycle-mutation-client";

const intent = {
  method: "PATCH" as const,
  url: "/api/projects/project-1",
  expectedUpdatedAt: "2026-08-05T00:00:00.000Z",
  body: { name: "Ari", archived: false },
};

describe("LifecycleMutationLedger", () => {
  it("retains one operation ID across network and server ambiguity", () => {
    const ids = ["operation-1", "operation-2"];
    const ledger = new LifecycleMutationLedger(() => ids.shift()!);

    const first = ledger.begin(intent);
    ledger.settle(first.key, new TypeError("network failed"));
    expect(ledger.begin({ ...intent, body: { archived: false, name: "Ari" } }).operationId)
      .toBe("operation-1");

    ledger.settle(first.key, new RequestJsonError("unavailable", 503));
    expect(ledger.begin(intent).operationId).toBe("operation-1");

    ledger.settle(first.key, new RequestJsonError("server error", 500));
    expect(ledger.begin(intent).operationId).toBe("operation-1");
  });

  it("retains the original CAS timestamp when polling refreshes the caller state", () => {
    const ledger = new LifecycleMutationLedger(() => "operation-1");
    const first = ledger.begin(intent);
    ledger.settle(first.key, new RequestJsonError("unavailable", 503));

    expect(ledger.begin({
      ...intent,
      expectedUpdatedAt: "2026-08-05T00:00:30.000Z",
    })).toEqual({
      key: first.key,
      operationId: "operation-1",
      expectedUpdatedAt: intent.expectedUpdatedAt,
    });
  });

  it("discards an operation ID after success or a definite 4xx response", () => {
    let sequence = 0;
    const ledger = new LifecycleMutationLedger(() => `operation-${++sequence}`);

    const success = ledger.begin(intent);
    ledger.settle(success.key);
    expect(ledger.begin(intent).operationId).toBe("operation-2");

    const conflict = ledger.begin(intent);
    ledger.settle(conflict.key, new RequestJsonError("conflict", 409));
    expect(ledger.begin({
      ...intent,
      expectedUpdatedAt: "2026-08-05T00:02:00.000Z",
    })).toMatchObject({
      operationId: "operation-3",
      expectedUpdatedAt: "2026-08-05T00:02:00.000Z",
    });
  });

  it("uses distinct operation IDs for changed user intent", () => {
    let sequence = 0;
    const ledger = new LifecycleMutationLedger(() => `operation-${++sequence}`);
    expect(ledger.begin(intent).operationId).toBe("operation-1");
    expect(ledger.begin({ ...intent, body: { ...intent.body, name: "Ari 2" } }).operationId)
      .toBe("operation-2");
  });
});

describe("requestJson", () => {
  it("preserves response status and fixed server code", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: "The Schedule lifecycle fence requires reconciliation.",
      code: "host_reconciliation_required",
    }), {
      status: 503,
      headers: { "content-type": "application/json" },
    })));

    await expect(requestJson("/api/projects/project-1")).rejects.toMatchObject({
      status: 503,
      code: "host_reconciliation_required",
    });
    vi.unstubAllGlobals();
  });

  it("loads a no-store Project workspace inventory", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      workspaces: [{ id: "workspace-1" }],
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(requestProjectWorkspaceInventory<{ id: string }>("project/1"))
      .resolves.toEqual([{ id: "workspace-1" }]);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/workspaces?projectId=project%2F1",
      expect.objectContaining({ cache: "no-store" }),
    );
    vi.unstubAllGlobals();
  });
});

describe("requestLifecycleMutation", () => {
  it("sends CAS metadata and reuses the operation ID after an ambiguous response", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "unavailable" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ project: { id: "project-1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    vi.stubGlobal("fetch", fetchMock);
    const ledger = new LifecycleMutationLedger(() => "11111111-1111-4111-8111-111111111111");

    await expect(requestLifecycleMutation(ledger, intent)).rejects.toMatchObject({ status: 503 });
    await expect(requestLifecycleMutation(ledger, intent)).resolves.toMatchObject({
      project: { id: "project-1" },
    });

    const firstBody = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
    const retryBody = JSON.parse(fetchMock.mock.calls[1]![1]!.body as string);
    expect(firstBody).toMatchObject({
      expectedUpdatedAt: intent.expectedUpdatedAt,
      operationId: "11111111-1111-4111-8111-111111111111",
    });
    expect(retryBody.operationId).toBe(firstBody.operationId);
    vi.unstubAllGlobals();
  });

  it("sends the original CAS timestamp when refreshed state retries an ambiguous operation", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "unavailable" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ project: { id: "project-1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    vi.stubGlobal("fetch", fetchMock);
    const ledger = new LifecycleMutationLedger(() => "11111111-1111-4111-8111-111111111111");

    await expect(requestLifecycleMutation(ledger, intent)).rejects.toMatchObject({ status: 503 });
    await requestLifecycleMutation(ledger, {
      ...intent,
      expectedUpdatedAt: "2026-08-05T00:01:00.000Z",
    });

    const firstBody = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
    const retryBody = JSON.parse(fetchMock.mock.calls[1]![1]!.body as string);
    expect(retryBody).toMatchObject({
      operationId: firstBody.operationId,
      expectedUpdatedAt: firstBody.expectedUpdatedAt,
    });
    vi.unstubAllGlobals();
  });
});

describe("lifecycleConflictGuidance", () => {
  it("distinguishes Schedule and queued/running work blockers", () => {
    expect(lifecycleConflictGuidance(new RequestJsonError(
      "The Project or Thread has active or paused assistant Schedules.",
      409,
    ))).toContain("Schedule");
    expect(lifecycleConflictGuidance(new RequestJsonError(
      "The Project or Thread has queued or running assistant Schedule work.",
      409,
    ))).toContain("대기 중이거나 실행 중");
  });
});
