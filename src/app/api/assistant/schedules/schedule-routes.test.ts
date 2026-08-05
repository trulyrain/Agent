import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  getAssistantSchedule: vi.fn(),
  listAssistantSchedules: vi.fn(),
  listAssistantScheduleHistory: vi.fn(),
}));
const runtime = vi.hoisted(() => ({ initialize: vi.fn() }));

vi.mock("@/server/agent-host/client", () => ({
  requireAgentHostClient: () => host,
}));
vi.mock("@/server/runtime", () => ({
  ariRuntime: { initialize: runtime.initialize },
}));

import { GET as listSchedules } from "./route";
import { GET as getSchedule } from "./[scheduleId]/route";
import { GET as listHistory } from "./[scheduleId]/history/route";

const projectId = "11111111-1111-4111-8111-111111111111";
const threadId = "22222222-2222-4222-8222-222222222222";
const scheduleId = "schedule:test";

describe("AC-10F-S1 assistant Schedule read routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    host.getAssistantSchedule.mockResolvedValue({ schedule: schedule() });
    host.listAssistantSchedules.mockResolvedValue({ schedules: [schedule()] });
    host.listAssistantScheduleHistory.mockResolvedValue({
      entries: [historyEntry()],
    });
  });

  it("lists current schedules with canonical filters and no-store", async () => {
    const response = await listSchedules(request(
      `/api/assistant/schedules?projectId=${projectId}&state=completed&state=paused&limit=25`,
    ));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(host.listAssistantSchedules).toHaveBeenCalledWith({
      projectId,
      states: ["paused", "completed"],
      limit: 25,
    });
    const text = JSON.stringify(await response.json());
    expect(text).not.toContain("blobRef");
    expect(text).not.toContain("request-secret");
    expect(text).not.toContain("packageDigestSha256");
    expect(text).not.toContain("lastJobId");
    expect(text).not.toContain("compositionSummary");
  });

  it("defaults to non-archived states so archive cannot starve current work", async () => {
    const response = await listSchedules(request("/api/assistant/schedules"));
    expect(response.status).toBe(200);
    expect(host.listAssistantSchedules).toHaveBeenCalledWith({
      projectId: undefined,
      states: ["paused", "active", "completed"],
      limit: 25,
    });
  });

  it("binds an opaque page cursor to project and states", async () => {
    host.listAssistantSchedules.mockResolvedValueOnce({
      schedules: [schedule()],
      nextCursor: "Host_cursor-1",
    });
    const first = await listSchedules(request(
      `/api/assistant/schedules?projectId=${projectId}&state=active`,
    ));
    const cursor = (await first.json()).nextCursor as string;
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/u);

    host.listAssistantSchedules.mockResolvedValueOnce({ schedules: [] });
    const second = await listSchedules(request(
      `/api/assistant/schedules?projectId=${projectId}&state=active&cursor=${encodeURIComponent(cursor)}`,
    ));
    expect(second.status).toBe(200);
    expect(host.listAssistantSchedules).toHaveBeenLastCalledWith({
      projectId,
      states: ["active"],
      limit: 25,
      cursor: "Host_cursor-1",
    });

    const callCount = host.listAssistantSchedules.mock.calls.length;
    const mismatch = await listSchedules(request(
      `/api/assistant/schedules?projectId=${projectId}&state=archived&cursor=${encodeURIComponent(cursor)}`,
    ));
    expect(mismatch.status).toBe(400);
    expect(mismatch.headers.get("cache-control")).toBe("no-store");
    expect(host.listAssistantSchedules).toHaveBeenCalledTimes(callCount);
  });

  it("rejects unknown, duplicate and over-limit list parameters", async () => {
    for (const query of [
      "?unknown=true",
      `?projectId=${projectId}&projectId=${projectId}`,
      "?projectId=",
      "?state=active&state=active",
      "?limit=51",
      "?cursor=",
    ]) {
      const response = await listSchedules(request(
        `/api/assistant/schedules${query}`,
      ));
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(host.listAssistantSchedules).not.toHaveBeenCalled();
  });

  it("returns an exact public detail and fixed no-store 404", async () => {
    const context = { params: Promise.resolve({ scheduleId }) };
    const response = await getSchedule(request(
      `/api/assistant/schedules/${scheduleId}`,
    ), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const detail = await response.json();
    expect(detail.schedule).toMatchObject({
      scheduleId,
      projectId,
      compositionStatus: "captured",
      compositionSummaryStatus: "available",
      compositionSummary: {
        assignments: [{
          role: "main",
          agentDisplayName: "Ari Main",
          ownerKind: "runtime",
          ownerDisplayName: "Codex CLI",
          modelDisplayName: "GPT-5.6 Terra",
        }],
      },
    });
    const detailText = JSON.stringify(detail);
    expect(detailText).not.toContain("agent:internal");
    expect(detailText).not.toContain("runtime:internal");
    expect(detailText).not.toContain("package-secret");
    expect(detailText).not.toContain("request-secret");

    host.getAssistantSchedule.mockResolvedValueOnce({});
    const missing = await getSchedule(request(
      "/api/assistant/schedules/schedule:missing",
    ), {
      params: Promise.resolve({ scheduleId: "schedule:missing" }),
    });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
  });

  it("lists safe history and binds its cursor to the exact schedule", async () => {
    host.listAssistantScheduleHistory.mockResolvedValueOnce({
      entries: [initialActivationHistoryEntry(), resumeActivationHistoryEntry()],
      nextCursor: "Host_history-1",
    });
    const context = { params: Promise.resolve({ scheduleId }) };
    const first = await listHistory(request(
      `/api/assistant/schedules/${scheduleId}/history?limit=10`,
    ), context);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const body = await first.json();
    expect(body.entries).toEqual([
      {
        schemaVersion: 2,
        scheduleId,
        scheduleVersion: 3,
        action: "activated",
        occurredAt: "2026-08-05T00:00:01.000Z",
        nextRunAt: "2026-08-06T00:00:00.000Z",
        activation: {
          schemaVersion: 1,
          kind: "initial",
          activationOrdinal: 1,
          startedFromVersion: 2,
        },
      },
      {
        schemaVersion: 2,
        scheduleId,
        scheduleVersion: 5,
        action: "activated",
        occurredAt: "2026-08-05T01:00:01.000Z",
        nextRunAt: "2026-08-07T00:00:00.000Z",
        activation: {
          schemaVersion: 1,
          kind: "resume",
          activationOrdinal: 2,
          resumedFromVersion: 4,
          pauseVersion: 4,
          pausedAt: "2026-08-05T00:30:00.000Z",
          pauseCause: "manual",
        },
      },
    ]);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("job-internal");
    expect(serialized).not.toContain("event-internal");
    expect(serialized).not.toContain("history-internal-canary");

    host.listAssistantScheduleHistory.mockResolvedValueOnce({ entries: [] });
    const second = await listHistory(request(
      `/api/assistant/schedules/${scheduleId}/history?limit=10&cursor=${encodeURIComponent(body.nextCursor)}`,
    ), context);
    expect(second.status).toBe(200);
    expect(host.listAssistantScheduleHistory).toHaveBeenLastCalledWith({
      scheduleId,
      limit: 10,
      cursor: "Host_history-1",
    });

    const mismatch = await listHistory(request(
      `/api/assistant/schedules/schedule:other/history?cursor=${encodeURIComponent(body.nextCursor)}`,
    ), { params: Promise.resolve({ scheduleId: "schedule:other" }) });
    expect(mismatch.status).toBe(400);
    expect(mismatch.headers.get("cache-control")).toBe("no-store");

    const callCount = host.listAssistantScheduleHistory.mock.calls.length;
    const emptyCursor = await listHistory(request(
      `/api/assistant/schedules/${scheduleId}/history?cursor=`,
    ), context);
    expect(emptyCursor.status).toBe(400);
    expect(emptyCursor.headers.get("cache-control")).toBe("no-store");
    expect(host.listAssistantScheduleHistory).toHaveBeenCalledTimes(callCount);
  });

  it("returns a fixed no-store 404 before reading missing schedule history", async () => {
    host.getAssistantSchedule.mockResolvedValueOnce({});
    const response = await listHistory(request(
      "/api/assistant/schedules/schedule:missing/history",
    ), {
      params: Promise.resolve({ scheduleId: "schedule:missing" }),
    });
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "예약 업무를 찾을 수 없습니다.",
    });
    expect(host.listAssistantScheduleHistory).not.toHaveBeenCalled();
  });

  it("rejects cross-site list, detail and history before Agent Host", async () => {
    const crossSite = (pathname: string) => new Request(
      `http://127.0.0.1:3100${pathname}`,
      {
        headers: {
          host: "127.0.0.1:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
        },
      },
    );
    const context = { params: Promise.resolve({ scheduleId }) };
    const responses = await Promise.all([
      listSchedules(crossSite("/api/assistant/schedules")),
      getSchedule(crossSite(`/api/assistant/schedules/${scheduleId}`), context),
      listHistory(
        crossSite(`/api/assistant/schedules/${scheduleId}/history`),
        context,
      ),
    ]);
    expect(responses.map((response) => response.status)).toEqual([409, 409, 409]);
    for (const response of responses) {
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(host.listAssistantSchedules).not.toHaveBeenCalled();
    expect(host.getAssistantSchedule).not.toHaveBeenCalled();
    expect(host.listAssistantScheduleHistory).not.toHaveBeenCalled();
  });
});

