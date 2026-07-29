import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  getRun: vi.fn(),
  orchestrationSnapshot: vi.fn(),
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: {
    initialize: mocks.initialize,
    store: { getRun: mocks.getRun },
  },
}));

vi.mock("@/server/agent-host/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/agent-host/client")>();
  return {
    ...actual,
    requireAgentHostClient: () => ({
      orchestrationSnapshot: mocks.orchestrationSnapshot,
    }),
  };
});

import { GET } from "./route";

const NOW = "2026-07-25T12:00:00.000Z";

describe("GET /api/runs/:runId/orchestration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
    mocks.getRun.mockResolvedValue({
      id: "run-one",
      projectId: "project-one",
      threadId: "thread-one",
    });
    mocks.orchestrationSnapshot.mockResolvedValue({
      run: {
        run_id: "run-one",
        project_id: "project-one",
        thread_id: "thread-one",
        parent_run_id: null,
        revision_number: 1,
        state: "completed",
        current_plan_revision: 1,
        budget_limit_microusd: null,
        budget_reserved_microusd: 0,
        budget_settled_microusd: 0,
        created_at: NOW,
        updated_at: NOW,
        terminal_at: NOW,
        request_hash: "must-not-leak",
      },
      tasks: [],
      attempts: [],
      gates: [],
      usage: [],
    });
  });

  it("returns a no-store ownership-bound projection", async () => {
    const response = await GET(
      new Request("http://127.0.0.1:3100/api/runs/run-one/orchestration"),
      { params: Promise.resolve({ runId: "run-one" }) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.orchestrationSnapshot).toHaveBeenCalledWith("run-one");
    const body = await response.json();
    expect(body).toMatchObject({
      orchestration: {
        schemaVersion: 1,
        run: {
          runId: "run-one",
          projectId: "project-one",
          threadId: "thread-one",
          state: "completed",
        },
      },
    });
    expect(JSON.stringify(body)).not.toContain("must-not-leak");
  });

  it("does not query Host for an unknown Web Run", async () => {
    mocks.getRun.mockResolvedValue(undefined);
    const response = await GET(
      new Request("http://127.0.0.1:3100/api/runs/run-missing/orchestration"),
      { params: Promise.resolve({ runId: "run-missing" }) },
    );
    expect(response.status).toBe(404);
    expect(mocks.orchestrationSnapshot).not.toHaveBeenCalled();
  });
});
