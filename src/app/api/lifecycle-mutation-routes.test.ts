import type { Project, Thread } from "@/core/types";
import type {
  ProjectScopeMutationInput,
  ThreadScopeMutationInput,
} from "@/server/assistant-schedules/scope-fence-coordinator";
import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ boundary: "private-agent-host" }));
const runtime = vi.hoisted(() => ({
  initialize: vi.fn(),
  store: {
    snapshot: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    updateThread: vi.fn(),
    deleteThread: vi.fn(),
  },
}));
const fence = vi.hoisted(() => ({
  project: vi.fn(),
  thread: vi.fn(),
}));

vi.mock("@/server/agent-host/client", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/server/agent-host/client")
  >();
  return { ...actual, requireAgentHostClient: () => host };
});
vi.mock("@/server/runtime", () => ({
  ariRuntime: runtime,
  resolveSensitivity: (value: Project["sensitivity"]) => value,
}));
vi.mock(
  "@/server/assistant-schedules/scope-fence-coordinator",
  async (importOriginal) => {
    const actual = await importOriginal<
      typeof import("@/server/assistant-schedules/scope-fence-coordinator")
    >();
    return {
      ...actual,
      coordinateProjectAssistantScheduleScopeMutation: fence.project,
      coordinateThreadAssistantScheduleScopeMutation: fence.thread,
    };
  },
);

import { AssistantScheduleScopeFenceError } from "@/server/assistant-schedules/scope-fence-coordinator";
import {
  DELETE as deleteProject,
  PATCH as patchProject,
} from "./projects/[projectId]/route";
import {
  DELETE as deleteThread,
  PATCH as patchThread,
} from "./threads/[threadId]/route";

const OPERATION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const UPDATED_AT = "2026-08-05T00:00:00.000Z";
const PROJECT_ID = "project-1";
const TARGET_PROJECT_ID = "project-2";
const THREAD_ID = "thread-1";