function request(pathname: string) {
  return new Request(`http://127.0.0.1:3100${pathname}`, {
    headers: {
      host: "127.0.0.1:3100",
      origin: "http://127.0.0.1:3100",
      "sec-fetch-site": "same-origin",
    },
  });
}

function schedule() {
  return {
    schemaVersion: 1 as const,
    scheduleId,
    version: 3,
    displayName: "매일 리서치",
    projectId,
    threadId,
    mode: "work" as const,
    trigger: {
      kind: "daily" as const,
      localTime: "09:00",
      timeZone: "Asia/Seoul",
      dstGapPolicy: "skip" as const,
      dstOverlapPolicy: "earlier" as const,
    },
    state: "active" as const,
    misfirePolicy: "skip" as const,
    overlapPolicy: "skip" as const,
    nextRunAt: "2026-08-06T00:00:00.000Z",
    lastScheduledFor: "2026-08-05T00:00:00.000Z",
    lastDispatchedAt: "2026-08-05T00:00:01.000Z",
    lastEvaluatedFor: "2026-08-05T00:00:00.000Z",
    lastOutcome: "dispatched" as const,
    compositionStatus: "captured" as const,
    compositionSummaryStatus: "available" as const,
    compositionSummary: {
      schemaVersion: 1 as const,
      capturedAt: "2026-08-01T00:00:00.000Z",
      routingPolicy: "balanced" as const,
      assignments: [{
        role: "main",
        agentDisplayName: "Ari Main",
        agentDefinitionRevision: 7,
        ownerKind: "runtime" as const,
        ownerDisplayName: "Codex CLI",
        ownerRevision: 4,
        modelDisplayName: "GPT-5.6 Terra",
        modelProfileRevision: 9,
        reasoningEffort: "medium" as const,
        agentDefinitionId: "agent:internal",
        runtimeProfileId: "runtime:internal",
      }],
    },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:01.000Z",
    request: { blobRef: "request-secret", sha256: "request-secret" },
    composition: { packageDigestSha256: "package-secret" },
    lastJobId: "job-internal",
  };
}

