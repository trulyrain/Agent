import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { sha256 } from "../canonical";
import {
  CodexJsonlRuntimeSupervisor,
  type CodexProcessSpawner,
  type CodexSpawnRequest,
  type SpawnedCodexProcess,
} from "./codex-supervisor";
import { RuntimeInputBroker } from "./input-broker";
import { RuntimeLaunchTicketRegistry } from "./launch-ticket";
import { RuntimeStageCoordinator } from "./stage-coordinator";
import type {
  RuntimeOutputSensitiveInput,
  RuntimeOutputSink,
  RuntimeProcessExit,
  SafeRuntimeLaunchSpec,
} from "./supervisor";
import { RuntimePreSpawnError } from "./supervisor";

describe("CodexJsonlRuntimeSupervisor", () => {
  it("uses fixed argv, allowlisted env, canonical cwd, stdin prompt, and async output", async () => {
    const fixture = await supervisorFixture();
    const handle = await fixture.supervisor.start(fixture.launch, fixture.sink);

    expect(fixture.spawnRequests).toHaveLength(1);
    const request = fixture.spawnRequests[0];
    expect(request).toMatchObject({
      executable: fixture.executable,
      cwd: fixture.workspace,
      shell: false,
      detached: process.platform !== "win32",
    });
    expect(request.args).toEqual([
      fixture.prefixArg,
      "exec",
      "--json",
      "--ephemeral",
      "--color",
      "never",
      "--sandbox",
      "read-only",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "-c",
      'web_search="disabled"',
      "--model",
      "gpt-5.6-terra",
      "-c",
      'model_reasoning_effort="high"',
      "-",
    ]);
    expect(request.args).not.toContain(fixture.prompt);
    expect(request.args).not.toContain(fixture.workspace);
    expect(fixture.registeredSensitiveInput).toEqual({
      promptBytes: fixture.prompt,
      workspace: {
        sessionId: fixture.launch.sessionId,
        generation: fixture.launch.generation,
        canonicalWorkspace: fixture.workspace,
        canonicalWorkspaceHash: sha256(fixture.workspace),
        canonicalWorkspaceByteCount: Buffer.byteLength(
          fixture.workspace,
          "utf8",
        ),
      },
    });
    expect(fixture.lifecycle.slice(0, 3)).toEqual([
      "verify-entrypoint",
      "register-sensitive-input",
      "spawn",
    ]);
    expect(JSON.stringify(request.environment)).not.toContain("secret-key");
    expect(request.environment).toMatchObject({
      PATH: "safe-path",
      CODEX_HOME: fixture.codexHome,
    });
    expect(request.environment).not.toHaveProperty("OPENAI_API_KEY");
    expect(fixture.child.input.writes).toEqual([fixture.prompt]);
    expect(fixture.zeroized).toBe(true);

    fixture.child.exit.resolve({ exitCode: 0 });
    await expect(handle.completion).resolves.toEqual({ exitCode: 0 });
    expect(fixture.stdout).toEqual(["one", "two"]);
    expect(fixture.stderr).toEqual(["diagnostic"]);
  });

  it("omits reasoning config when resolved reasoning is auto", async () => {
    const fixture = await supervisorFixture({
      launch: { resolvedReasoning: "auto" },
    });
    const handle = await fixture.supervisor.start(fixture.launch, fixture.sink);
    expect(fixture.spawnRequests[0].args).not.toContain('model_reasoning_effort="auto"');
    expect(fixture.spawnRequests[0].args).toEqual(expect.arrayContaining([
      "-c",
      'web_search="disabled"',
    ]));
    expect(fixture.spawnRequests[0].args.at(-1)).toBe("-");
    fixture.child.exit.resolve({ exitCode: 0 });
    await handle.completion;
  });

  it("enables live Web Search only for the staged exact tool grant", async () => {
    const fixture = await supervisorFixture({
      launch: { toolGrant: ["web-search"] },
    });
    const handle = await fixture.supervisor.start(fixture.launch, fixture.sink);
    expect(fixture.spawnRequests[0].args).toEqual(expect.arrayContaining([
      "-c",
      'web_search="live"',
    ]));
    expect(fixture.spawnRequests[0].args).not.toContain('web_search="disabled"');
    fixture.child.exit.resolve({ exitCode: 0 });
    await handle.completion;
  });

  it("awaits each output sink before requesting the next chunk", async () => {
    const gate = deferred<void>();
    const produced: string[] = [];
    const fixture = await supervisorFixture({
      stdout: (async function* () {
        produced.push("one");
        yield "one";
        produced.push("two");
        yield "two";
      })(),
      stdoutSink: async (chunk) => {
        if (String(chunk) === "one") await gate.promise;
      },
    });
    const handle = await fixture.supervisor.start(fixture.launch, fixture.sink);
    fixture.child.exit.resolve({ exitCode: 0 });
    await Promise.resolve();
    expect(produced).toEqual(["one"]);
    gate.resolve();
    await handle.completion;
    expect(produced).toEqual(["one", "two"]);
  });

  it("fails closed when a zero exit carries failure metadata", async () => {
    const fixture = await supervisorFixture();
    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );

    fixture.child.exit.resolve({
      exitCode: 0,
      failureCode: "runtime_process_error",
      sanitizedFailureDetail: "Contradictory success metadata.",
    });

    await expect(handle.completion).resolves.toMatchObject({
      exitCode: -1,
      failureCode: "runtime_process_error",
    });
  });

  it.each([
    ["null", null],
    [
      "throwing getter",
      Object.defineProperty({}, "exitCode", {
        get: () => {
          throw new Error("untrusted completion getter");
        },
      }),
    ],
  ] as const)(
    "retains tree and output closure for a %s completion payload",
    async (_description, payload) => {
      const fixture = await supervisorFixture();
      const handle = await fixture.supervisor.start(
        fixture.launch,
        fixture.sink,
      );

      fixture.child.exit.resolve(
        payload as unknown as RuntimeProcessExit,
      );

      await expect(handle.completion).resolves.toMatchObject({
        exitCode: -1,
        failureCode: "runtime_process_failed",
      });
      expect(fixture.stdout).toEqual(["one", "two"]);
      expect(fixture.stderr).toEqual(["diagnostic"]);
    },
  );

  it("zeroizes and returns a generic error when spawn fails", async () => {
    const prompt = "spawn-secret-canary";
    const fixture = await supervisorFixture({
      prompt,
      spawnProcess: () => {
        throw new Error(prompt);
      },
    });
    const error = await captureError(
      fixture.supervisor.start(fixture.launch, fixture.sink),
    );
    expect(error).toMatchObject({
      code: "runtime_process_start_failed",
      status: 503,
    });
    expect(String(error)).not.toContain(prompt);
    expect(JSON.stringify(error)).not.toContain(prompt);
    expect(fixture.zeroized).toBe(true);
    expect(fixture.inputBroker.size).toBe(0);
  });

  it("never leaks a pre-spawn marker after the spawner returned a child", async () => {
    const marker = new RuntimePreSpawnError(
      "runtime_process_recovery_required",
      "This marker is invalid after process creation.",
      503,
    );
    let terminated = false;
    let outputClosed = false;
    const fixture = await supervisorFixture({
      spawnProcess: () => {
        const child = {
          processId: 4402,
          stdin: {
            writeAndClose: async () => undefined,
          },
          stdout: chunks(),
          stderr: chunks(),
          closeOutput: async () => {
            outputClosed = true;
          },
          confirmTreeEmpty: async () => undefined,
          terminateTree: async () => {
            terminated = true;
          },
        } as unknown as SpawnedCodexProcess;
        Object.defineProperty(child, "completion", {
          get: () => {
            throw marker;
          },
        });
        return child;
      },
    });

    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );

    expect(handle.startupFailure).toMatchObject({
      exitCode: -1,
      failureCode: "runtime_process_ownership_unknown",
    });
    await expect(handle.completion).resolves.toMatchObject({
      exitCode: -1,
      failureCode: "runtime_process_ownership_unknown",
    });
    expect(terminated).toBe(true);
    expect(outputClosed).toBe(true);
    expect(fixture.zeroized).toBe(true);
  });

  it("reuses the established controller when a later process ID read fails", async () => {
    const fixture = await supervisorFixture({
      processIdGetterFailure: true,
    });

    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );

    expect(handle.startupFailure).toMatchObject({
      exitCode: -1,
      failureCode: "runtime_process_ownership_unknown",
    });
    await expect(handle.completion).resolves.toMatchObject({
      exitCode: -1,
      failureCode: "runtime_process_ownership_unknown",
    });
    expect(fixture.terminationCount()).toBe(1);
    expect(fixture.maxConcurrentTerminationCount()).toBe(1);
  });

  it("fails before spawn and zeroizes when output redaction registration fails", async () => {
    const prompt = "redaction-registration-secret-canary";
    const fixture = await supervisorFixture({ prompt });
    fixture.sink.registerSensitiveInput = () => {
      throw new Error(prompt);
    };

    const error = await captureError(
      fixture.supervisor.start(fixture.launch, fixture.sink),
    );

    expect(error).toMatchObject({
      code: "runtime_output_redaction_failed",
      status: 503,
    });
    expect(String(error)).not.toContain(prompt);
    expect(JSON.stringify(error)).not.toContain(prompt);
    expect(fixture.spawnRequests).toHaveLength(0);
    expect(fixture.zeroized).toBe(true);
    expect(fixture.inputBroker.size).toBe(0);
  });

  it("fails before redaction or spawn when the pinned entrypoint identity drifts", async () => {
    const fixture = await supervisorFixture({
      prompt: "entrypoint-identity-canary",
      entrypointFailure: true,
    });

    const error = await captureError(
      fixture.supervisor.start(fixture.launch, fixture.sink),
    );

    expect(error).toMatchObject({
      code: "runtime_entrypoint_identity_invalid",
      status: 503,
    });
    expect(String(error)).not.toContain(fixture.prompt);
    expect(fixture.spawnRequests).toHaveLength(0);
    expect(fixture.registeredSensitiveInput).toBeUndefined();
    expect(fixture.zeroized).toBe(true);
    expect(fixture.inputBroker.size).toBe(0);
  });

  it("rejects a mutable hash-only entrypoint before redaction or spawn", async () => {
    const fixture = await supervisorFixture({
      entrypointIsolation: "hash-verified-mutable",
    });
    await expect(
      fixture.supervisor.start(fixture.launch, fixture.sink),
    ).rejects.toMatchObject({
      code: "runtime_entrypoint_identity_invalid",
      status: 503,
    });
    expect(fixture.spawnRequests).toHaveLength(0);
    expect(fixture.registeredSensitiveInput).toBeUndefined();
    expect(fixture.zeroized).toBe(true);
  });

  it("terminates once and zeroizes when stdin delivery fails", async () => {
    const prompt = "stdin-secret-canary";
    const fixture = await supervisorFixture({ prompt, stdinFailure: true });
    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );
    expect(handle.startupFailure).toMatchObject({
      failureCode: "runtime_stdin_failed",
    });
    await expect(handle.completion).resolves.toMatchObject({
      failureCode: "runtime_stdin_failed",
    });
    expect(JSON.stringify(handle.startupFailure)).not.toContain(prompt);
    expect(fixture.terminationCount()).toBe(1);
    expect(fixture.zeroized).toBe(true);
  });

  it("retains ownership and automatically retries stdin cleanup", async () => {
    const prompt = "cleanup-secret-canary";
    const fixture = await supervisorFixture({
      prompt,
      stdinFailure: true,
      terminatorFailures: 1,
    });
    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );

    expect(fixture.terminationCount()).toBe(1);
    expect(handle.startupFailure).toMatchObject({
      failureCode: "runtime_stdin_failed",
    });
    await expect(handle.completion).resolves.toMatchObject({
      failureCode: "runtime_stdin_failed",
    });
    expect(fixture.terminationCount()).toBe(2);
    expect(fixture.zeroized).toBe(true);
  });

  it("never overlaps process-tree controller calls after a confirmation timeout", async () => {
    const gate = deferred<void>();
    const fixture = await supervisorFixture({
      terminatorGate: gate.promise,
      cancelConfirmationMs: 10,
    });
    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );

    await expect(handle.cancel()).rejects.toMatchObject({
      code: "runtime_cancel_failed",
      status: 503,
    });
    await expect(handle.cancel()).rejects.toMatchObject({
      code: "runtime_cancel_failed",
      status: 503,
    });
    expect(fixture.terminationCount()).toBe(1);
    expect(fixture.maxConcurrentTerminationCount()).toBe(1);

    gate.resolve();
    await expect(handle.completion).resolves.toMatchObject({
      failureCode: "runtime_cancelled",
    });
    expect(fixture.maxConcurrentTerminationCount()).toBe(1);
  });

  it("redacts sink failures and retries process-tree termination", async () => {
    const prompt = "sink-secret-canary";
    const fixture = await supervisorFixture({
      prompt,
      stdout: chunks("output"),
      stdoutSink: async () => {
        throw new Error(prompt);
      },
      terminatorFailures: 1,
    });
    const handle = await fixture.supervisor.start(fixture.launch, fixture.sink);
    const exit = await handle.completion;
    expect(exit).toMatchObject({
      exitCode: -1,
      failureCode: "runtime_output_failed",
    });
    expect(JSON.stringify(exit)).not.toContain(prompt);
    expect(fixture.terminationCount()).toBe(2);
  });

  it("does not complete an output failure before producer closure is confirmed", async () => {
    const outputClose = deferred<void>();
    const fixture = await supervisorFixture({
      stdout: chunks("output"),
      stdoutSink: async () => {
        throw new Error("synthetic sink failure");
      },
      outputCloseGate: outputClose.promise,
    });
    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );
    let settled = false;
    void handle.completion.then(() => {
      settled = true;
    });

    await fixture.child.outputCloseStarted;
    expect(fixture.terminationCount()).toBe(1);
    expect(settled).toBe(false);

    outputClose.resolve();
    await expect(handle.completion).resolves.toMatchObject({
      failureCode: "runtime_output_failed",
    });
    expect(settled).toBe(true);
  });

  it("terminates and reports a bounded failure when the wall-clock limit expires", async () => {
    const fixture = await supervisorFixture({
      runtimeLimitMs: 10,
      stdout: hangingChunks(),
      terminatorFailures: 1,
    });
    const handle = await fixture.supervisor.start(fixture.launch, fixture.sink);

    await expect(handle.completion).resolves.toMatchObject({
      exitCode: 124,
      failureCode: "runtime_time_limit_exceeded",
    });
    expect(fixture.terminationCount()).toBe(2);
  });

  it("does not hang after tree-empty proof when root completion never settles", async () => {
    const fixture = await supervisorFixture({
      runtimeLimitMs: 10,
      outputDrainTimeoutMs: 10,
      stdout: hangingChunks(),
      terminationDoesNotCompleteRoot: true,
    });
    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );

    await expect(handle.completion).resolves.toMatchObject({
      exitCode: 124,
      failureCode: "runtime_time_limit_exceeded",
    });
    expect(fixture.terminationCount()).toBe(1);
  });

  it("terminates before forwarding raw stdout beyond its cumulative bound", async () => {
    const fixture = await supervisorFixture({
      stdout: chunks("1234", "5678"),
      maxStdoutBytes: 7,
    });
    const handle = await fixture.supervisor.start(fixture.launch, fixture.sink);

    await expect(handle.completion).resolves.toMatchObject({
      failureCode: "runtime_output_limit_exceeded",
    });
    expect(fixture.stdout).toEqual(["1234"]);
    expect(fixture.terminationCount()).toBe(1);
  });

  it("terminates before forwarding any oversized raw output chunk", async () => {
    const fixture = await supervisorFixture({
      stderr: chunks("12345"),
      maxOutputChunkBytes: 4,
    });
    const handle = await fixture.supervisor.start(fixture.launch, fixture.sink);

    await expect(handle.completion).resolves.toMatchObject({
      failureCode: "runtime_output_limit_exceeded",
    });
    expect(fixture.stderr).toEqual([]);
    expect(fixture.terminationCount()).toBe(1);
  });

  it("bounds stdin delivery time and retains cleanup ownership in a startup failure handle", async () => {
    const fixture = await supervisorFixture({
      prompt: "stdin-timeout-canary",
      stdinHang: true,
      stdinTimeoutMs: 10,
    });

    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );
    expect(handle.startupFailure).toMatchObject({
      failureCode: "runtime_stdin_failed",
    });
    await expect(handle.completion).resolves.toMatchObject({
      failureCode: "runtime_stdin_failed",
    });
    expect(fixture.terminationCount()).toBe(1);
    expect(fixture.zeroized).toBe(true);
  });

  it("normalizes a zero child exit after stdin failure to a nonzero failure", async () => {
    const fixture = await supervisorFixture({
      stdinFailure: true,
      terminationExit: { exitCode: 0 },
    });

    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );

    expect(handle.startupFailure).toMatchObject({
      exitCode: -1,
      failureCode: "runtime_stdin_failed",
    });
    await expect(handle.completion).resolves.toMatchObject({
      exitCode: -1,
      failureCode: "runtime_stdin_failed",
    });
  });

  it("bounds a stalled output sink and terminates the owned process", async () => {
    const fixture = await supervisorFixture({
      stdout: chunks("stalled-output"),
      stdoutSink: async () =>
        new Promise<void>(() => undefined),
      outputSinkTimeoutMs: 10,
    });
    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );

    await expect(handle.completion).resolves.toMatchObject({
      failureCode: "runtime_output_failed",
    });
    expect(fixture.terminationCount()).toBe(1);
  });

  it("bounds output drain after the child has already exited", async () => {
    const fixture = await supervisorFixture({
      stdout: hangingAfterChunk(),
      outputDrainTimeoutMs: 10,
    });
    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );
    fixture.child.exit.resolve({ exitCode: 0 });

    await expect(handle.completion).resolves.toMatchObject({
      failureCode: "runtime_output_drain_timeout",
    });
    expect(fixture.terminationCount()).toBe(0);
  });

  it("coalesces concurrent and repeated cancel into one tree termination", async () => {
    const fixture = await supervisorFixture({ stdout: hangingChunks() });
    const handle = await fixture.supervisor.start(fixture.launch, fixture.sink);
    await Promise.all([handle.cancel(), handle.cancel(), handle.cancel()]);
    expect(fixture.terminationCount()).toBe(1);
    await expect(handle.completion).resolves.toMatchObject({
      exitCode: 130,
      failureCode: "runtime_cancelled",
    });
    await handle.cancel();
    expect(fixture.terminationCount()).toBe(1);
  });

  it("consumes prompt and launch tickets only once", async () => {
    const fixture = await supervisorFixture();
    const handle = await fixture.supervisor.start(fixture.launch, fixture.sink);
    await expect(
      fixture.supervisor.start(fixture.launch, fixture.sink),
    ).rejects.toMatchObject({
      code: "runtime_stage_unavailable",
      status: 410,
    });
    await expect(
      fixture.launchTickets.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_consumed",
      status: 409,
    });
    fixture.child.exit.resolve({ exitCode: 0 });
    await handle.completion;
  });

  it("rejects a launch binding mismatch before spawn without consuming the valid stage", async () => {
    const fixture = await supervisorFixture({
      prompt: "binding-order-canary",
    });
    const error = await captureError(
      fixture.supervisor.start(
        {
          ...fixture.launch,
          modelProfileRevision: fixture.launch.modelProfileRevision + 1,
        },
        fixture.sink,
      ),
    );
    expect(error).toMatchObject({
      code: "runtime_stage_mismatch",
      status: 409,
    });
    expect(String(error)).not.toContain(fixture.prompt);
    expect(fixture.spawnRequests).toHaveLength(0);
    expect(fixture.zeroized).toBe(false);
    expect(fixture.inputBroker.size).toBe(1);
    expect(fixture.launchTickets.size).toBe(1);
    expect(fixture.runtimeStaging.size).toBe(1);
  });

  it("returns the atomically owned handle even when the caller must reject its process identity", async () => {
    const fixture = await supervisorFixture({
      prompt: "invalid-pid-canary",
      processId: 0,
    });
    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );
    expect(handle.processId).toBe(0);
    await handle.cancel();
    await expect(handle.completion).resolves.toMatchObject({
      exitCode: 130,
      failureCode: "runtime_cancelled",
    });
    expect(fixture.terminationCount()).toBe(1);
    expect(fixture.zeroized).toBe(true);
  });

  it("normalizes an asynchronous child failure without leaking its cause", async () => {
    const fixture = await supervisorFixture({
      prompt: "async-spawn-canary",
    });
    const handle = await fixture.supervisor.start(fixture.launch, fixture.sink);
    fixture.child.exit.reject(new Error(fixture.prompt));
    const exit = await handle.completion;
    expect(exit).toMatchObject({
      exitCode: -1,
      failureCode: "runtime_process_failed",
    });
    expect(JSON.stringify(exit)).not.toContain(fixture.prompt);
  });

  it("does not complete until a root-exit process tree is proven empty", async () => {
    const fixture = await supervisorFixture({
      treeConfirmationFailures: 1,
    });
    const handle = await fixture.supervisor.start(
      fixture.launch,
      fixture.sink,
    );
    fixture.child.exit.resolve({ exitCode: 0 });

    await expect(handle.completion).resolves.toMatchObject({
      failureCode: "runtime_process_tree_recovered",
    });
    expect(fixture.terminationCount()).toBe(1);
  });

  it("rejects an oversized allowlisted environment generically", async () => {
    const fixture = await supervisorFixture({
      environment: { PATH: "x".repeat(32 * 1024 + 1) },
      createSupervisor: false,
    });
    expect(
      () =>
        fixture.makeSupervisor({
          PATH: "x".repeat(32 * 1024 + 1),
        }),
    ).toThrow(
      expect.objectContaining({
        code: "runtime_supervisor_config_invalid",
        status: 500,
      }),
    );
  });
});

