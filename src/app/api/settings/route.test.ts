import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  getSettings: vi.fn(),
  providerStatuses: vi.fn(),
  publicRegistry: vi.fn(),
  selectableModelCatalog: vi.fn(),
  defaultModelSelection: vi.fn(),
  workspaceList: vi.fn(),
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: {
    initialize: mocks.initialize,
    store: {
      getSettings: mocks.getSettings,
    },
    providerStatuses: mocks.providerStatuses,
    selectableModelCatalog: mocks.selectableModelCatalog,
    defaultModelSelection: mocks.defaultModelSelection,
  },
}));

vi.mock("@/server/registry/api", () => ({
  publicRegistry: mocks.publicRegistry,
}));

vi.mock("@/server/secrets/store", () => ({
  secretStore: {
    available: () => true,
    kind: "windows-dpapi",
  },
}));

vi.mock("@/server/workspaces/backend", () => ({
  LocalWorkspaceBackend: class {
    list = mocks.workspaceList;
  },
}));

import { GET } from "./route";

describe("GET /api/settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
    mocks.getSettings.mockResolvedValue({});
    mocks.providerStatuses.mockResolvedValue([]);
    mocks.publicRegistry.mockResolvedValue({
      providerConnections: [],
      forgeConnections: [],
      modelProfiles: [],
      runtimeProfiles: [],
      agentDefinitions: [],
    });
    mocks.selectableModelCatalog.mockResolvedValue([]);
    mocks.defaultModelSelection.mockResolvedValue(undefined);
    mocks.workspaceList.mockResolvedValue([
      {
        id: "workspace-one",
        projectId: "project-one",
        displayName: "Managed workspace",
        kind: "managed",
        access: "write",
        status: "ready",
        enabled: true,
        managedBy: "system",
        revision: 1,
        createdAt: "2026-07-27T00:00:00.000Z",
        updatedAt: "2026-07-27T00:00:00.000Z",
      },
    ]);
  });

  it("returns safe workspace readiness metadata without server paths", async () => {
    const response = await GET(
      new Request("http://127.0.0.1:3100/api/settings"),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.workspaces).toEqual([
      expect.objectContaining({
        id: "workspace-one",
        projectId: "project-one",
        kind: "managed",
        access: "write",
        status: "ready",
      }),
    ]);
    expect(JSON.stringify(body.workspaces)).not.toContain("rootPath");
    expect(mocks.workspaceList).toHaveBeenCalledOnce();
  });
});
