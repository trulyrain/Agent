import { describe, expect, it } from "vitest";

import {
  AGENT_HOST_PROTOCOL_VERSION,
  AGENT_HOST_SCHEMA_VERSION,
  AGENT_HOST_VERSION,
  agentHostSafeHealthSchema,
  framedLogPageSchema,
  outboxAckParamsSchema,
  outboxAckResultSchema,
  outboxEventRecordSchema,
  outboxListParamsSchema,
  outboxListResultSchema,
  rpcMethodSchema,
  rpcRequestSchema,
  rpcResponseSchema,
  runtimeSessionCancelParamsSchema,
  runtimeSessionCancelResultSchema,
  runtimeSessionGetParamsSchema,
  runtimeSessionGetResultSchema,
  runtimeSessionOutputParamsSchema,
  runtimeSessionRecordSchema,
  runtimeSessionStartParamsSchema,
  runtimeSessionStartResultSchema,
  runtimeTerminalAckParamsSchema,
  runtimeTerminalAckResultSchema,
  runtimeTerminalClaimDueParamsSchema,
  runtimeTerminalClaimDueResultSchema,
  runtimeTerminalConsumerStatusParamsSchema,
  runtimeTerminalConsumerStatusResultSchema,
  runtimeTerminalDeferParamsSchema,
  runtimeTerminalDeferResultSchema,
  runtimeTerminalDeliveryClaimSchema,
  runtimeTerminalEventPayloadSchema,
  remoteOperationAuthorizeParamsSchema,
  type RuntimeSessionRecordDto,
  type RuntimeSessionStartParams,
} from "./protocol";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const TIMESTAMP = "2026-07-17T01:02:03.000Z";

