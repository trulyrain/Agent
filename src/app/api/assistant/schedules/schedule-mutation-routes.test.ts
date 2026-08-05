import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  stageAssistantScheduleRequest: vi.fn(),
  createAssistantSchedule: vi.fn(),
  updateAssistantSchedule: vi.fn(),
  activateAssistantSchedule: vi.fn(),
  pauseAssistantSchedule: vi.fn(),
  archiveAssistantSchedule: vi.fn(),
  replayAssistantScheduleMutation: vi.fn(),
  getAssistantSchedule: vi.fn(),
}));
const runtime = vi.hoisted(() => ({ initialize: vi.fn() }));
const binding = vi.hoisted(() => ({
  captureCombined: vi.fn(),
  captureScope: vi.fn(),
}));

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
  captureAssistantScheduleCompositionAndScope: binding.captureCombined,
  captureAssistantScheduleScopeCommitment: binding.captureScope,
}));

import { StoreConflictError } from "@/server/store";

import { POST as createSchedule } from "./route";
import { PATCH as updateSchedule } from "./[scheduleId]/route";
import { POST as activateSchedule } from "./[scheduleId]/activate/route";
import { POST as archiveSchedule } from "./[scheduleId]/archive/route";
import { POST as pauseSchedule } from "./[scheduleId]/pause/route";

const projectId = "11111111-1111-4111-8111-111111111111";
const threadId = "22222222-2222-4222-8222-222222222222";
const operationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const scheduleId = `schedule:web:${operationId}`;
const instruction = "공식 자료를 조사하고 검증된 보고서를 작성해줘.";

