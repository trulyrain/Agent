import { beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  listRuns: vi.fn(),
  getRun: vi.fn(),
  listRunTasks: vi.fn(),
  listRunEvents: vi.fn(),
  startApprovedRun: vi.fn(),
  rejectRun: vi.fn(),
}));
const host = vi.hoisted(() => ({ authorizeRemoteOperation: vi.fn() }));

vi.mock("@/server/runtime", () => ({
  ariRuntime: {
    initialize: runtimeMock.initialize,
    store: {
      listRuns: runtimeMock.listRuns,
      getRun: runtimeMock.getRun,
      listRunTasks: runtimeMock.listRunTasks,
      listRunEvents: runtimeMock.listRunEvents,
    },
    startApprovedRun: runtimeMock.startApprovedRun,
    rejectRun: runtimeMock.rejectRun,
  },
}));
vi.mock("@/server/agent-host/client", () => ({
  requireAgentHostClient: () => host,
}));

import { GET as getInbox } from "./inbox/route";
import { GET as getRuns } from "./runs/route";
import { GET as getRun } from "./runs/[runId]/route";
import { GET as getArtifacts } from "./runs/[runId]/artifacts/route";
import { POST as resolveApproval } from "./runs/[runId]/approval/route";
import { resetRemoteRateLimitsForTest } from "@/server/remote-rate-limit";

const RUN_ID = "40000000-0000-4000-8000-000000000001";
const TOKEN = Buffer.alloc(32, 0x11).toString("base64url");
const CSRF = Buffer.alloc(32, 0x22).toString("base64url");