async function supervisorFixture(
  options: {
    prompt?: string;
    launch?: Partial<SafeRuntimeLaunchSpec>;
    stdout?: AsyncIterable<Uint8Array | string>;
    stderr?: AsyncIterable<Uint8Array | string>;
    stdoutSink?: (chunk: Uint8Array | string) => Promise<void>;
    spawnProcess?: CodexProcessSpawner;
    stdinFailure?: boolean;
    terminatorFailures?: number;
    terminatorGate?: Promise<void>;
    terminationExit?: RuntimeProcessExit;
    terminationDoesNotCompleteRoot?: boolean;
    treeConfirmationFailures?: number;
    stdinHang?: boolean;
    processId?: number;
    processIdGetterFailure?: boolean;
    environment?: Readonly<Record<string, string | undefined>>;
    createSupervisor?: boolean;
    runtimeLimitMs?: number;
    stdinTimeoutMs?: number;
    maxStdoutBytes?: number;
    maxStderrBytes?: number;
    maxOutputChunkBytes?: number;
    outputSinkTimeoutMs?: number;
    outputDrainTimeoutMs?: number;
    outputCloseGate?: Promise<void>;
    cancelConfirmationMs?: number;
    entrypointFailure?: boolean;
    entrypointIsolation?:
      | "hash-verified-mutable"
      | "host-private-immutable";
  } = {},
) {
  const prompt = options.prompt ?? "prompt-only-on-stdin";
  const promptBytes = Buffer.from(prompt, "utf8");
  const root = path.join(os.tmpdir(), "ari-codex-supervisor-root");
  const projectId = "project-codex-supervisor-1";
  const workspace = path.join(root, "projects", projectId);
  const executable = path.join(
    root,
    process.platform === "win32" ? "node.exe" : "node",
  );
  const prefixArg = path.join(root, "codex-entry.js");
  const codexHome = path.join(root, "codex-home");
  const launch: SafeRuntimeLaunchSpec = {
    sessionId: "codex-runtime-session-1",
    generation: 1,
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime-profile-1",
    runtimeProfileRevision: 2,
    modelProfileId: "model-profile-1",
    modelProfileRevision: 3,
    workspaceBindingId: "workspace-binding-1",
    permissionPolicyId: "permission-policy-1",
    permissionPolicyHash: sha256("read-only"),
    effectiveSandbox: "read-only",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "high",
    resolvedReasoning: "high",
    promptHash: sha256(prompt),
    promptByteCount: promptBytes.byteLength,
    ...options.launch,
  };
  const inputBroker = new RuntimeInputBroker({
    onZeroizedForTest: ({ buffer }) => {
      zeroized = buffer.every((byte) => byte === 0);
    },
  });
  let zeroized = false;
  const launchTickets = new RuntimeLaunchTicketRegistry({
    canonicalWorkspaceRoot: root,
    realpath: async (candidate) => candidate,
  });
  const runtimeStaging = new RuntimeStageCoordinator({
    inputBroker,
    launchTickets,
  });
  await runtimeStaging.stage(
    {
      schemaVersion: 1,
      start: {
        sessionId: launch.sessionId,
        runtimeKind: launch.runtimeKind,
        resultConsumer: "none",
        projectId,
        threadId: "thread-codex-supervisor-1",
        attemptId: "response-codex-supervisor-1",
        agentSessionId: "agent-session-codex-supervisor-1",
        runtimeProfileId: launch.runtimeProfileId,
        runtimeProfileRevision: launch.runtimeProfileRevision,
        modelProfileId: launch.modelProfileId,
        modelProfileRevision: launch.modelProfileRevision,
        requestedModel: launch.requestedModel,
        resolvedModel: launch.resolvedModel,
        requestedReasoning: launch.requestedReasoning,
        resolvedReasoning: launch.resolvedReasoning,
        workspaceBindingId: launch.workspaceBindingId,
        permissionPolicyId: launch.permissionPolicyId,
        permissionPolicyHash: launch.permissionPolicyHash,
        ...(launch.toolGrant?.length ? { toolGrant: [...launch.toolGrant] } : {}),
        effectiveSandbox: launch.effectiveSandbox,
        promptHash: launch.promptHash,
        promptByteCount: launch.promptByteCount,
      },
      generation: 1,
      responseId: "response-codex-supervisor-1",
      agentDefinitionId: "agent-definition-codex-supervisor-1",
      agentDefinitionRevision: 1,
      workspaceBindingRevision: 1,
      workspacePath: workspace,
    },
    promptBytes,
  );

  const child = fakeChild({
    stdout: options.stdout ?? chunks("one", "two"),
    stderr: options.stderr ?? chunks("diagnostic"),
    stdinFailure: options.stdinFailure,
    stdinHang: options.stdinHang,
    processId: options.processId,
    outputCloseGate: options.outputCloseGate,
  });
  const spawnRequests: CodexSpawnRequest[] = [];
  const lifecycle: string[] = [];
  let terminations = 0;
  let activeTerminations = 0;
  let maxConcurrentTerminations = 0;
  let remainingTerminatorFailures =
    options.terminatorFailures ?? 0;
  let remainingTreeConfirmationFailures =
    options.treeConfirmationFailures ?? 0;
  const confirmTreeEmpty = async () => {
    if (remainingTreeConfirmationFailures > 0) {
      remainingTreeConfirmationFailures -= 1;
      throw new Error("process-tree-not-empty");
    }
  };
  const terminate = async () => {
    terminations += 1;
    activeTerminations += 1;
    maxConcurrentTerminations = Math.max(
      maxConcurrentTerminations,
      activeTerminations,
    );
    try {
      if (options.terminatorGate) {
        await options.terminatorGate;
      }
      if (remainingTerminatorFailures > 0) {
        remainingTerminatorFailures -= 1;
        throw new Error("process-tree-termination-failed");
      }
      if (!options.terminationDoesNotCompleteRoot) {
        child.exit.resolve({
          ...(options.terminationExit ?? {
            exitCode: 130,
            failureCode: "runtime_cancelled",
          }),
        });
      }
    } finally {
      activeTerminations -= 1;
    }
  };
  const spawnProcess =
    options.spawnProcess ??
    ((request: CodexSpawnRequest) => {
      lifecycle.push("spawn");
      spawnRequests.push(request);
      const spawned = {
        ...child.process,
        terminateTree: terminate,
        confirmTreeEmpty,
      };
      if (options.processIdGetterFailure) {
        Object.defineProperty(spawned, "processId", {
          get: () => {
            throw new Error("synthetic process ID getter failure");
          },
        });
      }
      return spawned;
    });
  const stdout: string[] = [];
  const stderr: string[] = [];
  let registeredSensitiveInput:
    | {
        promptBytes: string;
        workspace: RuntimeOutputSensitiveInput["workspace"];
      }
    | undefined;
  const sink: RuntimeOutputSink = {
    registerSensitiveInput: (input: RuntimeOutputSensitiveInput) => {
      lifecycle.push("register-sensitive-input");
      registeredSensitiveInput = {
        promptBytes: Buffer.from(input.promptBytes).toString("utf8"),
        workspace: {
          sessionId: input.workspace.sessionId,
          generation: input.workspace.generation,
          canonicalWorkspace:
            input.workspace.canonicalWorkspace,
          canonicalWorkspaceHash:
            input.workspace.canonicalWorkspaceHash,
          canonicalWorkspaceByteCount:
            input.workspace.canonicalWorkspaceByteCount,
        },
      };
    },
    stdout: async (chunk: Uint8Array | string) => {
      stdout.push(String(chunk));
      await options.stdoutSink?.(chunk);
    },
    stderr: async (chunk: Uint8Array | string) => {
      stderr.push(String(chunk));
    },
  };
  const makeSupervisor = (
    environment: Readonly<Record<string, string | undefined>> = {
      PATH: "safe-path",
      CODEX_HOME: codexHome,
      OPENAI_API_KEY: "secret-key",
      ANTHROPIC_API_KEY: "other-secret-key",
      NODE_OPTIONS: "--unsafe",
    },
  ) =>
    new CodexJsonlRuntimeSupervisor({
      runtimeStaging,
      entrypointVerifier: {
        verify: async (descriptor) => {
          lifecycle.push("verify-entrypoint");
          if (options.entrypointFailure) {
            throw new Error("entrypoint-identity-canary");
          }
          return {
            executable: descriptor.executable,
            prefixArgs: descriptor.prefixArgs,
            identityHash: sha256(
              JSON.stringify([
                descriptor.executable,
                ...descriptor.prefixArgs,
              ]),
            ),
            executionIsolation:
              options.entrypointIsolation ??
              ("host-private-immutable" as const),
          };
        },
      },
      executable,
      trustedRoots: [root],
      prefixArgs: [prefixArg],
      environment,
      spawnProcess,
      cancelConfirmationMs: options.cancelConfirmationMs ?? 100,
      runtimeLimitMs: options.runtimeLimitMs,
      stdinTimeoutMs: options.stdinTimeoutMs,
      maxStdoutBytes: options.maxStdoutBytes,
      maxStderrBytes: options.maxStderrBytes,
      maxOutputChunkBytes: options.maxOutputChunkBytes,
      outputSinkTimeoutMs: options.outputSinkTimeoutMs,
      outputDrainTimeoutMs: options.outputDrainTimeoutMs,
    });
  const supervisor =
    options.createSupervisor === false
      ? undefined
      : makeSupervisor(options.environment);
  return {
    supervisor: supervisor!,
    makeSupervisor,
    launch,
    inputBroker,
    launchTickets,
    runtimeStaging,
    sink,
    child,
    spawnRequests,
    stdout,
    stderr,
    get registeredSensitiveInput() {
      return registeredSensitiveInput;
    },
    lifecycle,
    prompt,
    workspace,
    executable,
    prefixArg,
    codexHome,
    get zeroized() {
      return zeroized;
    },
    terminationCount: () => terminations,
    maxConcurrentTerminationCount: () =>
      maxConcurrentTerminations,
  };
}