describe("AC-10F-S2 assistant Schedule mutation routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    binding.captureCombined.mockResolvedValue({
      composition: frozenComposition(),
      scopeCommitment: frozenScopeCommitment(),
    });
    binding.captureScope.mockResolvedValue(frozenScopeCommitment());
    host.stageAssistantScheduleRequest.mockImplementation(
      async (bytes: Uint8Array) => ({
        request: {
          blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
          sha256: "a".repeat(64),
          byteCount: bytes.byteLength,
        },
        stageId: "11111111-1111-4111-8111-111111111111",
        expiresAt: "2026-08-05T12:15:00.000Z",
      }),
    );
    host.createAssistantSchedule.mockResolvedValue({
      schedule: schedule({ version: 1, state: "paused" }),
      replayed: false,
    });
    host.updateAssistantSchedule.mockResolvedValue({
      schedule: schedule({ version: 2, state: "paused" }),
      replayed: false,
    });
    host.activateAssistantSchedule.mockResolvedValue({
      schedule: schedule({ version: 2, state: "active" }),
      replayed: false,
    });
    host.pauseAssistantSchedule.mockResolvedValue({
      schedule: schedule({ version: 3, state: "paused" }),
      replayed: false,
    });
    host.archiveAssistantSchedule.mockResolvedValue({
      schedule: schedule({ version: 4, state: "archived" }),
      replayed: false,
    });
    host.replayAssistantScheduleMutation.mockResolvedValue({ found: false });
    host.getAssistantSchedule.mockResolvedValue({
      schedule: schedule({ version: 1, state: "paused" }),
    });
  });

  it("creates a paused Schedule with deterministic IDs and write-only instruction staging", async () => {
    host.getAssistantSchedule
      .mockResolvedValueOnce({ schedule: undefined })
      .mockResolvedValue({ schedule: schedule({ version: 1, state: "paused" }) });
    const response = await createSchedule(jsonRequest(
      "/api/assistant/schedules",
      "POST",
      createBody(),
    ));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(binding.captureCombined).toHaveBeenCalledWith({
      operationId,
      projectId,
      threadId,
      specialistRoles: ["researcher"],
    });
    expect(host.stageAssistantScheduleRequest).toHaveBeenCalledOnce();
    const stagedBytes = host.stageAssistantScheduleRequest
      .mock.calls[0]![0] as Uint8Array;
    expect([...stagedBytes].every((value) => value === 0)).toBe(true);
    expect(host.createAssistantSchedule).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey:
          `assistant-schedule-create:web:${operationId}`,
        operationIntentHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
        scheduleId,
        projectId,
        threadId,
        request: expect.objectContaining({ byteCount: expect.any(Number) }),
        requestStageId: "11111111-1111-4111-8111-111111111111",
        composition: frozenComposition(),
        scopeCommitment: frozenScopeCommitment(),
      }),
    );
    const rpc = JSON.stringify(host.createAssistantSchedule.mock.calls[0]![0]);
    expect(rpc).not.toContain(instruction);
    const text = JSON.stringify(await response.json());
    expect(text).not.toContain(instruction);
    expect(text).not.toContain("blobRef");
    expect(text).not.toContain("provider:private");
  });

  it("replays create before composition recapture or staging", async () => {
    host.getAssistantSchedule
      .mockResolvedValueOnce({ schedule: undefined })
      .mockResolvedValue({ schedule: schedule({ version: 1, state: "paused" }) });
    await createSchedule(jsonRequest(
      "/api/assistant/schedules",
      "POST",
      createBody(),
    ));
    const firstCreate = host.createAssistantSchedule.mock.calls[0]![0];
    host.replayAssistantScheduleMutation.mockResolvedValueOnce({
      found: true,
      schedule: schedule({ version: 1, state: "paused" }),
      replayed: true,
    });
    host.getAssistantSchedule.mockResolvedValueOnce({
      schedule: schedule({ version: 3, state: "archived" }),
    });
    const replayed = await createSchedule(jsonRequest(
      "/api/assistant/schedules",
      "POST",
      createBody(),
    ));
    expect(host.replayAssistantScheduleMutation).toHaveBeenLastCalledWith({
      action: "created",
      idempotencyKey: firstCreate.idempotencyKey,
      scheduleId: firstCreate.scheduleId,
      operationIntentHash: firstCreate.operationIntentHash,
    });
    expect(host.createAssistantSchedule).toHaveBeenCalledOnce();
    expect(binding.captureCombined).toHaveBeenCalledOnce();
    expect(host.stageAssistantScheduleRequest).toHaveBeenCalledOnce();
    expect(await replayed.json()).toMatchObject({
      replayed: true,
      schedule: { version: 3, state: "archived" },
    });
  });

  it("closes the concurrent create replay race before returning a conflict", async () => {
    host.replayAssistantScheduleMutation
      .mockResolvedValueOnce({ found: false })
      .mockResolvedValueOnce({
        found: true,
        schedule: schedule({ version: 1, state: "paused" }),
        replayed: true,
      });
    host.getAssistantSchedule
      .mockResolvedValueOnce({
        schedule: schedule({ version: 1, state: "paused" }),
      })
      .mockResolvedValueOnce({
        schedule: schedule({ version: 2, state: "active" }),
      });
    const response = await createSchedule(jsonRequest(
      "/api/assistant/schedules",
      "POST",
      createBody(),
    ));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      replayed: true,
      schedule: { version: 2, state: "active" },
    });
    expect(host.replayAssistantScheduleMutation).toHaveBeenCalledTimes(2);
    expect(binding.captureCombined).not.toHaveBeenCalled();
    expect(host.stageAssistantScheduleRequest).not.toHaveBeenCalled();
    expect(host.createAssistantSchedule).not.toHaveBeenCalled();
  });

  it("updates without reading or staging the existing instruction", async () => {
    const response = await updateSchedule(jsonRequest(
      `/api/assistant/schedules/${scheduleId}`,
      "PATCH",
      {
        operationId,
        expectedVersion: 1,
        displayName: "변경된 이름",
      },
    ), context());
    expect(response.status).toBe(200);
    expect(host.stageAssistantScheduleRequest).not.toHaveBeenCalled();
    expect(binding.captureCombined).not.toHaveBeenCalled();
    expect(host.updateAssistantSchedule).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: `assistant-schedule-update:web:${operationId}`,
      operationIntentHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
      scheduleId,
      expectedVersion: 1,
      displayName: "변경된 이름",
      misfirePolicy: "skip",
    }));
  });

  it("stages replacement text and refreshes only server-resolved bindings", async () => {
    const replacement = "새로운 예약 지시문";
    const response = await updateSchedule(jsonRequest(
      `/api/assistant/schedules/${scheduleId}`,
      "PATCH",
      {
        operationId,
        expectedVersion: 1,
        instruction: replacement,
        bindingUpdate: {
          mode: "refresh",
          specialistRoles: ["analyst", "researcher"],
        },
      },
    ), context());
    expect(response.status).toBe(200);
    expect(binding.captureCombined).toHaveBeenCalledWith({
      operationId,
      projectId,
      threadId,
      specialistRoles: ["researcher", "analyst"],
    });
    expect(host.updateAssistantSchedule).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ blobRef: expect.any(String) }),
        requestStageId: "11111111-1111-4111-8111-111111111111",
        composition: frozenComposition(),
        scopeCommitment: frozenScopeCommitment(),
      }),
    );
    expect(JSON.stringify(host.updateAssistantSchedule.mock.calls[0]![0]))
      .not.toContain(replacement);
    const responseText = JSON.stringify(await response.json());
    expect(responseText).not.toContain(replacement);
    expect(responseText).not.toContain("provider:private");
    expect(responseText).not.toContain("private-blob");
    expect(responseText).not.toContain("private-hash");
  });

  it("refreshes composition alone without staging and keeps the response compact", async () => {
    const response = await updateSchedule(jsonRequest(
      `/api/assistant/schedules/${scheduleId}`,
      "PATCH",
      {
        operationId,
        expectedVersion: 1,
        bindingUpdate: {
          mode: "refresh",
          specialistRoles: ["analyst", "researcher"],
        },
      },
    ), context());

    expect(response.status).toBe(200);
    expect(binding.captureCombined).toHaveBeenCalledWith({
      operationId,
      projectId,
      threadId,
      specialistRoles: ["researcher", "analyst"],
    });
    expect(host.stageAssistantScheduleRequest).not.toHaveBeenCalled();
    expect(host.updateAssistantSchedule).toHaveBeenCalledWith(
      expect.objectContaining({
        composition: frozenComposition(),
        scopeCommitment: frozenScopeCommitment(),
      }),
    );
    expect(host.updateAssistantSchedule.mock.calls[0]![0])
      .not.toHaveProperty("request");
    expect(host.updateAssistantSchedule.mock.calls[0]![0])
      .not.toHaveProperty("requestStageId");
    const responseText = JSON.stringify(await response.json());
    expect(responseText).not.toContain("provider:private");
    expect(responseText).not.toContain("private-blob");
    expect(responseText).not.toContain("private-hash");
  });

  it("rejects active refresh before capture, staging or update", async () => {
    host.getAssistantSchedule.mockResolvedValueOnce({
      schedule: schedule({ version: 1, state: "active" }),
    });

    const response = await updateSchedule(jsonRequest(
      `/api/assistant/schedules/${scheduleId}`,
      "PATCH",
      {
        operationId,
        expectedVersion: 1,
        bindingUpdate: {
          mode: "refresh",
          specialistRoles: ["researcher"],
        },
      },
    ), context());

    expect(response.status).toBe(409);
    expect(host.replayAssistantScheduleMutation).toHaveBeenCalledTimes(2);
    expect(binding.captureCombined).not.toHaveBeenCalled();
    expect(host.stageAssistantScheduleRequest).not.toHaveBeenCalled();
    expect(host.updateAssistantSchedule).not.toHaveBeenCalled();
  });

  it("does not stage replacement text when refreshed binding capture fails", async () => {
    const replacement = "capture 실패 시 저장되지 않을 원문";
    binding.captureCombined.mockRejectedValueOnce(
      new StoreConflictError("예약 업무 Agent 구성을 고정할 수 없습니다."),
    );

    const response = await updateSchedule(jsonRequest(
      `/api/assistant/schedules/${scheduleId}`,
      "PATCH",
      {
        operationId,
        expectedVersion: 1,
        instruction: replacement,
        bindingUpdate: {
          mode: "refresh",
          specialistRoles: ["researcher"],
        },
      },
    ), context());

    expect(response.status).toBe(409);
    expect(binding.captureCombined).toHaveBeenCalledOnce();
    expect(host.stageAssistantScheduleRequest).not.toHaveBeenCalled();
    expect(host.updateAssistantSchedule).not.toHaveBeenCalled();
    expect(JSON.stringify(await response.json())).not.toContain(replacement);
  });

  it("replays an update before Registry capture and rejects a stale miss before staging", async () => {
    host.replayAssistantScheduleMutation.mockResolvedValueOnce({
      found: true,
      schedule: schedule({ version: 2, state: "paused" }),
      replayed: true,
    });
    host.getAssistantSchedule.mockResolvedValueOnce({
      schedule: schedule({ version: 4, state: "archived" }),
    });
    const replayed = await updateSchedule(jsonRequest(
      `/api/assistant/schedules/${scheduleId}`,
      "PATCH",
      {
        operationId,
        expectedVersion: 1,
        instruction: "재시도 원문",
        bindingUpdate: {
          mode: "refresh",
          specialistRoles: ["researcher"],
        },
      },
    ), context());
    expect(await replayed.json()).toMatchObject({
      replayed: true,
      schedule: { version: 4, state: "archived" },
    });
    expect(binding.captureCombined).not.toHaveBeenCalled();
    expect(host.stageAssistantScheduleRequest).not.toHaveBeenCalled();
    expect(host.updateAssistantSchedule).not.toHaveBeenCalled();

    host.replayAssistantScheduleMutation.mockResolvedValueOnce({ found: false });
    host.getAssistantSchedule.mockResolvedValueOnce({
      schedule: schedule({ version: 2, state: "paused" }),
    });
    const stale = await updateSchedule(jsonRequest(
      `/api/assistant/schedules/${scheduleId}`,
      "PATCH",
      {
        operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        expectedVersion: 1,
        instruction: "stale 원문",
      },
    ), context());
    expect(stale.status).toBe(409);
    expect(host.stageAssistantScheduleRequest).not.toHaveBeenCalled();
    expect(host.updateAssistantSchedule).not.toHaveBeenCalled();
  });

  it("closes the concurrent update replay race before returning a conflict", async () => {
    host.replayAssistantScheduleMutation
      .mockResolvedValueOnce({ found: false })
      .mockResolvedValueOnce({
        found: true,
        schedule: schedule({ version: 2, state: "paused" }),
        replayed: true,
      });
    host.getAssistantSchedule
      .mockResolvedValueOnce({
        schedule: schedule({ version: 2, state: "paused" }),
      })
      .mockResolvedValueOnce({
        schedule: schedule({ version: 3, state: "active" }),
      });
    const response = await updateSchedule(jsonRequest(
      `/api/assistant/schedules/${scheduleId}`,
      "PATCH",
      {
        operationId,
        expectedVersion: 1,
        instruction: "동시 재시도 원문",
        bindingUpdate: {
          mode: "refresh",
          specialistRoles: ["researcher"],
        },
      },
    ), context());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      replayed: true,
      schedule: { version: 3, state: "active" },
    });
    expect(host.replayAssistantScheduleMutation).toHaveBeenCalledTimes(2);
    expect(binding.captureCombined).not.toHaveBeenCalled();
    expect(host.stageAssistantScheduleRequest).not.toHaveBeenCalled();
    expect(host.updateAssistantSchedule).not.toHaveBeenCalled();
  });

  it("maps activate, pause and archive to action-scoped Host idempotency", async () => {
    const routes = [
      ["activate", activateSchedule, host.activateAssistantSchedule],
      ["pause", pauseSchedule, host.pauseAssistantSchedule],
      ["archive", archiveSchedule, host.archiveAssistantSchedule],
    ] as const;
    for (const [action, route, method] of routes) {
      const response = await route(jsonRequest(
        `/api/assistant/schedules/${scheduleId}/${action}`,
        "POST",
        { operationId, expectedVersion: 1 },
      ), context());
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(method).toHaveBeenCalledWith({
        idempotencyKey: `assistant-schedule-${action}:web:${operationId}`,
        scheduleId,
        expectedVersion: 1,
        ...(action === "activate"
          ? { scopeCommitment: frozenScopeCommitment() }
          : {}),
      });
    }
  });

  it("replays activate before reading the current Schedule or recapturing scope", async () => {
    host.replayAssistantScheduleMutation.mockResolvedValueOnce({
      found: true,
      schedule: schedule({ version: 2, state: "active" }),
      replayed: true,
    });
    host.getAssistantSchedule.mockResolvedValueOnce({
      schedule: schedule({ version: 4, state: "archived" }),
    });

    const response = await activateSchedule(jsonRequest(
      `/api/assistant/schedules/${scheduleId}/activate`,
      "POST",
      { operationId, expectedVersion: 1 },
    ), context());

    expect(response.status).toBe(200);
    expect(host.replayAssistantScheduleMutation).toHaveBeenCalledWith({
      action: "activated",
      idempotencyKey: `assistant-schedule-activate:web:${operationId}`,
      scheduleId,
      expectedVersion: 1,
    });
    expect(binding.captureScope).not.toHaveBeenCalled();
    expect(host.activateAssistantSchedule).not.toHaveBeenCalled();
    expect(host.getAssistantSchedule).toHaveBeenCalledOnce();
    expect(await response.json()).toMatchObject({
      replayed: true,
      schedule: { version: 4, state: "archived" },
    });
  });

  it("returns the authoritative current aggregate after a lost-response replay", async () => {
    host.pauseAssistantSchedule.mockResolvedValueOnce({
      schedule: schedule({ version: 2, state: "paused" }),
      replayed: true,
    });
    host.getAssistantSchedule.mockResolvedValueOnce({
      schedule: schedule({ version: 4, state: "archived" }),
    });
    const response = await pauseSchedule(jsonRequest(
      `/api/assistant/schedules/${scheduleId}/pause`,
      "POST",
      { operationId, expectedVersion: 1 },
    ), context());
    expect(await response.json()).toMatchObject({
      replayed: true,
      schedule: { version: 4, state: "archived" },
    });
  });

  it("rejects cross-site writes before parsing, composition or Host staging", async () => {
    const response = await createSchedule(new Request(
      "http://127.0.0.1:3100/api/assistant/schedules",
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify(createBody()),
      },
    ));
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(binding.captureCombined).not.toHaveBeenCalled();
    expect(host.stageAssistantScheduleRequest).not.toHaveBeenCalled();
    expect(host.createAssistantSchedule).not.toHaveBeenCalled();
  });

  it("strictly rejects caller-controlled binding, timestamps and blank instructions", async () => {
    for (const body of [
      { ...createBody(), requestedAt: "2026-08-05T00:00:00.000Z" },
      { ...createBody(), providerConnectionId: "provider:forged" },
      { ...createBody(), composition: frozenComposition() },
      { ...createBody(), instruction: "   \n" },
    ]) {
      const response = await createSchedule(jsonRequest(
        "/api/assistant/schedules",
        "POST",
        body,
      ));
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(host.stageAssistantScheduleRequest).not.toHaveBeenCalled();
    expect(host.createAssistantSchedule).not.toHaveBeenCalled();
  });

  it("rejects caller-controlled activation timing and provenance before any Host call", async () => {
    const injectedValues = [
      { timestamp: "2026-08-05T00:00:00.000Z" },
      { occurredAt: "2026-08-05T00:00:00.000Z" },
      { nextRunAt: "2099-01-01T00:00:00.000Z" },
      {
        activation: {
          schemaVersion: 1,
          kind: "initial",
          activationOrdinal: 1,
          startedFromVersion: 1,
        },
      },
      {
        provenance: {
          kind: "resume",
          pauseVersion: 1,
        },
      },
    ];

    for (const injected of injectedValues) {
      const response = await activateSchedule(jsonRequest(
        `/api/assistant/schedules/${scheduleId}/activate`,
        "POST",
        { operationId, expectedVersion: 1, ...injected },
      ), context());
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }

    for (const method of Object.values(host)) {
      expect(method).not.toHaveBeenCalled();
    }
    expect(binding.captureScope).not.toHaveBeenCalled();
  });

  it("rejects mutation query parameters before Host work", async () => {
    const response = await createSchedule(jsonRequest(
      "/api/assistant/schedules?activate=true",
      "POST",
      createBody(),
    ));
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(binding.captureCombined).not.toHaveBeenCalled();
    expect(host.stageAssistantScheduleRequest).not.toHaveBeenCalled();
  });

  it("rejects unsupported, encoded, declared-oversized and streamed-oversized bodies", async () => {
    const endpoint =
      `http://127.0.0.1:3100/api/assistant/schedules/${scheduleId}/pause`;
    const baseHeaders = sameOriginHeaders();
    const requests = [
      new Request(endpoint, {
        method: "POST",
        headers: { ...baseHeaders, "content-type": "text/plain" },
        body: JSON.stringify({ operationId, expectedVersion: 1 }),
      }),
      new Request(endpoint, {
        method: "POST",
        headers: {
          ...baseHeaders,
          "content-type": "application/json",
          "content-encoding": "identity",
        },
        body: JSON.stringify({ operationId, expectedVersion: 1 }),
      }),
      new Request(endpoint, {
        method: "POST",
        headers: {
          ...baseHeaders,
          "content-type": "application/json",
          "content-length": String(16 * 1024 + 1),
        },
        body: JSON.stringify({ operationId, expectedVersion: 1 }),
      }),
      new Request(endpoint, {
        method: "POST",
        headers: { ...baseHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          operationId,
          expectedVersion: 1,
          padding: "x".repeat(16 * 1024),
        }),
      }),
    ];
    for (const candidate of requests) {
      const response = await pauseSchedule(candidate, context());
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(host.pauseAssistantSchedule).not.toHaveBeenCalled();
  });

  it("keeps Host conflicts no-store and does not invent a success", async () => {
    host.archiveAssistantSchedule.mockRejectedValueOnce(
      new StoreConflictError("예약 업무 상태가 변경되었습니다."),
    );
    const response = await archiveSchedule(jsonRequest(
      `/api/assistant/schedules/${scheduleId}/archive`,
      "POST",
      { operationId, expectedVersion: 1 },
    ), context());
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

function jsonRequest(pathname: string, method: "POST" | "PATCH", body: unknown) {
  return new Request(`http://127.0.0.1:3100${pathname}`, {
    method,
    headers: { ...sameOriginHeaders(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function sameOriginHeaders() {
  return {
    host: "127.0.0.1:3100",
    origin: "http://127.0.0.1:3100",
    "sec-fetch-site": "same-origin",
  };
}

function context() {
  return { params: Promise.resolve({ scheduleId }) };
}

function createBody() {
  return {
    operationId,
    displayName: "매일 리서치",
    projectId,
    threadId,
    instruction,
    trigger: {
      kind: "daily",
      localTime: "09:00",
      timeZone: "Asia/Seoul",
      dstGapPolicy: "skip",
      dstOverlapPolicy: "earlier",
    },
    misfirePolicy: "skip",
    specialistRoles: ["researcher"],
  };
}

function schedule(input: { version: number; state: "paused" | "active" | "archived" }) {
  return {
    schemaVersion: 1 as const,
    scheduleId,
    version: input.version,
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
    state: input.state,
    misfirePolicy: "skip" as const,
    overlapPolicy: "skip" as const,
    ...(input.state === "active"
      ? { nextRunAt: "2026-08-06T00:00:00.000Z" }
      : {}),
    compositionStatus: "captured" as const,
    createdAt: "2026-08-05T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
    request: { blobRef: "private-blob", sha256: "private-hash" },
    composition: { providerConnectionId: "provider:private" },
  };
}

function frozenComposition() {
  return {
    schemaVersion: 1 as const,
    snapshotId: "snapshot:schedule:test",
    policySnapshotHash: "b".repeat(64),
    routingPolicy: "balanced" as const,
    assignments: [],
    capturedAt: "2026-08-05T00:00:00.000Z",
  };
}

function frozenScopeCommitment() {
  return {
    project: {
      version: 0,
      eligibilityHash: "c".repeat(64),
    },
    thread: {
      version: 0,
      eligibilityHash: "d".repeat(64),
      projectId,
    },
  };
}
