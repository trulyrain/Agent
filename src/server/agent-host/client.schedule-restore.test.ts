import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AgentHostDatabase } from "@/agent-host/database";
import {
  AGENT_HOST_PROTOCOL_VERSION,
  type RpcMethod,
} from "@/agent-host/protocol";
import { AssistantScheduleJournal } from
  "@/agent-host/schedules/assistant-schedule-journal";
import { AgentHostServer } from "@/agent-host/server";

import { AgentHostClient } from "./client";

const TOKEN = "unit-test-agent-host-token-that-is-not-a-secret";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const THREAD_ID = "22222222-2222-4222-8222-222222222222";
const OPERATION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SCHEDULE_ID = `schedule:web:${OPERATION_ID}`;

describe("AgentHostClient archived Schedule restore helper", () => {
  it("sends strict restore and replay RPCs with exact idempotency", async () => {
    const requests: CapturedRpcRequest[] = [];
    const restored = schedule();
    const client = createClient(fakeRpcFetch(requests, (request) =>
      request.method === "assistant.schedule.replay"
        ? { found: true, schedule: restored, replayed: true }
        : { schedule: restored, replayed: false }));
    const params = {
      idempotencyKey: `assistant-schedule-restore:web:${OPERATION_ID}`,
      scheduleId: SCHEDULE_ID,
      expectedVersion: 4,
      scopeCommitment: scopeCommitment(),
    };

    await expect(client.restoreAssistantSchedule(params)).resolves
      .toMatchObject({ schedule: { state: "paused", version: 5 } });
    await expect(client.replayAssistantScheduleMutation({
      action: "restored",
      idempotencyKey: params.idempotencyKey,
      scheduleId: SCHEDULE_ID,
      expectedVersion: 4,
    })).resolves.toMatchObject({ found: true, replayed: true });

    expect(requests.map((request) => request.method)).toEqual([
      "assistant.schedule.restore",
      "assistant.schedule.replay",
    ]);
    expect(requests[0]).toMatchObject({
      params,
      idempotencyKey: params.idempotencyKey,
    });
    expect(requests[1]).toMatchObject({
      params: {
        action: "restored",
        idempotencyKey: params.idempotencyKey,
        scheduleId: SCHEDULE_ID,
        expectedVersion: 4,
      },
      idempotencyKey: params.idempotencyKey,
    });
  });

  it("rejects Host-owned timestamps, unknown fields and missing scope before fetch", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const client = createClient(fetchImpl);
    const base = {
      idempotencyKey: `assistant-schedule-restore:web:${OPERATION_ID}`,
      scheduleId: SCHEDULE_ID,
      expectedVersion: 4,
      scopeCommitment: scopeCommitment(),
    };

    await expect(client.restoreAssistantSchedule({
      ...base,
      timestamp: "2026-08-06T00:00:00.000Z",
    } as never)).rejects.toMatchObject({
      code: "invalid_request",
      status: 400,
    });
    await expect(client.restoreAssistantSchedule({
      ...base,
      eligibilityHash: "c".repeat(64),
    } as never)).rejects.toMatchObject({
      code: "invalid_request",
      status: 400,
    });
    const { scopeCommitment: _scopeCommitment, ...withoutScope } = base;
    await expect(client.restoreAssistantSchedule(withoutScope as never))
      .rejects.toMatchObject({ code: "invalid_request", status: 400 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("round-trips archived to paused through a real Agent Host server", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ari-restore-client-"));
    const database = new AgentHostDatabase(path.join(root, "host.sqlite"));
    const journal = new AssistantScheduleJournal(database);
    const token = "r".repeat(48);
    const server = new AgentHostServer({
      database,
      token,
      hostId: "host-schedule-restore-client",
      port: 0,
    });
    try {
      journal.create({
        idempotencyKey: "schedule:create:restore-client",
        scheduleId: SCHEDULE_ID,
        displayName: "매일 리서치",
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
        request: {
          blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
          sha256: "a".repeat(64),
          byteCount: 32,
        },
        scopeCommitment: scopeCommitment(0, 0),
        trigger: {
          kind: "daily",
          localTime: "09:00",
          timeZone: "Asia/Seoul",
          dstGapPolicy: "skip",
          dstOverlapPolicy: "earlier",
        },
        misfirePolicy: "skip",
        timestamp: "2026-08-05T00:00:00.000Z",
      });
      journal.archive({
        idempotencyKey: "schedule:archive:restore-client",
        scheduleId: SCHEDULE_ID,
        expectedVersion: 1,
        timestamp: "2026-08-05T01:00:00.000Z",
      });
      await server.start();
      const client = new AgentHostClient({ baseUrl: server.url, token });
      const params = {
        idempotencyKey: `assistant-schedule-restore:web:${OPERATION_ID}`,
        scheduleId: SCHEDULE_ID,
        expectedVersion: 2,
        scopeCommitment: scopeCommitment(0, 0),
      };

      await expect(client.restoreAssistantSchedule(params)).resolves
        .toMatchObject({
          replayed: false,
          schedule: {
            version: 3,
            state: "paused",
            compositionStatus: "missing",
          },
        });
      await expect(client.restoreAssistantSchedule(params)).resolves
        .toMatchObject({
          replayed: true,
          schedule: { version: 3, state: "paused" },
        });
      const current = await client.getAssistantSchedule(SCHEDULE_ID);
      expect(current.schedule).toMatchObject({
        version: 3,
        state: "paused",
      });
      expect(current.schedule).not.toHaveProperty("nextRunAt");
    } finally {
      await server.close().catch(() => undefined);
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

interface CapturedRpcRequest {
  protocolVersion: number;
  requestId: string;
  method: RpcMethod;
  params: unknown;
  idempotencyKey?: string;
}

function createClient(fetchImpl: typeof fetch) {
  return new AgentHostClient({
    baseUrl: "http://127.0.0.1:4319",
    token: TOKEN,
    fetchImpl,
  });
}

function fakeRpcFetch(
  requests: CapturedRpcRequest[],
  result: (request: CapturedRpcRequest) => unknown,
): typeof fetch {
  return vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as CapturedRpcRequest;
    requests.push(request);
    return new Response(JSON.stringify({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: request.requestId,
      ok: true,
      result: result(request),
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

function scopeCommitment(projectVersion = 8, threadVersion = 9) {
  return {
    project: { version: projectVersion, eligibilityHash: "a".repeat(64) },
    thread: {
      version: threadVersion,
      eligibilityHash: "b".repeat(64),
      projectId: PROJECT_ID,
    },
  };
}

function schedule() {
  return {
    schemaVersion: 1,
    scheduleId: SCHEDULE_ID,
    version: 5,
    displayName: "매일 리서치",
    projectId: PROJECT_ID,
    threadId: THREAD_ID,
    mode: "work",
    trigger: {
      kind: "daily",
      localTime: "09:00",
      timeZone: "Asia/Seoul",
      dstGapPolicy: "skip",
      dstOverlapPolicy: "earlier",
    },
    state: "paused",
    misfirePolicy: "skip",
    overlapPolicy: "skip",
    compositionStatus: "captured",
    compositionSummaryStatus: "legacy",
    createdAt: "2026-08-05T00:00:00.000Z",
    updatedAt: "2026-08-06T00:00:00.000Z",
  };
}