describe("Agent Host protocol v9 runtime contract", () => {
  it("preserves existing RPC methods and adds runtime session and terminal projection methods", () => {
    expect(AGENT_HOST_PROTOCOL_VERSION).toBe(9);
    expect(AGENT_HOST_VERSION).toBe("0.4.12-ac10g12");
    expect(AGENT_HOST_SCHEMA_VERSION).toBe(11);
    expect(rpcMethodSchema.options).toEqual(
      expect.arrayContaining([
        "host.status",
        "lease.acquire",
        "lease.renew",
        "lease.release",
        "state.transition",
        "outbox.list",
        "outbox.ack",
        "migration.dryRun",
        "migration.commit",
        "migration.rollback",
        "runtime.session.start",
        "runtime.session.get",
        "runtime.session.output",
        "runtime.session.cancel",
        "runtime.outbox.listTerminal",
        "runtime.terminal.claimDue",
        "runtime.terminal.ack",
        "runtime.terminal.defer",
        "runtime.terminal.consumerStatus",
        "remote.operation.authorize",
        "terminal.status",
        "terminal.session.create",
        "terminal.session.get",
        "terminal.session.list",
        "terminal.session.attach",
        "terminal.session.detach",
        "terminal.session.input",
        "terminal.session.resize",
        "terminal.session.signal",
        "terminal.session.terminate",
        "git.worktree.diff",
        "assistant.schedule.get",
        "assistant.schedule.list",
        "assistant.schedule.history",
        "assistant.schedule.preview",
        "assistant.schedule.create",
        "assistant.schedule.update",
        "assistant.schedule.activate",
        "assistant.schedule.pause",
        "assistant.schedule.archive",
        "assistant.schedule.restore",
        "assistant.schedule.replay",
        "assistant.schedule.scope.prepare",
        "assistant.schedule.scope.commit",
        "assistant.schedule.scope.abort",
        "assistant.schedule.scope.status",
        "assistant.schedule.scope.pending",
      ]),
    );
  });

  it("rejects legacy v5 RPC and health envelopes at the exact compatibility boundary", () => {
    const request = {
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: "request-current-protocol",
      method: "host.status",
      params: {},
    } as const;
    const response = {
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: request.requestId,
      ok: true,
      result: {},
    } as const;
    const health = {
      status: "ok",
      hostVersion: AGENT_HOST_VERSION,
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      schemaVersion: AGENT_HOST_SCHEMA_VERSION,
      hostId: "host-current-protocol",
      pid: 4319,
      startedAt: TIMESTAMP,
      database: "ready",
      lease: {
        held: true,
        epoch: 7,
        expiresAt: TIMESTAMP,
      },
    } as const;

    expect(rpcRequestSchema.safeParse(request).success).toBe(true);
    expect(rpcResponseSchema.safeParse(response).success).toBe(true);
    expect(agentHostSafeHealthSchema.safeParse(health).success).toBe(true);
    expect(
      rpcRequestSchema.safeParse({ ...request, protocolVersion: 5 }).success,
    ).toBe(false);
    expect(
      rpcResponseSchema.safeParse({ ...response, protocolVersion: 5 }).success,
    ).toBe(false);
    expect(
      agentHostSafeHealthSchema.safeParse({
        ...health,
        protocolVersion: 5,
      }).success,
    ).toBe(false);
  });

  it("accepts only the bounded remote authorization RPC payload", () => {
    const params = {
      tokenHash: HASH_A,
      csrfSecretHash: HASH_B,
      operation: "approval.r1.resolve",
      timestamp: TIMESTAMP,
      transportClass: "loopback",
      originVerified: true,
    } as const;

    expect(remoteOperationAuthorizeParamsSchema.safeParse(params).success).toBe(
      true,
    );
    expect(
      rpcRequestSchema.safeParse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "request-remote-authorization",
        method: "remote.operation.authorize",
        params,
      }).success,
    ).toBe(true);
    expect(
      remoteOperationAuthorizeParamsSchema.safeParse({
        ...params,
        accessToken: "raw-token-must-not-cross-rpc",
      }).success,
    ).toBe(false);
  });

  it("requires matching idempotency and Host-owned time for Schedule mutations", () => {
    const idempotencyKey = "schedule:pause:protocol";
    const params = {
      idempotencyKey,
      scheduleId: "schedule:protocol",
      expectedVersion: 2,
    };
    const request = {
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: "request-schedule-pause",
      method: "assistant.schedule.pause" as const,
      idempotencyKey,
      params,
    };
    expect(rpcRequestSchema.safeParse(request).success).toBe(true);
    expect(rpcRequestSchema.safeParse({
      ...request,
      idempotencyKey: undefined,
    }).success).toBe(false);
    const restore = {
      ...request,
      requestId: "request-schedule-restore",
      method: "assistant.schedule.restore" as const,
      idempotencyKey: "schedule:restore:protocol",
      params: {
        idempotencyKey: "schedule:restore:protocol",
        scheduleId: "schedule:protocol",
        expectedVersion: 3,
        scopeCommitment: {
          project: { version: 0, eligibilityHash: HASH_A },
          thread: {
            version: 0,
            eligibilityHash: HASH_B,
            projectId: "11111111-1111-4111-8111-111111111111",
          },
        },
      },
    };
    expect(rpcRequestSchema.safeParse(restore).success).toBe(true);
    expect(rpcRequestSchema.safeParse({
      ...restore,
      params: { ...restore.params, timestamp: TIMESTAMP },
    }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({
      ...restore,
      params: { ...restore.params, scopeCommitment: undefined },
    }).success).toBe(false);
    const restoreReplay = {
      ...restore,
      requestId: "request-schedule-restore-replay",
      method: "assistant.schedule.replay" as const,
      params: {
        action: "restored" as const,
        idempotencyKey: restore.idempotencyKey,
        scheduleId: restore.params.scheduleId,
        expectedVersion: restore.params.expectedVersion,
      },
    };
    expect(rpcRequestSchema.safeParse(restoreReplay).success).toBe(true);
    expect(rpcRequestSchema.safeParse({
      ...restoreReplay,
      params: {
        ...restoreReplay.params,
        scopeCommitment: restore.params.scopeCommitment,
      },
    }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({
      ...request,
      idempotencyKey: "schedule:pause:different",
    }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({
      ...request,
      params: { ...params, timestamp: TIMESTAMP },
    }).success).toBe(false);
    const replay = {
      ...request,
      requestId: "request-schedule-replay",
      method: "assistant.schedule.replay" as const,
      params: {
        action: "updated" as const,
        idempotencyKey,
        scheduleId: "schedule:protocol",
        expectedVersion: 1,
        operationIntentHash: HASH_A,
      },
    };
    expect(rpcRequestSchema.safeParse(replay).success).toBe(true);
    expect(rpcRequestSchema.safeParse({
      ...replay,
      idempotencyKey: "schedule:replay:different",
    }).success).toBe(false);
  });

  it("keeps Schedule trigger preview strict, content-free and non-mutating", () => {
    const request = {
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: "request-schedule-preview",
      method: "assistant.schedule.preview" as const,
      params: {
        trigger: {
          kind: "daily" as const,
          localTime: "09:00",
          timeZone: "Asia/Seoul",
        },
      },
    };

    expect(rpcRequestSchema.safeParse(request).success).toBe(true);
    expect(rpcRequestSchema.safeParse({
      ...request,
      params: { ...request.params, evaluatedAt: TIMESTAMP },
    }).success).toBe(false);
    for (const [field, value] of [
      ["instruction", "private task"],
      ["projectId", "11111111-1111-4111-8111-111111111111"],
      ["threadId", "22222222-2222-4222-8222-222222222222"],
      ["providerConnectionId", "provider-one"],
      ["modelProfileId", "model-one"],
      ["workspacePath", "C:\\private\\workspace"],
      ["credential", "private-secret"],
    ] as const) {
      expect(rpcRequestSchema.safeParse({
        ...request,
        params: { ...request.params, [field]: value },
      }).success).toBe(false);
    }
  });

  it("keeps Schedule lifecycle scope RPCs typed, private and Host-timestamped", () => {
    const idempotencyKey = "schedule:scope:prepare:protocol";
    const params = {
      idempotencyKey,
      operationId: "11111111-1111-4111-8111-111111111111",
      operationIntentHash: HASH_A,
      expectedStoreUpdatedAt: TIMESTAMP,
      sourceEligibilityHash: HASH_A,
      sourceEligible: true,
      sourceState: "active",
      targetEligibilityHash: HASH_B,
      targetEligible: false,
      scopeKind: "project" as const,
      projectId: "22222222-2222-4222-8222-222222222222",
      action: "archive" as const,
    };
    const request = {
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: "request-schedule-scope-prepare",
      method: "assistant.schedule.scope.prepare" as const,
      idempotencyKey,
      params,
    };

    expect(rpcRequestSchema.safeParse(request).success).toBe(true);
    expect(rpcRequestSchema.safeParse({
      ...request,
      idempotencyKey: "schedule:scope:prepare:different",
    }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({
      ...request,
      params: { ...params, timestamp: TIMESTAMP },
    }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({
      ...request,
      params: { ...params, workspacePath: "private-path" },
    }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: "request-schedule-scope-status",
      method: "assistant.schedule.scope.status",
      params: {
        scopeKind: "project",
        projectId: params.projectId,
      },
    }).success).toBe(true);
    expect(rpcRequestSchema.safeParse({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: "request-schedule-scope-pending",
      method: "assistant.schedule.scope.pending",
      params: { limit: 501 },
    }).success).toBe(false);
  });

  it("requires matching RPC and terminal idempotency keys", () => {
    const params = {
      protocolVersion: 1,
      terminalSessionId: "terminal-rpc-one",
      projectId: "project-one",
      workspaceBindingId: "workspace-one",
      workspaceBindingRevision: 3,
      shellProfileId: "powershell-default",
      relativeCwd: ".",
      dimensions: { columns: 120, rows: 36 },
      idempotencyKey: "terminal-create-rpc-0001",
    };
    const request = {
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: "request-terminal-create",
      method: "terminal.session.create",
      idempotencyKey: params.idempotencyKey,
      params,
    };

    expect(rpcRequestSchema.parse(request)).toEqual(request);
    expect(
      rpcRequestSchema.safeParse({
        ...request,
        idempotencyKey: "terminal-create-rpc-other",
      }).success,
    ).toBe(false);
    expect(
      rpcRequestSchema.safeParse({
        ...request,
        idempotencyKey: undefined,
      }).success,
    ).toBe(false);
    expect(
      rpcRequestSchema.safeParse({
        ...request,
        params: { ...params, executable: "powershell.exe" },
      }).success,
    ).toBe(false);
  });

  it("accepts only the exact current safe health contract", () => {
    const health = {
      status: "ok",
      hostVersion: AGENT_HOST_VERSION,
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      schemaVersion: AGENT_HOST_SCHEMA_VERSION,
      hostId: "host-runtime-1",
      pid: 4319,
      startedAt: TIMESTAMP,
      database: "ready",
      lease: {
        held: true,
        epoch: 7,
        expiresAt: TIMESTAMP,
      },
    } as const;

    expect(agentHostSafeHealthSchema.parse(health)).toEqual(health);
    expect(
      agentHostSafeHealthSchema.safeParse({
        ...health,
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION - 1,
      }).success,
    ).toBe(false);
    expect(
      agentHostSafeHealthSchema.safeParse({
        ...health,
        schemaVersion: AGENT_HOST_SCHEMA_VERSION - 1,
      }).success,
    ).toBe(false);
    expect(
      agentHostSafeHealthSchema.safeParse({
        ...health,
        hostVersion: `${AGENT_HOST_VERSION}-stale`,
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        schemaVersion: AGENT_HOST_SCHEMA_VERSION,
      }).success,
    ).toBe(false);
    expect(
      agentHostSafeHealthSchema.safeParse({
        ...health,
        unexpected: "must-not-cross-the-health-boundary",
      }).success,
    ).toBe(false);
    expect(
      agentHostSafeHealthSchema.safeParse({
        ...health,
        database: "degraded",
      }).success,
    ).toBe(false);
    expect(
      agentHostSafeHealthSchema.safeParse({
        ...health,
        status: "degraded",
        database: "degraded",
        lease: {
          held: false,
          epoch: 7,
        },
      }).success,
    ).toBe(false);
    expect(
      agentHostSafeHealthSchema.safeParse({
        ...health,
        lease: {
          held: true,
        },
      }).success,
    ).toBe(false);
  });

  it("accepts only safe immutable start provenance and requires RPC idempotency", () => {
    const params = runtimeStartParams();
    expect(runtimeSessionStartParamsSchema.parse(params)).toEqual(params);

    expect(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "request-runtime-start",
        method: "runtime.session.start",
        idempotencyKey: "runtime-start-key",
        params,
      }),
    ).toMatchObject({
      method: "runtime.session.start",
      idempotencyKey: "runtime-start-key",
    });

    expect(
      rpcRequestSchema.safeParse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "request-runtime-start",
        method: "runtime.session.start",
        params,
      }).success,
    ).toBe(false);

    const cancelParams = {
      sessionId: "runtime-session-1",
      generation: 1,
      expectedVersion: 3,
      expectedAgentSessionId: "agent-session-1",
      expectedPermissionPolicyHash: HASH_A,
      expectedWorkspaceBindingId: "workspace-binding-1",
    };
    expect(
      rpcRequestSchema.safeParse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "request-runtime-cancel",
        method: "runtime.session.cancel",
        params: cancelParams,
      }).success,
    ).toBe(false);
    expect(
      rpcRequestSchema.safeParse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "request-runtime-cancel",
        method: "runtime.session.cancel",
        idempotencyKey: "runtime-cancel-key",
        params: cancelParams,
      }).success,
    ).toBe(true);
  });

  it("requires explicit immutable result routing and fails closed for unbound Runtime Chat starts", () => {
    const params = runtimeStartParams();
    expect(params.resultConsumer).toBe("none");
    expect(
      runtimeSessionStartParamsSchema.safeParse({
        ...params,
        resultConsumer: undefined,
      }).success,
    ).toBe(false);
    expect(
      runtimeSessionStartParamsSchema.safeParse({
        ...params,
        resultConsumer: "legacy-unscoped",
      }).success,
    ).toBe(false);
    expect(
      runtimeSessionStartParamsSchema.safeParse({
        ...params,
        resultConsumer: "ari-runtime-chat-v1",
        attemptId: undefined,
      }).success,
    ).toBe(false);
    expect(
      runtimeSessionStartParamsSchema.safeParse({
        ...params,
        resultConsumer: "ari-runtime-chat-v1",
        agentSessionId: undefined,
      }).success,
    ).toBe(false);
    expect(
      runtimeSessionStartParamsSchema.safeParse({
        ...params,
        resultConsumer: "ari-runtime-chat-v1",
      }).success,
    ).toBe(true);
    expect(
      runtimeSessionStartParamsSchema.safeParse({
        ...params,
        toolGrant: ["web-search"],
      }).success,
    ).toBe(true);
    expect(
      runtimeSessionStartParamsSchema.safeParse({
        ...params,
        resultConsumer: "ari-runtime-chat-v1",
        toolGrant: ["web-search"],
      }).success,
    ).toBe(false);
    for (const toolGrant of [["shell"], ["web-search", "web-search"]]) {
      expect(
        runtimeSessionStartParamsSchema.safeParse({ ...params, toolGrant }).success,
      ).toBe(false);
    }
    expect(
      runtimeSessionRecordSchema.safeParse({
        ...runtimeSession(),
        resultConsumer: "legacy-unscoped",
      }).success,
    ).toBe(true);
  });

  it("accepts opaque idempotency identifiers and rejects secret-like or free-form values", () => {
    const params = runtimeStartParams();
    for (const idempotencyKey of [
      `${["s", "k"].join("")}-secret-looking-value`,
      "token:credential-looking-value",
      "prompt text is not an identifier",
      "short",
      "x".repeat(161),
    ]) {
      expect(
        rpcRequestSchema.safeParse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "request-idempotency-validation",
          method: "runtime.session.start",
          idempotencyKey,
          params,
        }).success,
      ).toBe(false);
    }
  });

  it.each([
    ["prompt", "raw prompt"],
    ["messages", [{ role: "user", content: "raw prompt" }]],
    ["argv", ["exec", "--json"]],
    ["cwd", "C:\\workspace"],
    ["environment", { HOME: "C:\\home" }],
    ["executable", "codex.exe"],
    ["credential", "credential-reference"],
    ["credentials", { token: "opaque" }],
    ["ownerId", "host-controlled-owner"],
    ["schedulerEpoch", 7],
    ["schedulerLeaseName", "host-scheduler"],
    ["generation", 1],
    ["canonicalWorkspace", "C:\\private\\workspace"],
    ["canonicalWorkspaceHash", HASH_A],
    ["canonicalWorkspaceByteCount", 20],
    ["workspaceProof", { canonicalWorkspaceHash: HASH_A }],
  ])("rejects start field smuggling through %s", (field, value) => {
    const params = { ...runtimeStartParams(), [field]: value };
    expect(runtimeSessionStartParamsSchema.safeParse(params).success).toBe(
      false,
    );
    expect(
      rpcRequestSchema.safeParse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: `request-smuggle-${field}`,
        method: "runtime.session.start",
        idempotencyKey: "runtime-start-key",
        params,
      }).success,
    ).toBe(false);
  });

  it("rejects malformed hashes, unsafe identifiers, sandbox escalation and invalid revisions", () => {
    const base = runtimeStartParams();
    for (const patch of [
      { promptHash: "not-a-sha256" },
      { permissionPolicyHash: HASH_A.toUpperCase() },
      { workspaceBindingId: "..\\outside" },
      { effectiveSandbox: "workspace-write" },
      { runtimeProfileRevision: 0 },
      { promptByteCount: 50 * 1024 * 1024 + 1 },
    ]) {
      expect(
        runtimeSessionStartParamsSchema.safeParse({ ...base, ...patch })
          .success,
      ).toBe(false);
    }
  });

  it("keeps get, output and cancel inputs strict and output reads bounded", () => {
    expect(
      runtimeSessionGetParamsSchema.parse({ sessionId: "runtime-session-1" }),
    ).toEqual({ sessionId: "runtime-session-1" });
    expect(
      runtimeSessionGetParamsSchema.safeParse({
        sessionId: "runtime-session-1",
        ownerId: "not-client-controlled",
      }).success,
    ).toBe(false);

    expect(
      runtimeSessionOutputParamsSchema.parse({
        sessionId: "runtime-session-1",
        generation: 1,
      }),
    ).toEqual({
      sessionId: "runtime-session-1",
      generation: 1,
      afterSequence: 0,
      limit: 100,
    });
    for (const limit of [0, 501]) {
      expect(
        runtimeSessionOutputParamsSchema.safeParse({
          sessionId: "runtime-session-1",
          generation: 1,
          limit,
        }).success,
      ).toBe(false);
    }
    expect(
      runtimeSessionOutputParamsSchema.safeParse({
        sessionId: "runtime-session-1",
        generation: 1,
        afterSequence: -1,
      }).success,
    ).toBe(false);

    expect(
      runtimeSessionCancelParamsSchema.parse({
        sessionId: "runtime-session-1",
        generation: 1,
        expectedVersion: 3,
        expectedAgentSessionId: "agent-session-1",
        expectedPermissionPolicyHash: HASH_A,
        expectedWorkspaceBindingId: "workspace-binding-1",
      }),
    ).toEqual({
      sessionId: "runtime-session-1",
      generation: 1,
      expectedVersion: 3,
      expectedAgentSessionId: "agent-session-1",
      expectedPermissionPolicyHash: HASH_A,
      expectedWorkspaceBindingId: "workspace-binding-1",
    });
    expect(
      runtimeSessionCancelParamsSchema.safeParse({
        sessionId: "runtime-session-1",
        generation: 1,
        expectedVersion: 3,
        expectedPermissionPolicyHash: HASH_A,
        expectedWorkspaceBindingId: "workspace-binding-1",
        schedulerEpoch: 2,
      }).success,
    ).toBe(false);
  });

  it("validates strict public session results without Host ownership fields", () => {
    const session = runtimeSession();
    expect(runtimeSessionRecordSchema.parse(session)).toEqual(session);
    expect(
      runtimeSessionStartResultSchema.parse({
        session,
        replayed: false,
      }),
    ).toEqual({ session, replayed: false });
    expect(runtimeSessionGetResultSchema.parse({ session })).toEqual({
      session,
    });
    expect(
      runtimeSessionCancelResultSchema.parse({
        session: { ...session, state: "cancelling" },
        cancellationRequested: true,
      }),
    ).toMatchObject({
      session: { state: "cancelling" },
      cancellationRequested: true,
    });

    for (const internalField of [
      { ownerId: "host-owner" },
      { schedulerEpoch: 8 },
      { schedulerLeaseName: "scheduler" },
    ]) {
      expect(
        runtimeSessionRecordSchema.safeParse({
          ...session,
          ...internalField,
        }).success,
      ).toBe(false);
    }
  });

  it("rejects inconsistent terminal metadata, output checkpoints and usage", () => {
    const base = runtimeSession();
    expect(
      runtimeSessionRecordSchema.safeParse({
        ...base,
        state: "completed",
        exitCode: 1,
      }).success,
    ).toBe(false);
    expect(
      runtimeSessionRecordSchema.safeParse({
        ...base,
        state: "completed",
        exitCode: 0,
      }).success,
    ).toBe(false);
    expect(
      runtimeSessionRecordSchema.safeParse({
        ...base,
        state: "completed",
        exitCode: 0,
        sanitizedFinalResponse: {
          text: " \n\t ",
          finishReason: "stop",
        },
      }).success,
    ).toBe(false);
    expect(
      runtimeSessionRecordSchema.safeParse({
        ...base,
        state: "interrupted",
      }).success,
    ).toBe(false);
    expect(
      runtimeSessionRecordSchema.safeParse({
        ...base,
        lastOutputSequence: 2,
        outputCheckpoint: { sequence: 3, hash: HASH_B },
      }).success,
    ).toBe(false);
    expect(
      runtimeSessionRecordSchema.safeParse({
        ...base,
        sanitizedReportedUsage: {
          source: "cli_reported",
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 12,
        },
      }).success,
    ).toBe(false);
  });

  it("validates bounded, internally consistent framed log pages", () => {
    const page = framedLogPage();
    expect(framedLogPageSchema.parse(page)).toEqual(page);

    expect(
      framedLogPageSchema.safeParse({
        ...page,
        nextSequence: 4,
      }).success,
    ).toBe(false);
    expect(
      framedLogPageSchema.safeParse({
        ...page,
        frames: [
          {
            ...page.frames[0],
            sessionId: "another-session",
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      framedLogPageSchema.safeParse({
        ...page,
        frames: [
          {
            ...page.frames[0],
            byteLength: 999,
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      framedLogPageSchema.safeParse({
        ...page,
        credential: "not-an-output-field",
      }).success,
    ).toBe(false);
    expect(
      framedLogPageSchema.safeParse({
        ...page,
        frames: [],
        cursor: { ...page.cursor, sequence: 0 },
        nextSequence: 1,
        gap: {
          reason: "checkpoint-hash-mismatch",
          expectedSequence: 2,
          actualSequence: 2,
          expectedHash: HASH_A,
          actualHash: HASH_B,
          byteOffset: 512,
        },
      }).success,
    ).toBe(true);
  });
});

describe("Agent Host protocol v9 outbox RPC contract", () => {
  it("defaults bounded list params and keeps list and ack requests strict", () => {
    expect(outboxListParamsSchema.parse({})).toEqual({
      afterSequence: 0,
      limit: 100,
    });
    expect(
      outboxAckParamsSchema.parse({
        sequence: 1,
      }),
    ).toEqual({ sequence: 1 });

    for (const params of [
      { afterSequence: -1 },
      { limit: 0 },
      { limit: 501 },
      { afterSequence: 0, limit: 100, prompt: "not permitted" },
    ]) {
      expect(outboxListParamsSchema.safeParse(params).success).toBe(false);
    }
    for (const params of [
      { sequence: 0 },
      { sequence: 1, publishedAt: TIMESTAMP },
    ]) {
      expect(outboxAckParamsSchema.safeParse(params).success).toBe(false);
    }

    expect(
      rpcRequestSchema.safeParse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "request-outbox-list",
        method: "outbox.list",
        params: { limit: 501 },
      }).success,
    ).toBe(false);
    expect(
      rpcRequestSchema.safeParse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "request-outbox-ack",
        method: "outbox.ack",
        params: { sequence: 1, extra: true },
      }).success,
    ).toBe(false);
    expect(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "request-runtime-terminal-outbox",
        method: "runtime.outbox.listTerminal",
        params: { afterSequence: 10, limit: 25 },
      }),
    ).toMatchObject({
      method: "runtime.outbox.listTerminal",
      params: { afterSequence: 10, limit: 25 },
    });
    expect(
      rpcRequestSchema.safeParse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "request-runtime-terminal-outbox-invalid",
        method: "runtime.outbox.listTerminal",
        params: { afterSequence: -1 },
      }).success,
    ).toBe(false);
  });

  it("validates strict, bounded event records and acknowledgement results", () => {
    const event = outboxEvent();
    expect(outboxEventRecordSchema.parse(event)).toEqual(event);
    expect(outboxListResultSchema.parse([event])).toEqual([event]);
    expect(outboxAckResultSchema.parse({ acknowledged: true })).toEqual({
      acknowledged: true,
    });
    expect(
      outboxAckResultSchema.safeParse({
        acknowledged: true,
        sequence: 1,
      }).success,
    ).toBe(false);

    for (const patch of [
      { sequence: 0 },
      { aggregateVersion: 0 },
      { eventId: "../unsafe" },
      { eventType: "runtime session completed" },
      { createdAt: "not-a-timestamp" },
      { publishedAt: "not-a-timestamp" },
      { ownerId: "host-internal-owner" },
    ]) {
      expect(
        outboxEventRecordSchema.safeParse({ ...event, ...patch }).success,
      ).toBe(false);
    }
  });

  it("rejects arbitrary prompt, path and credential-like payload structures", () => {
    const event = outboxEvent();
    const canary = "runtime-sensitive-canary";
    for (const payload of [
      { prompt: canary },
      { messages: [{ role: "user", content: canary }] },
      { workspacePath: "C:\\private\\workspace" },
      { detail: "C:\\private\\workspace" },
      { credential: canary },
      { detail: `Bearer ${canary}` },
      { nested: { apiKey: canary } },
    ]) {
      expect(
        outboxEventRecordSchema.safeParse({ ...event, payload }).success,
      ).toBe(false);
    }
  });

  it("rejects oversized, excessively deep and non-JSON payloads", () => {
    const event = outboxEvent();
    let deep: unknown = "leaf";
    for (let index = 0; index < 10; index += 1) {
      deep = { nested: deep };
    }

    for (const payload of [
      { detail: "x".repeat(17 * 1024) },
      deep,
      { invalid: Number.POSITIVE_INFINITY },
      { invalid: undefined },
      new Date(TIMESTAMP),
    ]) {
      expect(
        outboxEventRecordSchema.safeParse({ ...event, payload }).success,
      ).toBe(false);
    }
  });
});

