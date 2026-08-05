import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  replayAssistantScheduleMutation: vi.fn(),
  getAssistantSchedule: vi.fn(),
  restoreAssistantSchedule: vi.fn(),
}));
const runtime = vi.hoisted(() => ({ initialize: vi.fn() }));
const binding = vi.hoisted(() => ({ captureScope: vi.fn() }));

vi.mock("@/server/agent-host/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/agent-host/client")>(),
  requireAgentHostClient: () => host,
}));
vi.mock("@/server/runtime", () => ({
  ariRuntime: { initialize: runtime.initialize },
}));
vi.mock("@/server/assistant-schedules/mutations", async (importOriginal) => ({
  ...await importOriginal<
    typeof import("@/server/assistant-schedules/mutations")
  >(),
  captureAssistantScheduleScopeCommitment: binding.captureScope,
}));

import { AgentHostClientError } from "@/server/agent-host/client";
import {
  StoreConflictError,
  StoreNotFoundError,
} from "@/server/store";

import { POST } from "./route";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const THREAD_ID = "22222222-2222-4222-8222-222222222222";
const OPERATION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SCHEDULE_ID = `schedule:web:${OPERATION_ID}`;

describe("AC-10F-S7 archived Schedule restore route", () => {
  beforeEach(() => {
    for (const method of Object.values(host)) method.mockReset();
    runtime.initialize.mockReset();
    binding.captureScope.mockReset();
    runtime.initialize.mockResolvedValue(undefined);
    host.replayAssistantScheduleMutation.mockResolvedValue({ found: false });
    host.getAssistantSchedule
      .mockResolvedValueOnce({ schedule: schedule("archived", 4) })
      .mockResolvedValue({ schedule: schedule("paused", 5) });
    binding.captureScope.mockResolvedValue(scopeCommitment());
    host.restoreAssistantSchedule.mockResolvedValue({
      schedule: schedule("paused", 5),
      replayed: false,
    });
  });

  it("recaptures server-owned scope and restores archived work to paused only", async () => {
    const response = await POST(request(validBody()), context());

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(host.replayAssistantScheduleMutation).toHaveBeenCalledWith({
      action: "restored",
      idempotencyKey: `assistant-schedule-restore:web:${OPERATION_ID}`,
      scheduleId: SCHEDULE_ID,
      expectedVersion: 4,
    });
    expect(binding.captureScope).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
    });
    expect(host.restoreAssistantSchedule).toHaveBeenCalledWith({
      idempotencyKey: `assistant-schedule-restore:web:${OPERATION_ID}`,
      scheduleId: SCHEDULE_ID,
      expectedVersion: 4,
      scopeCommitment: scopeCommitment(),
    });
    const responseBody = await response.json();
    expect(responseBody).toEqual({
      schedule: expect.objectContaining({
        scheduleId: SCHEDULE_ID,
        version: 5,
        state: "paused",
      }),
      replayed: false,
    });
    const responseText = JSON.stringify(responseBody);
    expect(responseText).not.toContain("nextRunAt");
    expect(responseText).not.toContain("private-");
  });

  it("replays a lost response before reading Store scope even after that scope was archived", async () => {
    host.replayAssistantScheduleMutation.mockResolvedValueOnce({
      found: true,
      schedule: schedule("paused", 5),
      replayed: true,
    });
    host.getAssistantSchedule.mockReset().mockResolvedValueOnce({
      schedule: schedule("paused", 5),
    });
    binding.captureScope.mockRejectedValueOnce(
      new StoreConflictError("Project 또는 Thread가 보관되었습니다."),
    );

    const response = await POST(request(validBody()), context());

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(host.replayAssistantScheduleMutation).toHaveBeenCalledOnce();
    expect(host.getAssistantSchedule).toHaveBeenCalledOnce();
    expect(binding.captureScope).not.toHaveBeenCalled();
    expect(host.restoreAssistantSchedule).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({
      replayed: true,
      schedule: { state: "paused", version: 5 },
    });
  });

  it("returns the latest active Schedule after an exact restore replay", async () => {
    host.replayAssistantScheduleMutation.mockResolvedValueOnce({
      found: true,
      schedule: schedule("paused", 5),
      replayed: true,
    });
    host.getAssistantSchedule.mockReset().mockResolvedValueOnce({
      schedule: schedule("active", 6),
    });

    const response = await POST(request(validBody()), context());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      replayed: true,
      schedule: {
        state: "active",
        version: 6,
        nextRunAt: "2099-01-01T00:00:00.000Z",
      },
    });
    expect(binding.captureScope).not.toHaveBeenCalled();
    expect(host.restoreAssistantSchedule).not.toHaveBeenCalled();
  });

  it("returns a concurrent re-archive as authoritative after direct restore", async () => {
    host.getAssistantSchedule.mockReset()
      .mockResolvedValueOnce({ schedule: schedule("archived", 4) })
      .mockResolvedValueOnce({ schedule: schedule("archived", 6) });

    const response = await POST(request(validBody()), context());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      replayed: false,
      schedule: { state: "archived", version: 6 },
    });
    expect(binding.captureScope).toHaveBeenCalledOnce();
    expect(host.restoreAssistantSchedule).toHaveBeenCalledOnce();
  });

  it("returns 409 for an unknown Schedule without recapturing scope", async () => {
    host.getAssistantSchedule.mockReset().mockResolvedValue({
      schedule: undefined,
    });

    const response = await POST(request(validBody()), context());

    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "예약 업무를 찾을 수 없습니다.",
    });
    expect(binding.captureScope).not.toHaveBeenCalled();
    expect(host.restoreAssistantSchedule).not.toHaveBeenCalled();
  });

  it.each([
    "연결된 Project 또는 대화가 보관되었습니다.",
    "임시 또는 만료 예정인 대화입니다.",
  ])("keeps an unavailable current scope paused and returns no raw identity: %s", async (reason) => {
    binding.captureScope.mockRejectedValueOnce(new StoreConflictError(reason));

    const response = await POST(request(validBody()), context());
    const body = JSON.stringify(await response.json());

    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).not.toContain(PROJECT_ID);
    expect(body).not.toContain(THREAD_ID);
    expect(host.restoreAssistantSchedule).not.toHaveBeenCalled();
  });

  it("redacts a missing Store scope identity from the conflict response", async () => {
    binding.captureScope.mockRejectedValueOnce(
      new StoreNotFoundError("Project", PROJECT_ID),
    );

    const response = await POST(request(validBody()), context());
    const body = JSON.stringify(await response.json());

    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toContain("Project 또는 Work 대화");
    expect(body).not.toContain(PROJECT_ID);
    expect(body).not.toContain(THREAD_ID);
    expect(host.restoreAssistantSchedule).not.toHaveBeenCalled();
  });

  it("preserves an authoritative Host stale-version conflict", async () => {
    host.restoreAssistantSchedule.mockRejectedValueOnce(
      new AgentHostClientError(
        "conflict",
        "예약 업무 상태가 변경되었습니다.",
        409,
      ),
    );

    const response = await POST(request(validBody()), context());

    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "예약 업무 상태가 변경되었습니다.",
      code: "conflict",
    });
  });

  it("rejects a stale first-seen version before Store scope recapture", async () => {
    host.getAssistantSchedule.mockReset().mockResolvedValue({
      schedule: schedule("archived", 5),
    });

    const response = await POST(request(validBody()), context());

    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(host.replayAssistantScheduleMutation).toHaveBeenCalledTimes(2);
    expect(binding.captureScope).not.toHaveBeenCalled();
    expect(host.restoreAssistantSchedule).not.toHaveBeenCalled();
  });

  it("closes a concurrent restore replay race before returning a state conflict", async () => {
    host.replayAssistantScheduleMutation
      .mockResolvedValueOnce({ found: false })
      .mockResolvedValueOnce({
        found: true,
        schedule: schedule("paused", 5),
        replayed: true,
      });
    host.getAssistantSchedule.mockReset()
      .mockResolvedValueOnce({ schedule: schedule("paused", 5) })
      .mockResolvedValueOnce({ schedule: schedule("paused", 5) });

    const response = await POST(request(validBody()), context());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      replayed: true,
      schedule: { state: "paused", version: 5 },
    });
    expect(host.replayAssistantScheduleMutation).toHaveBeenCalledTimes(2);
    expect(binding.captureScope).not.toHaveBeenCalled();
    expect(host.restoreAssistantSchedule).not.toHaveBeenCalled();
  });

  it("strictly rejects caller-controlled timestamps, scope, hashes and unknown fields", async () => {
    const invalidBodies = [
      { ...validBody(), timestamp: "2026-08-06T00:00:00.000Z" },
      { ...validBody(), restoredAt: "2026-08-06T00:00:00.000Z" },
      { ...validBody(), nextRunAt: "2099-01-01T00:00:00.000Z" },
      { ...validBody(), projectId: PROJECT_ID },
      { ...validBody(), threadId: THREAD_ID },
      { ...validBody(), scopeCommitment: scopeCommitment() },
      { ...validBody(), eligibilityHash: "a".repeat(64) },
      { operationId: OPERATION_ID, expectedVersion: 0 },
      { operationId: "not-an-operation-id", expectedVersion: 4 },
    ];

    for (const body of invalidBodies) {
      const response = await POST(request(body), context());
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(host.replayAssistantScheduleMutation).not.toHaveBeenCalled();
    expect(host.getAssistantSchedule).not.toHaveBeenCalled();
    expect(binding.captureScope).not.toHaveBeenCalled();
    expect(host.restoreAssistantSchedule).not.toHaveBeenCalled();
  });

  it("rejects malformed, unsupported and oversized JSON bodies", async () => {
    const endpoint =
      `http://127.0.0.1:3100/api/assistant/schedules/${SCHEDULE_ID}/restore`;
    const baseHeaders = {
      host: "127.0.0.1:3100",
      origin: "http://127.0.0.1:3100",
      "sec-fetch-site": "same-origin",
    };
    const requests = [
      new Request(endpoint, {
        method: "POST",
        headers: { ...baseHeaders, "content-type": "application/json" },
        body: "{",
      }),
      new Request(endpoint, {
        method: "POST",
        headers: { ...baseHeaders, "content-type": "text/plain" },
        body: JSON.stringify(validBody()),
      }),
      new Request(endpoint, {
        method: "POST",
        headers: { ...baseHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          ...validBody(),
          padding: "x".repeat(16 * 1024),
        }),
      }),
    ];

    for (const candidate of requests) {
      const response = await POST(candidate, context());
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(host.replayAssistantScheduleMutation).not.toHaveBeenCalled();
    expect(binding.captureScope).not.toHaveBeenCalled();
    expect(host.restoreAssistantSchedule).not.toHaveBeenCalled();
  });

  it("rejects query and cross-site requests before Host or Store work", async () => {
    const queryResponse = await POST(request(
      validBody(),
      `/api/assistant/schedules/${SCHEDULE_ID}/restore?force=true`,
    ), context());
    const crossSiteResponse = await POST(new Request(
      `http://127.0.0.1:3100/api/assistant/schedules/${SCHEDULE_ID}/restore`,
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify(validBody()),
      },
    ), context());

    expect(queryResponse.status).toBe(400);
    expect(crossSiteResponse.status).toBe(409);
    expect(queryResponse.headers.get("cache-control")).toBe("no-store");
    expect(crossSiteResponse.headers.get("cache-control")).toBe("no-store");
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(host.replayAssistantScheduleMutation).not.toHaveBeenCalled();
    expect(binding.captureScope).not.toHaveBeenCalled();
    expect(host.restoreAssistantSchedule).not.toHaveBeenCalled();
  });
});

