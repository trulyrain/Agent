import { beforeEach, describe, expect, it, vi } from "vitest";

const operationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const projectId = "11111111-1111-4111-8111-111111111111";
const updatedAt = "2026-08-05T10:00:00.000Z";
const privateRoot = "E:\\private\\workspace";

const runtime = vi.hoisted(() => ({
  initialize: vi.fn(),
  store: { marker: "store" },
}));
const host = vi.hoisted(() => ({ marker: "host" }));
const backend = vi.hoisted(() => ({
  findPreparedProjectBinding: vi.fn(),
  prepareProjectBinding: vi.fn(),
  commitPreparedProjectBinding: vi.fn(),
}));
const fence = vi.hoisted(() => ({ coordinate: vi.fn() }));

vi.mock("@/server/runtime", () => ({ ariRuntime: runtime }));
vi.mock("@/server/agent-host/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/agent-host/client")>(),
  requireAgentHostClient: () => host,
}));
vi.mock("@/server/workspaces/backend", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/workspaces/backend")>(),
  createWorkspaceBackend: () => backend,
}));
vi.mock(
  "@/server/assistant-schedules/scope-fence-coordinator",
  async (importOriginal) => ({
    ...await importOriginal<
      typeof import("@/server/assistant-schedules/scope-fence-coordinator")
    >(),
    coordinateWorkspaceAssistantScheduleScopeMutation: fence.coordinate,
  }),
);

import { POST } from "./route";
import { workspaceBindingIdForOperation } from "@/server/store";

describe("AC-10G Project workspace binding lifecycle route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    backend.findPreparedProjectBinding.mockResolvedValue(undefined);
    backend.prepareProjectBinding.mockResolvedValue({
      replace: true,
      binding: nextBinding(),
    });
    backend.commitPreparedProjectBinding.mockResolvedValue(publicBinding());
    fence.coordinate.mockImplementation(async (input, dependencies) => {
      expect(dependencies).toEqual({ store: runtime.store, host });
      const target = await input.planTarget({
        project: project(),
        workspaceBindings: [oldBinding()],
      });
      expect(target.workspaceBindings).toEqual([
      expect.objectContaining({ id: "workspace:old", enabled: false }),
      expect.objectContaining({
        id: workspaceBindingIdForOperation(operationId),
        enabled: true,
      }),
      ]);
      await input.mutate({
        operationId,
        expectedUpdatedAt: updatedAt,
        source: { project: project(), workspaceBindings: [oldBinding()] },
        target,
      });
      return {
        result: input.resultFromTarget({
          ...target,
          snapshot: { workspaceBindings: target.workspaceBindings },
        }),
        recoveredStoreResponse: false,
        hostReplayed: false,
      };
    });
  });

  it("prepares, fences and commits a replacement without exposing its server path", async () => {
    const response = await POST(jsonRequest({
      operationId,
      expectedUpdatedAt: updatedAt,
      kind: "linked-folder",
      linkedRoot: privateRoot,
      replace: true,
    }), context());

    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(backend.prepareProjectBinding).toHaveBeenCalledWith({
      operationId,
      projectId,
      kind: "linked-folder",
      linkedRoot: privateRoot,
      replace: true,
    });
    expect(backend.findPreparedProjectBinding).toHaveBeenCalledWith({
      operationId,
      projectId,
      kind: "linked-folder",
      replace: true,
    });
    expect(fence.coordinate).toHaveBeenCalledOnce();
    const fenceInput = fence.coordinate.mock.calls[0]![0];
    expect(fenceInput.requestIntentHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(fenceInput)).not.toContain(privateRoot);
    expect(backend.commitPreparedProjectBinding).toHaveBeenCalledWith({
      operationId,
      expectedProjectUpdatedAt: updatedAt,
      prepared: { replace: true, binding: nextBinding() },
    });
    const text = await response.text();
    expect(text).not.toContain(privateRoot);
    expect(JSON.parse(text)).toEqual({
      workspace: publicBinding(),
      projectUpdatedAt: updatedAt,
    });
  });

  it("reuses a committed deterministic binding before touching the filesystem", async () => {
    backend.findPreparedProjectBinding.mockResolvedValueOnce({
      replace: true,
      binding: nextBinding(),
    });
    fence.coordinate.mockImplementationOnce(async (input) => ({
      result: input.resultFromTarget({
        project: project(),
        workspaceBindings: [nextBinding()],
        snapshot: { workspaceBindings: [nextBinding()] },
      }),
      recoveredStoreResponse: true,
      hostReplayed: true,
    }));

    const response = await POST(jsonRequest({
      operationId,
      expectedUpdatedAt: updatedAt,
      kind: "linked-folder",
      linkedRoot: privateRoot,
      replace: true,
    }), context());

    expect(response.status).toBe(201);
    expect(backend.prepareProjectBinding).not.toHaveBeenCalled();
    expect(backend.commitPreparedProjectBinding).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({
      workspace: publicBinding(),
      projectUpdatedAt: updatedAt,
    });
  });

  it("rejects a cross-site request before body parsing or initialization", async () => {
    const response = await POST(new Request(
      `http://127.0.0.1:3100/api/projects/${projectId}/workspace-bindings`,
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          operationId,
          expectedUpdatedAt: updatedAt,
          kind: "managed",
        }),
      },
    ), context());

    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(backend.prepareProjectBinding).not.toHaveBeenCalled();
    expect(fence.coordinate).not.toHaveBeenCalled();
  });

  it("requires an operation ID and Project timestamp CAS", async () => {
    const response = await POST(jsonRequest({ kind: "managed" }), context());
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(backend.prepareProjectBinding).not.toHaveBeenCalled();
  });
});

function jsonRequest(body: unknown) {
  return new Request(
    `http://127.0.0.1:3100/api/projects/${projectId}/workspace-bindings`,
    {
      method: "POST",
      headers: {
        host: "127.0.0.1:3100",
        origin: "http://127.0.0.1:3100",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
}

function context() {
  return { params: Promise.resolve({ projectId }) };
}

function project() {
  return {
    id: projectId,
    name: "Ari",
    description: "",
    instructions: "",
    sensitivity: "internal" as const,
    status: "active" as const,
    createdAt: updatedAt,
    updatedAt,
  };
}

function oldBinding() {
  return {
    schemaVersion: 1 as const,
    id: "workspace:old",
    revision: 1,
    displayName: "Old",
    enabled: true,
    managedBy: "user" as const,
    projectId,
    kind: "linked-folder" as const,
    rootPath: "E:\\old",
    access: "read" as const,
    status: "ready" as const,
    createdAt: updatedAt,
    updatedAt,
  };
}

function nextBinding() {
  return {
    schemaVersion: 1 as const,
    id: workspaceBindingIdForOperation(operationId),
    revision: 1,
    displayName: "Private",
    enabled: true,
    managedBy: "user" as const,
    projectId,
    kind: "linked-folder" as const,
    rootPath: privateRoot,
    access: "read" as const,
    status: "ready" as const,
    createdAt: updatedAt,
    updatedAt,
  };
}

function publicBinding() {
  const binding = nextBinding();
  return {
    id: binding.id,
    projectId: binding.projectId,
    displayName: binding.displayName,
    kind: binding.kind,
    access: binding.access,
    status: binding.status,
    enabled: binding.enabled,
    managedBy: binding.managedBy,
    revision: binding.revision,
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
  };
}