describe("Agent Host protocol v9 terminal-consumer contract", () => {
  const tuple = {
    consumerId: "ari-runtime-chat-v1" as const,
    outboxSequence: 9,
    eventId: "event-terminal-9",
    aggregateId: "runtime-session-9",
    aggregateVersion: 4,
    claimOwnerId: "terminal-worker-1",
    claimNonce: "5fdd3db8-870c-4e40-bf2b-e112ad1a58db",
    deliveryVersion: 2,
  };

  it("keeps claim input bounded and validates the dedicated safe terminal payload", () => {
    expect(
      runtimeTerminalClaimDueParamsSchema.parse({
        consumerId: "ari-runtime-chat-v1",
        workerOwnerId: "terminal-worker-1",
      }),
    ).toEqual({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-1",
      limit: 25,
      claimLeaseMs: 30_000,
    });
    expect(
      runtimeTerminalClaimDueParamsSchema.safeParse({
        consumerId: "ari-runtime-chat-v1",
        workerOwnerId: "terminal-worker-1",
        limit: 1,
      }).success,
    ).toBe(false);
    const claim = {
      protocolVersion: 1 as const,
      ...tuple,
      eventType: "runtime.session.completed" as const,
      payload: {
        sessionId: "runtime-session-9",
        state: "completed" as const,
        generation: 1,
        exitCode: 0 as const,
      },
      resultConsumer: "ari-runtime-chat-v1" as const,
      claimExpiresAt: TIMESTAMP,
      attemptCount: 1,
    };
    expect(
      runtimeTerminalDeliveryClaimSchema.parse(claim),
    ).toEqual(claim);
    expect(
      runtimeTerminalClaimDueResultSchema.parse({
        protocolVersion: 1,
        consumerId: "ari-runtime-chat-v1",
        consumerVersion: 2,
        deliveries: [claim],
      }).deliveries,
    ).toHaveLength(1);

    for (const candidate of [
      {
        ...claim,
        eventType: "runtime.session.failed",
      },
      {
        ...claim,
        aggregateId: "runtime-session-other",
      },
      {
        ...claim,
        payload: {
          ...claim.payload,
          prompt: "must-not-cross-terminal-rpc",
        },
      },
    ]) {
      expect(
        runtimeTerminalDeliveryClaimSchema.safeParse(
          candidate,
        ).success,
      ).toBe(false);
    }
    expect(
      runtimeTerminalEventPayloadSchema.safeParse({
        sessionId: "runtime-session-9",
        state: "interrupted",
        generation: 1,
      }).success,
    ).toBe(false);
    expect(
      runtimeTerminalEventPayloadSchema.safeParse({
        sessionId: "runtime-session-9",
        state: "failed",
        generation: 1,
        failureCode: "runtime_failed_without_exit",
      }).success,
    ).toBe(true);
    expect(
      runtimeTerminalEventPayloadSchema.safeParse({
        sessionId: "runtime-session-9",
        state: "cancelled",
        generation: 1,
        failureCode: "legacy_cancel_reason",
      }).success,
    ).toBe(true);
  });

  it("requires an exact claim capability for ack/defer and exposes only aggregate status", () => {
    expect(runtimeTerminalAckParamsSchema.parse(tuple)).toEqual(
      tuple,
    );
    expect(
      runtimeTerminalAckResultSchema.parse({
        acknowledged: true,
        replayed: false,
        deliveryVersion: 3,
      }),
    ).toMatchObject({ acknowledged: true });
    expect(
      runtimeTerminalDeferParamsSchema.parse({
        ...tuple,
        failureCode: "store_io_transient",
      }),
    ).toMatchObject({ failureCode: "store_io_transient" });
    expect(
      runtimeTerminalDeferResultSchema.parse({
        deferred: true,
        replayed: false,
        deliveryVersion: 3,
        attemptCount: 1,
        nextAttemptAt: TIMESTAMP,
        failureCode: "store_io_transient",
      }),
    ).toMatchObject({ deferred: true });
    expect(
      runtimeTerminalDeferParamsSchema.safeParse({
        ...tuple,
        failureCode: "C:\\private\\failure",
      }).success,
    ).toBe(false);
    expect(
      runtimeTerminalConsumerStatusParamsSchema.parse({
        consumerId: "ari-runtime-chat-v1",
      }),
    ).toEqual({ consumerId: "ari-runtime-chat-v1" });
    expect(
      runtimeTerminalConsumerStatusResultSchema.parse({
        protocolVersion: 1,
        consumerId: "ari-runtime-chat-v1",
        consumerState: "active",
        consumerVersion: 3,
        counts: {
          pending: 1,
          claimed: 0,
          deferred: 1,
          acknowledged: 2,
        },
        failureCounts: {
          binding_missing: 0,
          malformed_payload: 0,
          provenance_mismatch: 0,
          store_io_transient: 1,
          version_mismatch: 0,
        },
        oldestDueAgeMs: 500,
        nextRetryAt: TIMESTAMP,
      }),
    ).toMatchObject({
      counts: { pending: 1, acknowledged: 2 },
    });
  });

  it("negotiates protocol v9 and rejects v8 envelopes for every terminal method", () => {
    for (const [method, params] of [
      [
        "runtime.terminal.claimDue",
        {
          consumerId: "ari-runtime-chat-v1",
          workerOwnerId: "terminal-worker-1",
        },
      ],
      ["runtime.terminal.ack", tuple],
      [
        "runtime.terminal.defer",
        { ...tuple, failureCode: "binding_missing" },
      ],
      [
        "runtime.terminal.consumerStatus",
        { consumerId: "ari-runtime-chat-v1" },
      ],
    ] as const) {
      expect(
        rpcRequestSchema.safeParse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: `request-${method}`,
          method,
          params,
        }).success,
      ).toBe(true);
      expect(
        rpcRequestSchema.safeParse({
          protocolVersion: 7,
          requestId: `request-old-${method}`,
          method,
          params,
        }).success,
      ).toBe(false);
    }
  });
});