function historyEntry() {
  return {
    schemaVersion: 2 as const,
    scheduleId,
    scheduleVersion: 3,
    action: "dispatched" as const,
    occurredAt: "2026-08-05T00:00:01.000Z",
    scheduledFor: "2026-08-05T00:00:00.000Z",
    nextRunAt: "2026-08-06T00:00:00.000Z",
    jobId: "job-internal",
    eventId: "event-internal",
  };
}

function initialActivationHistoryEntry() {
  return {
    schemaVersion: 2 as const,
    scheduleId,
    scheduleVersion: 3,
    action: "activated" as const,
    occurredAt: "2026-08-05T00:00:01.000Z",
    nextRunAt: "2026-08-06T00:00:00.000Z",
    activation: {
      schemaVersion: 1 as const,
      kind: "initial" as const,
      activationOrdinal: 1 as const,
      startedFromVersion: 2,
      internalCanary: "history-internal-canary-initial",
    },
    jobId: "job-internal",
    eventId: "event-internal",
    internalCanary: "history-internal-canary-top",
  };
}

function resumeActivationHistoryEntry() {
  return {
    schemaVersion: 2 as const,
    scheduleId,
    scheduleVersion: 5,
    action: "activated" as const,
    occurredAt: "2026-08-05T01:00:01.000Z",
    nextRunAt: "2026-08-07T00:00:00.000Z",
    activation: {
      schemaVersion: 1 as const,
      kind: "resume" as const,
      activationOrdinal: 2,
      resumedFromVersion: 4,
      pauseVersion: 4,
      pausedAt: "2026-08-05T00:30:00.000Z",
      pauseCause: "manual" as const,
      internalCanary: "history-internal-canary-resume",
    },
    jobId: "job-internal",
    eventId: "event-internal",
    internalCanary: "history-internal-canary-top",
  };
}
