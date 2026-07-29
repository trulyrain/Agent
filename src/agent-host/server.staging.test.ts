import { createHash } from "node:crypto";
import http from "node:http";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AgentHostClient,
  AgentHostClientError,
} from "@/server/agent-host/client";

import { payloadHash, sha256 } from "./canonical";
import { AgentHostDatabase } from "./database";
import type { RuntimeSessionStartParams } from "./protocol";
import { AgentHostServer } from "./server";
import { RuntimeInputBroker } from "./runtime/input-broker";
import { RuntimeLaunchTicketRegistry } from "./runtime/launch-ticket";
import {
  encodeRuntimeStageEnvelope,
  MAX_RUNTIME_STAGE_ENVELOPE_BYTES,
  RUNTIME_STAGE_CONTENT_TYPE,
  RUNTIME_STAGE_ENDPOINT,
} from "./runtime/stage-envelope";
import {
  RuntimeStageCoordinator,
  type RuntimeStageMetadata,
} from "./runtime/stage-coordinator";
import type {
  RuntimeOutputSink,
  RuntimeProcessExit,
  RuntimeProcessHandle,
  RuntimeProcessSupervisor,
  SafeRuntimeLaunchSpec,
} from "./runtime/supervisor";

const TOKEN = "runtime-staging-server-token-00000000000000000000";
const resources: Array<{
  server?: AgentHostServer;
  database?: AgentHostDatabase;
  coordinator?: RuntimeStageCoordinator;
  directory?: string;
}> = [];

afterEach(async () => {
  while (resources.length) {
    const resource = resources.pop();
    if (!resource) continue;
    if (resource.server) await resource.server.close();
    resource.coordinator?.clear();
    resource.database?.close();
    if (resource.directory) {
      await rm(resource.directory, { recursive: true, force: true });
    }
  }
});