function fakeChild(options: {
  stdout: AsyncIterable<Uint8Array | string>;
  stderr: AsyncIterable<Uint8Array | string>;
  stdinFailure?: boolean;
  stdinHang?: boolean;
  processId?: number;
  outputCloseGate?: Promise<void>;
}) {
  const exit = deferred<RuntimeProcessExit>();
  const outputClosed = deferred<void>();
  const outputCloseStarted = deferred<void>();
  let outputIsClosed = false;
  const closeOutput = async () => {
    if (outputIsClosed) return;
    outputCloseStarted.resolve();
    await options.outputCloseGate;
    outputIsClosed = true;
    outputClosed.resolve();
  };
  const input = {
    writes: [] as string[],
    async writeAndClose(prompt: Buffer) {
      this.writes.push(Buffer.from(prompt).toString("utf8"));
      if (options.stdinFailure) throw new Error("stdin-secret");
      if (options.stdinHang) await new Promise<never>(() => undefined);
    },
  };
  const process: SpawnedCodexProcess = {
    processId: options.processId ?? 4401,
    stdin: input,
    stdout: closableOutput(options.stdout, outputClosed.promise),
    stderr: closableOutput(options.stderr, outputClosed.promise),
    closeOutput,
    confirmTreeEmpty: async () => undefined,
    completion: exit.promise,
    terminateTree: async () => {
      throw new Error("process-tree-controller-not-bound");
    },
  };
  return {
    process,
    input,
    exit,
    outputCloseStarted: outputCloseStarted.promise,
  };
}

async function* closableOutput(
  source: AsyncIterable<Uint8Array | string>,
  closed: Promise<void>,
) {
  const iterator = source[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await Promise.race([
        iterator.next().then((value) => ({
          kind: "next" as const,
          value,
        })),
        closed.then(() => ({ kind: "closed" as const })),
      ]);
      if (next.kind === "closed" || next.value.done) return;
      yield next.value.value;
    }
  } finally {
    try {
      void Promise.resolve(iterator.return?.()).catch(() => undefined);
    } catch {
      // The exposed fake producer is already closed even if an adversarial
      // source iterator rejects its best-effort return notification.
    }
  }
}

async function* chunks(...values: string[]) {
  for (const value of values) yield value;
}

async function* hangingChunks() {
  yield "started";
}

async function* hangingAfterChunk() {
  yield "started";
  await new Promise<never>(() => undefined);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function captureError(promise: Promise<unknown>) {
  try {
    await promise;
    throw new Error("Expected rejection.");
  } catch (error) {
    return error;
  }
}