function validBody() {
  return { operationId: OPERATION_ID, expectedVersion: 4 };
}

function request(
  body: unknown,
  pathname = `/api/assistant/schedules/${SCHEDULE_ID}/restore`,
) {
  return new Request(`http://127.0.0.1:3100${pathname}`, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      origin: "http://127.0.0.1:3100",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function context() {
  return { params: Promise.resolve({ scheduleId: SCHEDULE_ID }) };
}

function scopeCommitment() {
  return {
    project: { version: 8, eligibilityHash: "a".repeat(64) },
    thread: {
      version: 9,
      eligibilityHash: "b".repeat(64),
      projectId: PROJECT_ID,
    },
  };
}

function schedule(
  state: "paused" | "active" | "archived",
  version: number,
) {
  return {
    schemaVersion: 1 as const,
    scheduleId: SCHEDULE_ID,
    version,
    displayName: "매일 리서치",
    projectId: PROJECT_ID,
    threadId: THREAD_ID,
    mode: "work" as const,
    trigger: {
      kind: "daily" as const,
      localTime: "09:00",
      timeZone: "Asia/Seoul",
      dstGapPolicy: "skip" as const,
      dstOverlapPolicy: "earlier" as const,
    },
    state,
    misfirePolicy: "skip" as const,
    overlapPolicy: "skip" as const,
    compositionStatus: "captured" as const,
    ...(state === "active"
      ? { nextRunAt: "2099-01-01T00:00:00.000Z" }
      : {}),
    createdAt: "2026-08-05T00:00:00.000Z",
    updatedAt: "2026-08-06T00:00:00.000Z",
    request: { blobRef: "private-blob", sha256: "private-hash" },
    composition: { providerConnectionId: "private-provider" },
  };
}