describe("AC-07C2 authenticated remote projection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRemoteRateLimitsForTest();
    const run = workRun();
    runtimeMock.listRuns.mockResolvedValue([run]);
    runtimeMock.getRun.mockResolvedValue(run);
    runtimeMock.listRunTasks.mockResolvedValue([runTask()]);
    runtimeMock.listRunEvents.mockResolvedValue([runEvent()]);
    runtimeMock.startApprovedRun.mockResolvedValue({
      ...run,
      status: "queued",
    });
    runtimeMock.rejectRun.mockResolvedValue({
      ...run,
      status: "cancelled",
    });
    host.authorizeRemoteOperation.mockImplementation(
      async ({ operation }: { operation: string }) => ({
        decision: {
          allowed: true,
          operation,
          capability:
            operation === "inbox.read"
              ? "inbox:read"
              : operation === "artifacts.read"
                ? "artifacts:read"
                : operation === "approval.r1.resolve"
                  ? "approval:r1"
                  : "runs:read",
          risk: operation === "approval.r1.resolve" ? "R1" : "R0",
          deviceId: "10000000-0000-4000-8000-000000000001",
          sessionId: "20000000-0000-4000-8000-000000000001",
        },
      }),
    );
  });

  it("rejects an unauthenticated read before Host or store access", async () => {
    const response = await getInbox(request("/api/remote/inbox", false));
    expect(response.status).toBe(409);
    expect(host.authorizeRemoteOperation).not.toHaveBeenCalled();
    expect(runtimeMock.listRuns).not.toHaveBeenCalled();
  });

  it("fails closed without exposing Host authorization reasons", async () => {
    host.authorizeRemoteOperation.mockResolvedValueOnce({
      decision: {
        allowed: false,
        operation: "runs.read",
        reason: "capability_missing",
      },
    });

    const response = await getRuns(request("/api/remote/runs"));
    const responseText = await response.text();

    expect(response.status).toBe(409);
    expect(responseText).toContain("요청한 작업 권한이 없습니다");
    expect(responseText).not.toContain("capability_missing");
    expect(runtimeMock.listRuns).not.toHaveBeenCalled();
  });

  it("returns bounded Inbox, Run detail and artifact metadata only", async () => {
    const inbox = await getInbox(request("/api/remote/inbox"));
    expect(inbox.status).toBe(200);
    expect(inbox.headers.get("cache-control")).toBe("no-store");
    const inboxText = await inbox.text();
    expect(inboxText).toContain("awaiting_approval");
    expect(inboxText).not.toContain("executionSnapshot");
    expect(inboxText).not.toContain("private-metadata");

    const runs = await getRuns(request("/api/remote/runs?limit=10"));
    expect((await runs.json()).remoteRuns.runs).toHaveLength(1);

    const detail = await getRun(request(`/api/remote/runs/${RUN_ID}`), {
      params: Promise.resolve({ runId: RUN_ID }),
    });
    const detailBody = await detail.json();
    expect(detailBody.remoteRun).toMatchObject({
      runId: RUN_ID,
      tasks: [{ taskId: "task-1", status: "completed" }],
      events: [{ type: "task.updated" }],
    });
    expect(JSON.stringify(detailBody)).not.toContain("provider-secret");
    expect(JSON.stringify(detailBody)).not.toContain("private-run-result");
    expect(JSON.stringify(detailBody)).not.toContain("private-run-error");

    const artifacts = await getArtifacts(
      request(`/api/remote/runs/${RUN_ID}/artifacts`),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    const artifactText = await artifacts.text();
    expect(artifactText).toContain("reports/result.md");
    expect(artifactText).toContain("contentSha256");
    expect(artifactText).not.toContain("raw-private-content");
  });

  it("requires exact Origin, CSRF and confirmation before an R1 decision", async () => {
    const denied = await resolveApproval(
      request(`/api/remote/runs/${RUN_ID}/approval`, true, {
        method: "POST",
        body: {
          approved: true,
          confirmation: "resolve-r1-work-plan",
        },
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(denied.status).toBe(409);
    expect(host.authorizeRemoteOperation).not.toHaveBeenCalled();
    expect(runtimeMock.startApprovedRun).not.toHaveBeenCalled();

    const approved = await resolveApproval(
      request(`/api/remote/runs/${RUN_ID}/approval`, true, {
        method: "POST",
        csrf: true,
        body: {
          approved: true,
          feedback: "계획을 승인합니다.",
          confirmation: "resolve-r1-work-plan",
        },
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(approved.status).toBe(202);
    expect(host.authorizeRemoteOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "approval.r1.resolve",
        transportClass: "loopback",
        originVerified: true,
      }),
    );
    expect(runtimeMock.startApprovedRun).toHaveBeenCalledWith(
      RUN_ID,
      "계획을 승인합니다.",
    );
  });
});

function request(
  pathname: string,
  authenticated = true,
  input: { method?: string; body?: unknown; csrf?: boolean } = {},
) {
  return new Request(`http://localhost:3100${pathname}`, {
    method: input.method ?? "GET",
    headers: {
      host: "localhost:3100",
      origin: "http://localhost:3100",
      "sec-fetch-site": "same-origin",
      ...(authenticated
        ? {
            cookie: `ari_remote_session=${TOKEN}${
              input.csrf ? `; ari_remote_csrf=${CSRF}` : ""
            }`,
          }
        : {}),
      ...(input.csrf ? { "x-ari-csrf": CSRF } : {}),
      ...(input.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
}

function workRun() {
  return {
    id: RUN_ID,
    projectId: "project-1",
    threadId: "thread-1",
    mode: "work",
    sensitivity: "internal",
    objective: "원격 승인 테스트",
    status: "awaiting_approval",
    plan: {
      summary: "검증된 계획",
      tasks: [
        {
          id: "task-1",
          title: "결과 작성",
          description: "보고서를 작성합니다.",
          role: "coder",
          dependsOn: [],
        },
      ],
    },
    approvalRequired: true,
    result: "private-run-result",
    error: "private-run-error",
    executionSnapshot: { private: "provider-secret" },
    metadata: { hidden: "private-metadata" },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:01:00.000Z",
  };
}

function runTask() {
  return {
    id: "task-1",
    runId: RUN_ID,
    title: "결과 작성",
    description: "보고서를 작성합니다.",
    role: "coder",
    dependsOn: [],
    status: "completed",
    attempt: 1,
    provider: "provider-secret",
    model: "model-secret",
    metadata: {
      worktreeResult: {
        attemptId: "attempt-1",
        branchName: "ari/attempt-1",
        baseSha: "a".repeat(40),
        commitSha: "b".repeat(40),
        artifacts: [
          {
            artifactId: "artifact-1",
            path: "reports/result.md",
            contentSha256: "c".repeat(64),
            byteCount: 128,
            mediaType: "text/markdown",
            content: "raw-private-content",
          },
        ],
      },
    },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:01:00.000Z",
  };
}

function runEvent() {
  return {
    id: "event-1",
    runId: RUN_ID,
    taskId: "task-1",
    type: "task.updated",
    label: "완료",
    message: "결과 작성 완료",
    data: { hidden: "provider-secret" },
    createdAt: "2026-08-01T00:01:00.000Z",
  };
}
