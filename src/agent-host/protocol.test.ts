import { describe, expect, it } from "vitest";

import {
  AGENT_HOST_PROTOCOL_VERSION,
  AGENT_HOST_SCHEMA_VERSION,
  framedLogPageSchema,
  rpcMethodSchema,
  rpcRequestSchema,
  runtimeSessionCancelParamsSchema,
  runtimeSessionCancelResultSchema,
  runtimeSessionGetParamsSchema,
  runtimeSessionGetResultSchema,
  runtimeSessionOutputParamsSchema,
  runtimeSessionRecordSchema,
  runtimeSessionStartParamsSchema,
  runtimeSessionStartResultSchema,
  type RuntimeSessionRecordDto,
  type RuntimeSessionStartParams,
} from "./protocol";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const TIMESTAMP = "2026-07-17T01:02:03.000Z";

describe("Agent Host protocol v2 runtime contract", () => {
  it("preserves existing RPC methods and adds the four runtime session methods", () => {
    expect(AGENT_HOST_PROTOCOL_VERSION).toBe(2);
    expect(AGENT_HOST_SCHEMA_VERSION).toBe(2);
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
      ]),
    );
  });

  it("accepts only safe immutable start provenance and requires RPC idempotency", () => {
    const params = runtimeStartParams();
    expect(runtimeSessionStartParamsSchema.parse(params)).toEqual(params);

    expect(
      rpcRequestSchema.parse({
        protocolVersion: 2,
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
        protocolVersion: 2,
        requestId: "request-runtime-start",
        method: "runtime.session.start",
        params,
      }).success,
    ).toBe(false);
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
          protocolVersion: 2,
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
  ])("rejects start field smuggling through %s", (field, value) => {
    const params = { ...runtimeStartParams(), [field]: value };
    expect(runtimeSessionStartParamsSchema.safeParse(params).success).toBe(
      false,
    );
    expect(
      rpcRequestSchema.safeParse({
        protocolVersion: 2,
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
      }),
    ).toEqual({ sessionId: "runtime-session-1", generation: 1 });
    expect(
      runtimeSessionCancelParamsSchema.safeParse({
        sessionId: "runtime-session-1",
        generation: 1,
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
  });
});

function runtimeStartParams(): RuntimeSessionStartParams {
  return {
    sessionId: "runtime-session-1",
    runtimeKind: "codex-cli",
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