describe("AC-10G Project and Thread lifecycle mutation routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runtime.store.updateProject.mockResolvedValue(project());
    runtime.store.updateThread.mockResolvedValue(thread());
    runtime.store.deleteProject.mockResolvedValue(undefined);
    runtime.store.deleteThread.mockResolvedValue(undefined);
    fence.project.mockResolvedValue({
      result: project(),
      recoveredStoreResponse: false,
      hostReplayed: false,
    });
    fence.thread.mockResolvedValue({
      result: thread(),
      recoveredStoreResponse: false,
      hostReplayed: false,
    });
  });

  it("fences Project eligibility changes and sends only a digest to Host coordination", async () => {
    const secretInstruction = "private project instruction that must stay in Web memory";
    const response = await patchProject(request(
      `/api/projects/${PROJECT_ID}`,
      "PATCH",
      operationBody({ name: "Updated", instructions: secretInstruction }),
    ), projectContext());

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(fence.project).toHaveBeenCalledTimes(1);
    const input = fence.project.mock.calls[0]![0] as
      ProjectScopeMutationInput<Project>;
    expect(input).toMatchObject({
      operationId: OPERATION_ID,
      projectId: PROJECT_ID,
      expectedUpdatedAt: UPDATED_AT,
      action: "eligibility-update",
    });
    expect(input.requestIntentHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(input)).not.toContain(secretInstruction);
    expect(fence.project.mock.calls[0]![1]).toEqual({
      store: runtime.store,
      host,
    });

    const source = { project: project(), workspaceBindings: [] };
    const target = await input.planTarget(source);
    expect(target.project).toMatchObject({
      name: "Updated",
      instructions: secretInstruction,
    });
    await input.mutate({
      operationId: OPERATION_ID,
      expectedUpdatedAt: "source-project-version",
      source,
      target,
    });
    expect(runtime.store.updateProject).toHaveBeenCalledWith(
      PROJECT_ID,
      { name: "Updated", instructions: secretInstruction },
      { expectedUpdatedAt: "source-project-version" },
    );
  });

  it.each([
    [{ archived: true }, "archive"],
    [{ archived: false }, "restore"],
    [{ sensitivity: "confidential" }, "eligibility-update"],
  ] as const)("selects the Project lifecycle action for %o", async (patch, action) => {
    await patchProject(request(
      `/api/projects/${PROJECT_ID}`,
      "PATCH",
      operationBody(patch),
    ), projectContext());
    expect(fence.project.mock.calls.at(-1)?.[0]).toMatchObject({ action });
  });

  it("updates Project pinning directly with strict CAS, including unpin", async () => {
    const response = await patchProject(request(
      `/api/projects/${PROJECT_ID}`,
      "PATCH",
      operationBody({ pinned: false }),
    ), projectContext());

    expect(response.status).toBe(200);
    expect(fence.project).not.toHaveBeenCalled();
    expect(runtime.store.updateProject).toHaveBeenCalledWith(
      PROJECT_ID,
      { pinnedAt: "" },
      { expectedUpdatedAt: UPDATED_AT },
    );
  });

  it("fences Project deletion and executes the Store CAS only in the coordinator callback", async () => {
    const response = await deleteProject(request(
      `/api/projects/${PROJECT_ID}`,
      "DELETE",
      operationBody(),
    ), projectContext());

    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(runtime.store.deleteProject).not.toHaveBeenCalled();
    const input = fence.project.mock.calls[0]![0] as
      ProjectScopeMutationInput<void>;
    expect(input).toMatchObject({ action: "delete", projectId: PROJECT_ID });
    expect(await input.planTarget({ project: project(), workspaceBindings: [] }))
      .toEqual({ project: null });
    await input.mutate({
      operationId: OPERATION_ID,
      expectedUpdatedAt: "delete-project-version",
      source: { project: project(), workspaceBindings: [] },
      target: { project: null },
    });
    expect(runtime.store.deleteProject).toHaveBeenCalledWith(PROJECT_ID, {
      expectedUpdatedAt: "delete-project-version",
    });
  });

  it("fences Thread moves and forwards both Thread and target Project CAS values", async () => {
    const response = await patchThread(request(
      `/api/threads/${THREAD_ID}`,
      "PATCH",
      operationBody({ projectId: TARGET_PROJECT_ID, mode: "work" }),
    ), threadContext());

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const input = fence.thread.mock.calls[0]![0] as
      ThreadScopeMutationInput<Thread>;
    expect(input).toMatchObject({
      action: "move",
      threadId: THREAD_ID,
      expectedUpdatedAt: UPDATED_AT,
    });
    const source = { thread: thread() };
    const target = input.planTarget(source);
    expect(target.thread).toMatchObject({
      projectId: TARGET_PROJECT_ID,
      mode: "work",
    });
    await input.mutate({
      operationId: OPERATION_ID,
      expectedUpdatedAt: "source-thread-version",
      targetProjectExpectedUpdatedAt: "target-project-version",
      source: { ...source, targetProject: project(TARGET_PROJECT_ID) },
      target,
    });
    expect(runtime.store.updateThread).toHaveBeenCalledWith(
      THREAD_ID,
      { mode: "work", projectId: TARGET_PROJECT_ID },
      {
        expectedUpdatedAt: "source-thread-version",
        targetProjectExpectedUpdatedAt: "target-project-version",
      },
    );
  });

  it.each([
    [{ mode: "work" }, "eligibility-update"],
    [{ archived: true }, "archive"],
    [{ archived: false }, "restore"],
  ] as const)("selects the Thread lifecycle action for %o", async (patch, action) => {
    await patchThread(request(
      `/api/threads/${THREAD_ID}`,
      "PATCH",
      operationBody(patch),
    ), threadContext());
    expect(fence.thread.mock.calls.at(-1)?.[0]).toMatchObject({ action });
  });

  it("updates Thread title and pin directly with strict CAS", async () => {
    const response = await patchThread(request(
      `/api/threads/${THREAD_ID}`,
      "PATCH",
      operationBody({ title: "Renamed", pinned: false }),
    ), threadContext());

    expect(response.status).toBe(200);
    expect(fence.thread).not.toHaveBeenCalled();
    expect(runtime.store.updateThread).toHaveBeenCalledWith(
      THREAD_ID,
      { title: "Renamed", pinnedAt: "" },
      { expectedUpdatedAt: UPDATED_AT },
    );
  });

  it("fences Thread deletion and defers the Store mutation to the callback", async () => {
    const response = await deleteThread(request(
      `/api/threads/${THREAD_ID}`,
      "DELETE",
      operationBody(),
    ), threadContext());

    expect(response.status).toBe(204);
    expect(runtime.store.deleteThread).not.toHaveBeenCalled();
    const input = fence.thread.mock.calls[0]![0] as
      ThreadScopeMutationInput<void>;
    expect(input).toMatchObject({ action: "delete", threadId: THREAD_ID });
    await input.mutate({
      operationId: OPERATION_ID,
      expectedUpdatedAt: "delete-thread-version",
      source: { thread: thread() },
      target: { thread: null },
    });
    expect(runtime.store.deleteThread).toHaveBeenCalledWith(THREAD_ID, {
      expectedUpdatedAt: "delete-thread-version",
    });
  });

  it("rejects cross-site mutation before body parsing, initialization, Store or Host", async () => {
    const response = await patchProject(new Request(
      `http://127.0.0.1:3100/api/projects/${PROJECT_ID}`,
      {
        method: "PATCH",
        headers: {
          host: "127.0.0.1:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
          "content-type": "text/plain",
        },
        body: "not-json",
      },
    ), projectContext());

    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(runtime.store.updateProject).not.toHaveBeenCalled();
    expect(fence.project).not.toHaveBeenCalled();
  });

  it("rejects malformed, unbounded, unknown and query-controlled requests", async () => {
    const malformed = await patchThread(new Request(
      `http://127.0.0.1:3100/api/threads/${THREAD_ID}`,
      {
        method: "PATCH",
        headers: sameOriginHeaders(),
        body: "{",
      },
    ), threadContext());
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("cache-control")).toBe("no-store");

    const oversized = await patchThread(new Request(
      `http://127.0.0.1:3100/api/threads/${THREAD_ID}`,
      {
        method: "PATCH",
        headers: {
          ...sameOriginHeaders(),
          "content-length": String(64 * 1024 + 1),
        },
        body: JSON.stringify(operationBody({ title: "Renamed" })),
      },
    ), threadContext());
    expect(oversized.status).toBe(400);

    const unknown = await patchProject(request(
      `/api/projects/${PROJECT_ID}`,
      "PATCH",
      operationBody({ name: "Updated", rawPath: "C:\\secret" }),
    ), projectContext());
    expect(unknown.status).toBe(400);

    const query = await patchProject(request(
      `/api/projects/${PROJECT_ID}?force=true`,
      "PATCH",
      operationBody({ name: "Updated" }),
    ), projectContext());
    expect(query.status).toBe(400);
    expect(fence.project).not.toHaveBeenCalled();
  });

  it("maps durable fence conflicts and Host reconciliation failures without leakage", async () => {
    fence.project.mockRejectedValueOnce(new AssistantScheduleScopeFenceError(
      "invalid_target",
      "The Schedule lifecycle target is invalid.",
      409,
    ));
    const conflict = await patchProject(request(
      `/api/projects/${PROJECT_ID}`,
      "PATCH",
      operationBody({ instructions: "must-not-leak" }),
    ), projectContext());
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get("cache-control")).toBe("no-store");
    expect(await conflict.text()).not.toContain("must-not-leak");

    fence.thread.mockRejectedValueOnce(new AssistantScheduleScopeFenceError(
      "host_reconciliation_required",
      "The Schedule lifecycle fence requires private Host reconciliation.",
      503,
    ));
    const unavailable = await patchThread(request(
      `/api/threads/${THREAD_ID}`,
      "PATCH",
      operationBody({ mode: "work" }),
    ), threadContext());
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("cache-control")).toBe("no-store");
    expect(await unavailable.json()).toMatchObject({
      code: "host_reconciliation_required",
    });
  });

  it("rejects a combined Thread move and archive before coordination", async () => {
    const response = await patchThread(request(
      `/api/threads/${THREAD_ID}`,
      "PATCH",
      operationBody({ projectId: TARGET_PROJECT_ID, archived: true }),
    ), threadContext());
    expect(response.status).toBe(400);
    expect(fence.thread).not.toHaveBeenCalled();
  });
});

function request(
  pathname: string,
  method: "PATCH" | "DELETE",
  body: unknown,
) {
  return new Request(`http://127.0.0.1:3100${pathname}`, {
    method,
    headers: sameOriginHeaders(),
    body: JSON.stringify(body),
  });
}

function sameOriginHeaders() {
  return {
    host: "127.0.0.1:3100",
    origin: "http://127.0.0.1:3100",
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };
}

function operationBody(patch: Record<string, unknown> = {}) {
  return {
    operationId: OPERATION_ID,
    expectedUpdatedAt: UPDATED_AT,
    ...patch,
  };
}

function projectContext() {
  return { params: Promise.resolve({ projectId: PROJECT_ID }) };
}

function threadContext() {
  return { params: Promise.resolve({ threadId: THREAD_ID }) };
}

function project(id = PROJECT_ID): Project {
  return {
    id,
    name: "Project",
    description: "Description",
    instructions: "Instruction",
    sensitivity: "internal",
    status: "active",
    createdAt: UPDATED_AT,
    updatedAt: UPDATED_AT,
  };
}

function thread(): Thread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Conversation",
    mode: "chat",
    status: "active",
    temporary: false,
    createdAt: UPDATED_AT,
    updatedAt: UPDATED_AT,
  };
}