function runtimeStartParams(): RuntimeSessionStartParams {
  return {
    sessionId: "runtime-session-1",
    runtimeKind: "codex-cli",
    resultConsumer: "none",
    projectId: "project-1",
    threadId: "thread-1",
    runId: "run-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    agentSessionId: "agent-session-1",
    runtimeProfileId: "runtime-profile-1",
    runtimeProfileRevision: 2,
    modelProfileId: "model-profile-1",
    modelProfileRevision: 3,
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "medium",
    resolvedReasoning: "medium",
    workspaceBindingId: "workspace-binding-1",
    permissionPolicyId: "permission-policy-1",
    permissionPolicyHash: HASH_A,
    effectiveSandbox: "read-only",
    promptHash: HASH_B,
    promptByteCount: 42,
  };
}

function outboxEvent() {
  return {
    sequence: 1,
    eventId: "event-1",
    aggregateType: "runtime-session",
    aggregateId: "runtime-session-1",
    aggregateVersion: 4,
    eventType: "runtime.session.completed",
    payload: {
      sessionId: "runtime-session-1",
      state: "completed",
      generation: 1,
      exitCode: 0,
    },
    createdAt: TIMESTAMP,
  };
}

function runtimeSession(): RuntimeSessionRecordDto {
  return {
    ...runtimeStartParams(),
    generation: 1,
    state: "queued",
    version: 1,
    lastOutputSequence: 1,
    outputCheckpoint: { sequence: 1, hash: HASH_A },
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  };
}

function framedLogPage() {
  const payload = "safe output";
  return {
    sessionId: "runtime-session-1",
    generation: 1,
    frames: [
      {
        sessionId: "runtime-session-1",
        generation: 1,
        sequence: 1,
        kind: "message" as const,
        byteLength: Buffer.byteLength(payload, "utf8"),
        sha256: HASH_A,
        payload,
      },
    ],
    cursor: {
      sessionId: "runtime-session-1",
      generation: 1,
      sequence: 1,
    },
    nextSequence: 2,
    hasMore: false,
    tornTail: false,
  };
}
