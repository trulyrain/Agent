import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  snapshot: vi.fn(),
  client: {
    listTerminalSessions: vi.fn(),
    stageTerminalWorkspace: vi.fn(),
    discardTerminalStage: vi.fn(),
    createTerminalSession: vi.fn(),
    getTerminalSession: vi.fn(),
    attachTerminalSession: vi.fn(),
    detachTerminalSession: vi.fn(),
    sendTerminalInput: vi.fn(),
    resizeTerminalSession: vi.fn(),
    signalTerminalSession: vi.fn(),
    terminateTerminalSession: vi.fn(),
  },
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: {
    initialize: vi.fn(async () => undefined),
    store: { snapshot: mocks.snapshot },
  },
}));

vi.mock("@/server/agent-host/client", () => ({
  requireAgentHostClient: () => mocks.client,
}));

import { GET as attachTerminal } from "./[sessionId]/attach/route";
import { POST as inputTerminal } from "./[sessionId]/input/route";
import { POST as terminateTerminal } from "./[sessionId]/terminate/route";
import { GET as listTerminals, POST as createTerminal } from "./route";

const PROJECT_ID = "project-terminal";
const SESSION_ID = "terminal-route-one";
const WORKSPACE_ID = "workspace-terminal";

describe("project-scoped terminal Gateway routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.snapshot.mockResolvedValue(snapshot());
    mocks.client.getTerminalSession.mockResolvedValue({
      session: runningSession(),
    });
    mocks.client.createTerminalSession.mockResolvedValue({
      created: true,
      session: runningSession(),
    });
    mocks.client.stageTerminalWorkspace.mockResolvedValue({
      receipt: {
        schemaVersion: 1,
        terminalSessionId: SESSION_ID,
        generation: 1,
        workspaceBindingId: WORKSPACE_ID,
        workspaceBindingRevision: 1,
        canonicalWorkspaceHash: "a".repeat(64),
        canonicalWorkspaceByteCount: 19,
        expiresAtMs: Date.now() + 30_000,
      },
      replayed: false,
    });
    mocks.client.discardTerminalStage.mockResolvedValue({
      discarded: true,
    });
    mocks.client.listTerminalSessions.mockResolvedValue({
      sessions: [runningSession()],
    });
    mocks.client.attachTerminalSession.mockResolvedValue({
      protocolVersion: 1,
      mode: "delta",
      session: runningSession(),
      frames: [],
      nextCursor: { generation: 1, sequence: 0 },
    });
    mocks.client.sendTerminalInput.mockResolvedValue({
      accepted: true,
      inputSequence: 1,
      acceptedBytes: 8,
    });
    mocks.client.terminateTerminalSession.mockResolvedValue({
      accepted: true,
      session: {
        ...runningSession(),
        state: "interrupted",
        capabilities: {
          canAttach: true,
          canInput: false,
          canResize: false,
          canSignal: false,
          canTerminate: false,
        },
        updatedAt: "2027-03-02T10:00:02.000Z",
        terminal: {
          kind: "interrupted",
          failureCode: "user_request",
          occurredAt: "2027-03-02T10:00:02.000Z",
        },
      },
    });
  });

  it("creates and lists only terminal sessions bound to the path project", async () => {
    const body = createBody();
    const created = await createTerminal(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions`,
        "POST",
        body,
      ),
      context(),
    );
    const listed = await listTerminals(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions?limit=20`,
      ),
      context(),
    );

    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      created: true,
      session: {
        terminalSessionId: SESSION_ID,
        projectId: PROJECT_ID,
      },
    });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({
      sessions: [runningSession()],
    });
    expect(mocks.client.createTerminalSession).toHaveBeenCalledWith({
      ...body,
      protocolVersion: 1,
      projectId: PROJECT_ID,
      workspaceBindingRevision: 1,
    });
    expect(mocks.client.stageTerminalWorkspace).toHaveBeenCalledWith(
      {
        terminalSessionId: SESSION_ID,
        generation: 1,
        projectId: PROJECT_ID,
        workspaceBindingId: WORKSPACE_ID,
        workspaceBindingRevision: 1,
        shellProfileId: "powershell-default",
        relativeCwd: ".",
        dimensions: { columns: 120, rows: 36 },
      },
      "private-server-path",
    );
    expect(mocks.client.listTerminalSessions).toHaveBeenCalledWith(
      PROJECT_ID,
      20,
    );
  });

  it("discards a replayed stage when the terminal session already exists", async () => {
    mocks.client.createTerminalSession.mockResolvedValue({
      created: false,
      session: runningSession(),
    });

    const response = await createTerminal(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions`,
        "POST",
        createBody(),
      ),
      context(),
    );

    expect(response.status).toBe(200);
    expect(mocks.client.discardTerminalStage).toHaveBeenCalledWith({
      schemaVersion: 1,
      launch: {
        terminalSessionId: SESSION_ID,
        generation: 1,
        projectId: PROJECT_ID,
        workspaceBindingId: WORKSPACE_ID,
        workspaceBindingRevision: 1,
        shellProfileId: "powershell-default",
        relativeCwd: ".",
        dimensions: { columns: 120, rows: 36 },
      },
    });
  });

  it("rejects executable injection before contacting Agent Host", async () => {
    const response = await createTerminal(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions`,
        "POST",
        { ...createBody(), executable: "powershell.exe" },
      ),
      context(),
    );

    expect(response.status).toBe(400);
    expect(mocks.client.stageTerminalWorkspace).not.toHaveBeenCalled();
    expect(mocks.client.createTerminalSession).not.toHaveBeenCalled();
  });

  it("rejects a browser-supplied workspace revision before contacting Agent Host", async () => {
    const response = await createTerminal(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions`,
        "POST",
        { ...createBody(), workspaceBindingRevision: 999 },
      ),
      context(),
    );

    expect(response.status).toBe(400);
    expect(mocks.client.stageTerminalWorkspace).not.toHaveBeenCalled();
    expect(mocks.client.createTerminalSession).not.toHaveBeenCalled();
  });

  it("rejects a stale workspace revision returned by Agent Host", async () => {
    mocks.client.createTerminalSession.mockResolvedValue({
      created: true,
      session: {
        ...runningSession(),
        workspaceBindingRevision: 2,
      },
    });

    const response = await createTerminal(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions`,
        "POST",
        createBody(),
      ),
      context(),
    );

    expect(response.status).toBe(409);
  });

  it("rejects a workspace binding owned by another project", async () => {
    mocks.snapshot.mockResolvedValue({
      ...snapshot(),
      workspaceBindings: [
        {
          ...snapshot().workspaceBindings[0],
          projectId: "project-other",
        },
      ],
    });

    const response = await createTerminal(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions`,
        "POST",
        createBody(),
      ),
      context(),
    );

    expect(response.status).toBe(409);
    expect(mocks.client.stageTerminalWorkspace).not.toHaveBeenCalled();
    expect(mocks.client.createTerminalSession).not.toHaveBeenCalled();
  });

  it("rejects linked or read-only workspaces before contacting Agent Host", async () => {
    mocks.snapshot.mockResolvedValue({
      ...snapshot(),
      workspaceBindings: [
        {
          ...snapshot().workspaceBindings[0],
          managedBy: "user",
          kind: "linked-folder",
          access: "read",
        },
      ],
    });

    const response = await createTerminal(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions`,
        "POST",
        createBody(),
      ),
      context(),
    );

    expect(response.status).toBe(409);
    expect(mocks.client.stageTerminalWorkspace).not.toHaveBeenCalled();
    expect(mocks.client.createTerminalSession).not.toHaveBeenCalled();
  });

  it("rejects a cross-project session returned by Host list", async () => {
    mocks.client.listTerminalSessions.mockResolvedValue({
      sessions: [{ ...runningSession(), projectId: "project-other" }],
    });

    const response = await listTerminals(
      request(`/api/projects/${PROJECT_ID}/terminal-sessions`),
      context(),
    );

    expect(response.status).toBe(409);
  });

  it("forwards transient input without reflecting it in the response", async () => {
    const data = "private-terminal-input-route-canary\r\n";
    mocks.client.sendTerminalInput.mockResolvedValue({
      accepted: true,
      inputSequence: 1,
      acceptedBytes: Buffer.byteLength(data),
    });
    const body = {
      generation: 1,
      inputSequence: 1,
      idempotencyKey: "terminal-route-input-0001",
      data,
    };

    const response = await inputTerminal(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions/${SESSION_ID}/input`,
        "POST",
        body,
      ),
      context(SESSION_ID),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(JSON.stringify(payload)).not.toContain(data);
    expect(mocks.client.sendTerminalInput).toHaveBeenCalledWith({
      ...body,
      protocolVersion: 1,
      terminalSessionId: SESSION_ID,
    });
  });

  it("requires an exact current generation before sending input", async () => {
    const response = await inputTerminal(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions/${SESSION_ID}/input`,
        "POST",
        {
          generation: 2,
          inputSequence: 1,
          idempotencyKey: "terminal-route-input-0002",
          data: "ignored",
        },
      ),
      context(SESSION_ID),
    );

    expect(response.status).toBe(409);
    expect(mocks.client.sendTerminalInput).not.toHaveBeenCalled();
  });

  it("requires a complete attach cursor and validates termination binding", async () => {
    const invalidAttach = await attachTerminal(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions/${SESSION_ID}/attach?afterSequence=3`,
      ),
      context(SESSION_ID),
    );
    expect(invalidAttach.status).toBe(400);
    expect(mocks.client.attachTerminalSession).not.toHaveBeenCalled();

    const terminated = await terminateTerminal(
      request(
        `/api/projects/${PROJECT_ID}/terminal-sessions/${SESSION_ID}/terminate`,
        "POST",
        {
          generation: 1,
          reason: "user-request",
          idempotencyKey: "terminal-route-terminate-1",
        },
      ),
      context(SESSION_ID),
    );
    expect(terminated.status).toBe(200);
    expect(await terminated.json()).toMatchObject({
      accepted: true,
      session: {
        terminalSessionId: SESSION_ID,
        state: "interrupted",
      },
    });
  });
});

function snapshot() {
  return {
    projects: [
      {
        id: PROJECT_ID,
        name: "Terminal project",
        description: "",
        instructions: "",
        sensitivity: "internal",
        status: "active",
        createdAt: "2027-03-02T10:00:00.000Z",
        updatedAt: "2027-03-02T10:00:00.000Z",
      },
    ],
    workspaceBindings: [
      {
        schemaVersion: 1,
        id: WORKSPACE_ID,
        revision: 1,
        displayName: "Managed workspace",
        enabled: true,
        userDisabled: false,
        managedBy: "system",
        projectId: PROJECT_ID,
        kind: "managed",
        rootPath: "private-server-path",
        access: "write",
        status: "ready",
        createdAt: "2027-03-02T10:00:00.000Z",
        updatedAt: "2027-03-02T10:00:00.000Z",
      },
    ],
  };
}

function runningSession() {
  return {
    protocolVersion: 1,
    terminalSessionId: SESSION_ID,
    projectId: PROJECT_ID,
    workspaceBindingId: WORKSPACE_ID,
    workspaceBindingRevision: 1,
    agentSessionId: "agent-session-terminal",
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
    generation: 1,
    state: "running",
    nextOutputSequence: 1,
    lastCheckpointSequence: 0,
    capabilities: {
      canAttach: true,
      canInput: true,
      canResize: true,
      canSignal: true,
      canTerminate: true,
    },
    createdAt: "2027-03-02T10:00:00.000Z",
    updatedAt: "2027-03-02T10:00:01.000Z",
  };
}

function createBody() {
  return {
    terminalSessionId: SESSION_ID,
    workspaceBindingId: WORKSPACE_ID,
    agentSessionId: "agent-session-terminal",
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
    idempotencyKey: "terminal-route-create-001",
  };
}

function request(
  pathname: string,
  method = "GET",
  body?: unknown,
) {
  return new Request(`http://127.0.0.1:3100${pathname}`, {
    method,
    headers: {
      Origin: "http://127.0.0.1:3100",
      "Sec-Fetch-Site": "same-origin",
      ...(body === undefined
        ? {}
        : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function context(): { params: Promise<{ projectId: string }> };
function context(
  sessionId: string,
): {
  params: Promise<{ projectId: string; sessionId: string }>;
};
function context(sessionId?: string) {
  return {
    params: Promise.resolve({
      projectId: PROJECT_ID,
      ...(sessionId ? { sessionId } : {}),
    }),
  };
}