describe("AgentHostServer Runtime staging", () => {
  it("authenticates an exact stage replay without mutating the caller or persisting prompt/path", async () => {
    const fixture = await runningStagingServer();
    const request = runtimeStageRequest(fixture.workspace);
    const promptBefore = Buffer.from(request.promptBytes);
    const client = new AgentHostClient({
      baseUrl: fixture.server.url,
      token: TOKEN,
    });

    const first = await client.stageRuntimeSession(
      request.metadata,
      request.promptBytes,
    );
    const replay = await client.stageRuntimeSession(
      structuredClone(request.metadata),
      request.promptBytes,
    );

    expect(first.replayed).toBe(false);
    expect(replay).toEqual({ ...first, replayed: true });
    expect(request.promptBytes).toEqual(promptBefore);
    expect(fixture.inputBroker.size).toBe(1);
    expect(fixture.launchTickets.size).toBe(1);
    expect(fixture.coordinator.size).toBe(1);
    expect(
      fixture.database.getRuntimeSession(request.metadata.start.sessionId),
    ).toBeUndefined();
    expect(
      fixture.database.getJob(
        `runtime:${request.metadata.start.sessionId}`,
      ),
    ).toBeUndefined();

    const responseText = JSON.stringify({ first, replay });
    expect(responseText).not.toContain(request.promptText);
    expect(responseText).not.toContain(fixture.workspace);
    expect(responseText).not.toContain(fixture.root);
    await expectDatabaseNotToContain(
      fixture.database,
      request.promptText,
      fixture.workspace,
      fixture.root,
    );

    promptBefore.fill(0);
    request.promptBytes.fill(0);
  });

  it("rejects sibling, cache, and nested paths instead of treating root containment as project authorization", async () => {
    const fixture = await runningStagingServer();
    const client = new AgentHostClient({
      baseUrl: fixture.server.url,
      token: TOKEN,
    });
    const candidates = [
      path.join(
        fixture.root,
        "projects",
        "project-stage-http-other",
      ),
      path.join(fixture.root, "cache"),
      path.join(fixture.workspace, "files"),
    ];
    await Promise.all(
      candidates.map((candidate) => mkdir(candidate, { recursive: true })),
    );

    for (const [index, workspacePath] of candidates.entries()) {
      const request = runtimeStageRequest(
        await realpath(workspacePath),
        `runtime-stage-http-project-mismatch-${index + 1}`,
      );
      const promptBefore = Buffer.from(request.promptBytes);
      try {
        const result = client.stageRuntimeSession(
          request.metadata,
          request.promptBytes,
        );
        await expect(result).rejects.toMatchObject({
          code: "runtime_workspace_project_mismatch",
          status: 403,
        } satisfies Partial<AgentHostClientError>);
        await expect(result).rejects.not.toThrow(request.promptText);
        await expect(result).rejects.not.toThrow(workspacePath);
        expect(request.promptBytes).toEqual(promptBefore);
        expect(
          fixture.database.getRuntimeSession(
            request.metadata.start.sessionId,
          ),
        ).toBeUndefined();
      } finally {
        promptBefore.fill(0);
        request.promptBytes.fill(0);
      }
    }

    expect(fixture.coordinator.size).toBe(0);
    expect(fixture.inputBroker.size).toBe(0);
    expect(fixture.launchTickets.size).toBe(0);
    expect(fixture.supervisor.startCount).toBe(0);
    expect(fixture.database.listOutbox(0, 100)).toEqual([]);
  });

  it("discards only an exact safe receipt and leaves a mismatched stage intact", async () => {
    const fixture = await runningStagingServer();
    const client = new AgentHostClient({
      baseUrl: fixture.server.url,
      token: TOKEN,
    });
    const discardedRequest = runtimeStageRequest(
      fixture.workspace,
      "runtime-stage-http-discard-1",
    );
    const discardedBefore = Buffer.from(
      discardedRequest.promptBytes,
    );
    const stagedForDiscard = await client.stageRuntimeSession(
      discardedRequest.metadata,
      discardedRequest.promptBytes,
    );

    const discarded = await client.discardRuntimeStage({
      schemaVersion: 1,
      sessionId: stagedForDiscard.receipt.sessionId,
      metadataHash: stagedForDiscard.receipt.metadataHash,
    });
    const repeated = await client.discardRuntimeStage({
      schemaVersion: 1,
      sessionId: stagedForDiscard.receipt.sessionId,
      metadataHash: stagedForDiscard.receipt.metadataHash,
    });

    expect(discarded).toEqual({ discarded: true });
    expect(repeated).toEqual({ discarded: false });
    expect(discardedRequest.promptBytes).toEqual(discardedBefore);
    expect(fixture.inputBroker.size).toBe(0);
    expect(fixture.launchTickets.size).toBe(0);
    await expect(
      client.startRuntimeSession(
        discardedRequest.metadata.start,
        "runtime-stage-http-discarded-start-0001",
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_unavailable",
      status: 410,
    } satisfies Partial<AgentHostClientError>);
    expect(
      fixture.database.getRuntimeSession(
        discardedRequest.metadata.start.sessionId,
      ),
    ).toBeUndefined();
    expect(fixture.supervisor.startCount).toBe(0);

    const mismatchRequest = runtimeStageRequest(
      fixture.workspace,
      "runtime-stage-http-discard-mismatch-1",
    );
    const mismatchBefore = Buffer.from(mismatchRequest.promptBytes);
    const stagedForMismatch = await client.stageRuntimeSession(
      mismatchRequest.metadata,
      mismatchRequest.promptBytes,
    );
    const mismatchedHash =
      stagedForMismatch.receipt.metadataHash[0] === "a"
        ? `b${stagedForMismatch.receipt.metadataHash.slice(1)}`
        : `a${stagedForMismatch.receipt.metadataHash.slice(1)}`;

    await expect(
      client.discardRuntimeStage({
        schemaVersion: 1,
        sessionId: stagedForMismatch.receipt.sessionId,
        metadataHash: mismatchedHash,
      }),
    ).rejects.toMatchObject({
      code: "runtime_stage_mismatch",
      status: 409,
    } satisfies Partial<AgentHostClientError>);
    expect(mismatchRequest.promptBytes).toEqual(mismatchBefore);
    expect(fixture.inputBroker.size).toBe(1);
    expect(fixture.launchTickets.size).toBe(1);
    expect(() =>
      fixture.coordinator.assertStartAuthorized(
        mismatchRequest.metadata.start,
      ),
    ).not.toThrow();

    const exactCleanup = await client.discardRuntimeStage({
      schemaVersion: 1,
      sessionId: stagedForMismatch.receipt.sessionId,
      metadataHash: stagedForMismatch.receipt.metadataHash,
    });
    expect(exactCleanup).toEqual({ discarded: true });
    expect(fixture.inputBroker.size).toBe(0);
    expect(fixture.launchTickets.size).toBe(0);

    const responseText = JSON.stringify({
      stagedForDiscard,
      discarded,
      repeated,
      stagedForMismatch,
      exactCleanup,
    });
    expect(responseText).not.toContain(
      discardedRequest.promptText,
    );
    expect(responseText).not.toContain(mismatchRequest.promptText);
    expect(responseText).not.toContain(fixture.workspace);
    expect(responseText).not.toContain(fixture.root);

    discardedBefore.fill(0);
    mismatchBefore.fill(0);
    discardedRequest.promptBytes.fill(0);
    mismatchRequest.promptBytes.fill(0);
  });

  it("binds the response to an immutable metadata snapshot when the caller mutates its object", async () => {
    const fixture = await runningStagingServer();
    const request = runtimeStageRequest(
      fixture.workspace,
      "runtime-stage-http-snapshot-1",
    );
    const original = structuredClone(request.metadata);
    const client = new AgentHostClient({
      baseUrl: fixture.server.url,
      token: TOKEN,
    });

    try {
      const pending = client.stageRuntimeSession(
        request.metadata,
        request.promptBytes,
      );
      request.metadata.agentDefinitionRevision += 1;
      request.metadata.start.modelProfileRevision += 1;

      await expect(pending).resolves.toMatchObject({
        receipt: {
          sessionId: original.start.sessionId,
          agentDefinitionRevision:
            original.agentDefinitionRevision,
          metadataHash: payloadHash(original),
        },
        replayed: false,
      });
      expect(request.metadata).not.toEqual(original);
      expect(fixture.coordinator.size).toBe(1);
    } finally {
      request.promptBytes.fill(0);
    }
  });

  it("normalizes explicit undefined optional start keys before canonical receipt comparison", async () => {
    const fixture = await runningStagingServer();
    const request = runtimeStageRequest(
      fixture.workspace,
      "runtime-stage-http-undefined-1",
    );
    Object.assign(request.metadata.start, {
      runId: undefined,
      taskId: undefined,
      agentSessionId: undefined,
    });
    const normalized = structuredClone(request.metadata);
    delete normalized.start.runId;
    delete normalized.start.taskId;
    delete normalized.start.agentSessionId;
    const client = new AgentHostClient({
      baseUrl: fixture.server.url,
      token: TOKEN,
    });

    try {
      expect(Object.hasOwn(request.metadata.start, "runId")).toBe(true);
      await expect(
        client.stageRuntimeSession(
          request.metadata,
          request.promptBytes,
        ),
      ).resolves.toMatchObject({
        receipt: {
          sessionId: request.metadata.start.sessionId,
          promptHash: request.metadata.start.promptHash,
          metadataHash: payloadHash(normalized),
        },
        replayed: false,
      });
      expect(fixture.coordinator.size).toBe(1);
    } finally {
      request.promptBytes.fill(0);
    }
  });

  it("rejects unauthenticated, wrong-content-type, and oversized stage requests before staging", async () => {
    const fixture = await runningStagingServer();
    const request = runtimeStageRequest(
      fixture.workspace,
      "runtime-stage-http-reject-1",
    );
    const promptBefore = Buffer.from(request.promptBytes);
    const envelope = encodeRuntimeStageEnvelope(
      request.metadata,
      request.promptBytes,
    );

    try {
      const unauthorized = await fetch(
        `${fixture.server.url}${RUNTIME_STAGE_ENDPOINT}`,
        {
          method: "POST",
          headers: {
            "Content-Type": RUNTIME_STAGE_CONTENT_TYPE,
            "Content-Length": String(envelope.byteLength),
          },
          body: byteView(envelope),
        },
      );
      const unauthorizedText = await unauthorized.text();
      expect(unauthorized.status).toBe(401);
      expect(unauthorizedText).not.toContain(request.promptText);
      expect(unauthorizedText).not.toContain(fixture.workspace);

      const wrongContentType = await fetch(
        `${fixture.server.url}${RUNTIME_STAGE_ENDPOINT}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            "Content-Type": "application/octet-stream",
            "Content-Length": String(envelope.byteLength),
          },
          body: byteView(envelope),
        },
      );
      const wrongContentTypeText = await wrongContentType.text();
      expect(wrongContentType.status).toBe(415);
      expect(wrongContentTypeText).not.toContain(request.promptText);
      expect(wrongContentTypeText).not.toContain(fixture.workspace);

      const tooLarge = await requestWithoutBody(
        `${fixture.server.url}${RUNTIME_STAGE_ENDPOINT}`,
        {
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            "Content-Type": RUNTIME_STAGE_CONTENT_TYPE,
            "Content-Length": String(
              MAX_RUNTIME_STAGE_ENVELOPE_BYTES + 1,
            ),
          },
        },
      );
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.headers.connection).toBe("close");
      expect(tooLarge.body).not.toContain(request.promptText);
      expect(tooLarge.body).not.toContain(fixture.workspace);

      expect(request.promptBytes).toEqual(promptBefore);
      expect(fixture.coordinator.size).toBe(0);
      expect(fixture.inputBroker.size).toBe(0);
      expect(fixture.launchTickets.size).toBe(0);
      expect(
        fixture.database.getRuntimeSession(
          request.metadata.start.sessionId,
        ),
      ).toBeUndefined();
    } finally {
      envelope.fill(0);
      promptBefore.fill(0);
      request.promptBytes.fill(0);
    }
  });

  it("rejects a new start without a stage and leaves the durable database empty", async () => {
    const fixture = await runningStagingServer();
    const request = runtimeStageRequest(
      fixture.workspace,
      "runtime-stage-http-missing-1",
    );
    const client = new AgentHostClient({
      baseUrl: fixture.server.url,
      token: TOKEN,
    });

    await expect(
      client.startRuntimeSession(
        request.metadata.start,
        "runtime-stage-http-missing-start-0001",
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_unavailable",
      status: 410,
    } satisfies Partial<AgentHostClientError>);

    expect(fixture.supervisor.startCount).toBe(0);
    expect(
      fixture.database.getRuntimeSession(request.metadata.start.sessionId),
    ).toBeUndefined();
    expect(
      fixture.database.getJob(
        `runtime:${request.metadata.start.sessionId}`,
      ),
    ).toBeUndefined();
    expect(fixture.database.listOutbox(0, 100)).toEqual([]);

    request.promptBytes.fill(0);
  });

  it("fails closed when explicit server staging differs from supervisor-owned staging", async () => {
    const fixture = await runningStagingServer();
    const otherInputBroker = new RuntimeInputBroker({
      ttlMs: 60_000,
    });
    const otherLaunchTickets = new RuntimeLaunchTicketRegistry({
      canonicalWorkspaceRoot: fixture.root,
      realpath,
      ttlMs: 60_000,
    });
    const otherCoordinator = new RuntimeStageCoordinator({
      inputBroker: otherInputBroker,
      launchTickets: otherLaunchTickets,
    });

    expect(
      () =>
        new AgentHostServer({
          database: fixture.database,
          token: TOKEN,
          hostId: "host-runtime-staging-mismatch",
          port: 0,
          runtimeDirectory: path.join(
            path.dirname(fixture.database.filePath),
            "mismatched-runtime",
          ),
          runtimeSupervisor: fixture.supervisor,
          runtimeStaging: otherCoordinator,
        }),
    ).toThrow(
      expect.objectContaining({
        code: "invalid_configuration",
        status: 500,
      }),
    );
    expect(fixture.supervisor.runtimeStaging).toBe(
      fixture.coordinator,
    );
    expect(otherCoordinator.size).toBe(0);
    expect(otherInputBroker.size).toBe(0);
    expect(otherLaunchTickets.size).toBe(0);
    otherCoordinator.clear();
  });

  it("consumes one exact stage for one process and allows only exact durable start replay", async () => {
    const fixture = await runningStagingServer();
    const request = runtimeStageRequest(
      fixture.workspace,
      "runtime-stage-http-start-1",
    );
    const promptBefore = Buffer.from(request.promptBytes);
    const client = new AgentHostClient({
      baseUrl: fixture.server.url,
      token: TOKEN,
    });

    const staged = await client.stageRuntimeSession(
      request.metadata,
      request.promptBytes,
    );
    const started = await client.startRuntimeSession(
      request.metadata.start,
      "runtime-stage-http-start-command-0001",
    );
    const replay = await client.startRuntimeSession(
      request.metadata.start,
      "runtime-stage-http-start-command-0001",
    );

    expect(staged.replayed).toBe(false);
    expect(started.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.session).toEqual(started.session);
    expect(fixture.supervisor.startCount).toBe(1);
    expect(fixture.supervisor.lastPromptHash).toBe(
      request.metadata.start.promptHash,
    );
    expect(fixture.supervisor.lastPromptByteCount).toBe(
      request.promptBytes.byteLength,
    );
    expect(fixture.supervisor.lastWorkspace).toBe(fixture.workspace);
    expect(request.promptBytes).toEqual(promptBefore);
    expect(fixture.inputBroker.size).toBe(0);

    await expect(
      client.startRuntimeSession(
        {
          ...request.metadata.start,
          modelProfileRevision:
            request.metadata.start.modelProfileRevision + 1,
        },
        "runtime-stage-http-start-drift-0001",
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_mismatch",
      status: 409,
    } satisfies Partial<AgentHostClientError>);
    expect(fixture.supervisor.startCount).toBe(1);
    expect(
      fixture.database.getRuntimeSession(request.metadata.start.sessionId),
    ).toMatchObject({
      sessionId: request.metadata.start.sessionId,
      modelProfileRevision:
        request.metadata.start.modelProfileRevision,
      promptHash: request.metadata.start.promptHash,
      promptByteCount: request.metadata.start.promptByteCount,
    });

    const safeProjection = JSON.stringify({
      staged,
      started,
      replay,
      session: fixture.database.getRuntimeSession(
        request.metadata.start.sessionId,
      ),
      outbox: fixture.database.listOutbox(0, 100),
    });
    expect(safeProjection).not.toContain(request.promptText);
    expect(safeProjection).not.toContain(fixture.workspace);
    expect(safeProjection).not.toContain(fixture.root);
    await expectDatabaseNotToContain(
      fixture.database,
      request.promptText,
      fixture.workspace,
      fixture.root,
    );

    promptBefore.fill(0);
    request.promptBytes.fill(0);
  });
});

class StagedFakeSupervisor implements RuntimeProcessSupervisor {
  startCount = 0;
  lastPromptHash?: string;
  lastPromptByteCount?: number;
  lastWorkspace?: string;

  constructor(readonly runtimeStaging: RuntimeStageCoordinator) {}

  available(): boolean {
    return true;
  }

  async start(
    launch: SafeRuntimeLaunchSpec,
    sink: RuntimeOutputSink,
  ): Promise<RuntimeProcessHandle> {
    return this.runtimeStaging.consume(
      launch,
      async (prompt, workspaceClaim) => {
        this.startCount += 1;
        this.lastPromptHash = createHash("sha256")
          .update(prompt)
          .digest("hex");
        this.lastPromptByteCount = prompt.byteLength;
        const workspace = workspaceClaim.takeCanonicalWorkspace();
        this.lastWorkspace = workspace.canonicalWorkspace;
        sink.registerSensitiveInput({
          promptBytes: prompt,
          workspace,
        });

        let settled = false;
        let resolveCompletion!: (exit: RuntimeProcessExit) => void;
        const completion = new Promise<RuntimeProcessExit>((resolve) => {
          resolveCompletion = resolve;
        });
        return {
          processId: 6_200 + this.startCount,
          completion,
          cancel: async () => {
            if (settled) return;
            settled = true;
            resolveCompletion({
              exitCode: 130,
              failureCode: "runtime_cancelled",
              sanitizedFailureDetail:
                "The staged fake process was cancelled.",
            });
          },
        };
      },
    );
  }
}

async function runningStagingServer() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-runtime-staging-http-"),
  );
  const managedRoot = path.join(directory, "managed-workspaces");
  const workspacePath = path.join(
    managedRoot,
    "projects",
    "project-stage-http",
  );
  await mkdir(workspacePath, { recursive: true });
  const root = await realpath(managedRoot);
  const workspace = await realpath(workspacePath);
  const database = new AgentHostDatabase(
    path.join(directory, "host.db"),
  );
  const inputBroker = new RuntimeInputBroker({
    ttlMs: 60_000,
  });
  const launchTickets = new RuntimeLaunchTicketRegistry({
    canonicalWorkspaceRoot: root,
    realpath,
    ttlMs: 60_000,
  });
  const coordinator = new RuntimeStageCoordinator({
    inputBroker,
    launchTickets,
  });
  const supervisor = new StagedFakeSupervisor(coordinator);
  const server = new AgentHostServer({
    database,
    token: TOKEN,
    hostId: "host-runtime-staging-http",
    port: 0,
    leaseTtlMs: 60_000,
    runtimeDirectory: path.join(directory, "runtime"),
    runtimeSupervisor: supervisor,
    runtimeStaging: coordinator,
  });
  resources.push({ server, database, coordinator, directory });
  await server.start();
  return {
    server,
    database,
    coordinator,
    inputBroker,
    launchTickets,
    supervisor,
    root,
    workspace,
  };
}

function runtimeStageRequest(
  workspacePath: string,
  sessionId = "runtime-stage-http-success-1",
): {
  promptText: string;
  promptBytes: Buffer;
  metadata: RuntimeStageMetadata;
} {
  const promptText =
    `private staged prompt canary for ${sessionId} 8f1f7d2a`;
  const promptBytes = Buffer.from(promptText, "utf8");
  const start: RuntimeSessionStartParams = {
    sessionId,
    runtimeKind: "codex-cli",
    resultConsumer: "none",
    projectId: "project-stage-http",
    threadId: `thread-${sessionId}`,
    attemptId: `response-${sessionId}`,
    agentSessionId: `agent-session-${sessionId}`,
    runtimeProfileId: "runtime-profile-stage-http",
    runtimeProfileRevision: 2,
    modelProfileId: "model-profile-stage-http",
    modelProfileRevision: 4,
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "high",
    resolvedReasoning: "high",
    workspaceBindingId: "workspace-binding-stage-http",
    permissionPolicyId: "policy:default:ask",
    permissionPolicyHash: sha256("staging HTTP read-only policy"),
    effectiveSandbox: "read-only",
    promptHash: createHash("sha256")
      .update(promptBytes)
      .digest("hex"),
    promptByteCount: promptBytes.byteLength,
  };
  return {
    promptText,
    promptBytes,
    metadata: {
      schemaVersion: 1,
      start,
      generation: 1,
      responseId: `response-${sessionId}`,
      agentDefinitionId: "agent-definition-stage-http",
      agentDefinitionRevision: 3,
      workspaceBindingRevision: 5,
      workspacePath,
    },
  };
}

async function expectDatabaseNotToContain(
  database: AgentHostDatabase,
  ...canaries: string[]
): Promise<void> {
  for (const suffix of ["", "-wal"]) {
    let contents: Buffer | undefined;
    try {
      contents = await readFile(`${database.filePath}${suffix}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    try {
      for (const canary of canaries) {
        const needle = Buffer.from(canary, "utf8");
        try {
          expect(contents.includes(needle)).toBe(false);
        } finally {
          needle.fill(0);
        }
      }
    } finally {
      contents.fill(0);
    }
  }
}

function byteView(buffer: Buffer): Uint8Array<ArrayBuffer> {
  const backing = buffer.buffer;
  if (!(backing instanceof ArrayBuffer)) {
    throw new Error("The test buffer is not backed by ArrayBuffer.");
  }
  return new Uint8Array(
    backing,
    buffer.byteOffset,
    buffer.byteLength,
  );
}

function requestWithoutBody(
  url: string,
  options: {
    headers: http.OutgoingHttpHeaders;
  },
): Promise<{
  status: number | undefined;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      {
        method: "POST",
        headers: options.headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("error", reject);
        response.once("end", () => {
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    request.once("error", reject);
    request.end();
  });
}
